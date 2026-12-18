using System.Data;
using System.Security.Claims;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using RaceTiming.Api.Services;
using RaceTiming.Domain.Entities;
using RaceTiming.Domain.Enums;
using RaceTiming.Infrastructure.Persistence;

namespace RaceTiming.Api.Controllers;

[Authorize]
[ApiController]
[Route("api/v1/events/{eventId:guid}/timing")]
public sealed partial class TimingController(RaceTimingDbContext db, IAuditLogger audit) : ControllerBase
{
    private string Actor => User.FindFirstValue(ClaimTypes.NameIdentifier) ?? string.Empty;
    private IQueryable<CheckpointAssignment> Grants => db.Set<CheckpointAssignment>().Where(x => x.UserId == Actor && x.Active);
    private IQueryable<Event> EnabledEvents => db.Events.Where(x => x.Organizer.IsActive && !x.Organizer.IsSuspended);

    private Task<bool> ActiveAccount(CancellationToken ct) => db.Users.AnyAsync(x => x.Id == Actor && x.IsActive, ct);

    private Task<bool> CanManageTiming(Guid organizerId, CancellationToken ct) =>
        db.OrganizerMemberships.AnyAsync(x => x.UserId == Actor && x.OrganizerId == organizerId && x.IsActive &&
            (x.Role == OrganizerRole.EventAdministrator || x.Role == OrganizerRole.RaceDirector), ct);

    [HttpGet("/api/v1/me/timing-assignments")]
    [ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
    public async Task<IActionResult> Assignments(CancellationToken ct)
    {
        if (!await ActiveAccount(ct)) return Forbid();
        var items = await (from grant in Grants
            join item in EnabledEvents on grant.EventId equals item.Id
            join location in db.Set<PhysicalCheckpoint>() on new { grant.EventId, grant.CheckpointId }
                equals new { location.EventId, CheckpointId = location.Id }
            where item.Status != EventStatus.Completed
            orderby item.Name, location.Code
            select new { eventId = item.Id, eventName = item.Name, item.TimeZoneId,
                checkpointId = location.Id, location.Name, location.Code, grant.Generation, grant.OfflinePolicyRevision, item.StartDate, item.EndDate, eventStatus = item.Status, entryOpen = item.Status == EventStatus.Live })
            .ToListAsync(ct);
        // Only frozen visits at the operator's assigned physical stations are relevant.
        var stations = items.Select(x => x.checkpointId).Distinct().ToArray();
        var visits = await (from visit in db.Set<TimingVisit>()
            join setup in db.Set<RaceTimingSetup>() on visit.RaceId equals setup.RaceId
            join race in db.Races on visit.RaceId equals race.Id
            where stations.Contains(visit.CheckpointId) && visit.EventId == setup.EventId && race.EventId == visit.EventId
            orderby race.Name, visit.Sequence
            select new { visit.EventId, visit.CheckpointId, visit.RaceId, raceName = race.Name, visit.Name,
                visit.Sequence, visit.CutoffDurationSeconds, setup.CutoffBasis, setup.ScheduledGunUtc,
                finishLimit = visit.IsFinish ? setup.CutoffDurationSeconds : null }).ToListAsync(ct);
        var raceIds = visits.Where(v => v.CutoffDurationSeconds != null || v.finishLimit != null)
            .Select(v => v.RaceId).Distinct().ToArray();
        var waves = await (from timing in db.Set<TimingWave>()
            join wave in db.Set<StartWave>() on timing.WaveId equals wave.Id
            where raceIds.Contains(timing.RaceId) && timing.RaceId == wave.RaceId
            orderby wave.Sequence
            select new { timing.RaceId, timing.WaveId, wave.Name, timing.ScheduledGunUtc }).ToListAsync(ct);
        var declarations = db.Set<OfficialGunDeclaration>();
        var guns = await declarations.Where(g => raceIds.Contains(g.RaceId) && !declarations.Any(next => next.SupersedesId == g.Id))
            .Select(g => new { g.RaceId, g.WaveId, g.GunAtUtc }).ToListAsync(ct);
        var current = guns.ToLookup(g => (g.RaceId, g.WaveId));
        object Start(Guid raceId, Guid? waveId, string? waveName, DateTime scheduled)
        {
            var matches = current[(raceId, waveId)].ToArray();
            return new { waveName, scheduledUtc = Utc(scheduled),
                gunUtc = matches.Length == 1 ? Utc(matches[0].GunAtUtc) : (DateTimeOffset?)null,
                ambiguous = matches.Length > 1 };
        }
        var byStation = visits.ToLookup(v => (v.EventId, v.CheckpointId));
        return Ok(items.Select(x => new
        {
            x.eventId, x.eventName, TimeZoneId = EventsController.BrowserTimeZone(x.TimeZoneId),
            x.checkpointId, x.Name, x.Code, x.Generation, x.OfflinePolicyRevision, operationalStartUtc = Utc(x.StartDate), operationalEndUtc = Utc(x.EndDate), x.eventStatus, x.entryOpen,
            cutoffs = byStation[(x.eventId, x.checkpointId)].Select(v => new
            {
                v.raceName, v.Name, v.Sequence, v.CutoffDurationSeconds, v.finishLimit, basis = v.CutoffBasis.ToString(),
                starts = v.CutoffBasis == TimingBasis.Net || (v.CutoffDurationSeconds == null && v.finishLimit == null)
                    ? Array.Empty<object>()
                    : waves.Where(w => w.RaceId == v.RaceId).Select(w => Start(v.RaceId, w.WaveId, w.Name, w.ScheduledGunUtc))
                        .Prepend(Start(v.RaceId, null, null, v.ScheduledGunUtc)).ToArray()
            })
        }));
    }

    private async Task<IActionResult> Write(Guid eventId, CancellationToken ct,
        Func<Event, Task<IActionResult>> action, bool manager = true)
    {
        await using var transaction = await db.Database.BeginTransactionAsync(IsolationLevel.Serializable, ct);
        try
        {
            var item = await RaceConfigurationController.FindEventForWrite(db, eventId, ct);
            if (item is null) return NotFound();
            if (!await ActiveAccount(ct) || !await EnabledEvents.AnyAsync(x => x.Id == eventId, ct)) return Forbid();
            if (manager && !await CanManageTiming(item.OrganizerId, ct)) return Forbid();
            var result = await action(item);
            if (result is ObjectResult { StatusCode: >= 400 } or StatusCodeResult { StatusCode: >= 400 }) return result;
            await db.SaveChangesAsync(ct);
            await transaction.CommitAsync(ct);
            return result;
        }
        catch (Exception error) when (RaceConfigurationController.IsWriteConflict(error))
        {
            return ConflictProblem("timing_write_conflict", "Retry the operation with the same submission identifiers.");
        }
    }

    private ObjectResult ConflictProblem(string code, string message)
    {
        if (code is "offline_window_closed" or "capture_closed" or "event_completed")
            Response.Headers["RaceBib-Authorization-Denial"] = code;
        return Conflict(new ProblemDetails { Status = 409, Title = message, Extensions = { ["code"] = code } });
    }

    private static bool ValidText(string? value, int max) =>
        !string.IsNullOrWhiteSpace(value) && value.Length <= max && !value.Any(char.IsControl);

    private static DateTime Instant(DateTimeOffset value)
    {
        var utc = value.UtcDateTime;
        return utc.AddTicks(-(utc.Ticks % 10));
    }

    private static DateTimeOffset Utc(DateTime value) => new(DateTime.SpecifyKind(value, DateTimeKind.Utc));
}
