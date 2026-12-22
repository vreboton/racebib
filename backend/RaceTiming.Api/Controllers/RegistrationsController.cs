using System.Data;
using System.Globalization;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using RaceTiming.Api.Authorization;
using RaceTiming.Api.Services;
using RaceTiming.Application;
using RaceTiming.Domain.Entities;
using RaceTiming.Domain.Enums;
using RaceTiming.Infrastructure.Persistence;

namespace RaceTiming.Api.Controllers;

[ApiController]
[Authorize]
[Route("api/v1/events/{eventId:guid}/registrations")]
public sealed partial class RegistrationsController(
    RaceTimingDbContext db, IOrganizerMembershipAuthorization authorization, IAuditLogger audit) : ControllerBase
{
    public sealed record RegistrationInput(Guid RaceId, Guid RunnerId, Guid? CategoryId, Guid? WaveId,
        string? BibDisplayName, string? BibNumber, string? Team, RegistrationStatus? Status,
        PaymentStatus PaymentStatus, BibAssignment? Assignment, long? Version = null);

    [HttpGet]
    public Task<IActionResult> List(Guid eventId, string? search, Guid? raceId, RegistrationStatus? status,
        int page = 1, CancellationToken ct = default) => WithEvent(eventId, false, ct, async _ =>
    {
        var query = Entries(eventId);
        if (!string.IsNullOrWhiteSpace(search))
        {
            var term = search.Trim();
            query = query.Where(x => x.Runner.FirstName.Contains(term) || x.Runner.LastName.Contains(term)
                || (x.BibDisplayName != null && x.BibDisplayName.Contains(term))
                || (x.BibNumber != null && x.BibNumber.Contains(term)));
        }
        if (raceId.HasValue) query = query.Where(x => x.RaceId == raceId);
        if (status.HasValue) query = query.Where(x => x.RegistrationStatus == status);
        var count = await query.CountAsync(ct);
        var items = await query.OrderBy(x => x.Runner.LastName).ThenBy(x => x.Id)
            .Skip((Math.Clamp(page, 1, 100_000) - 1) * 50).Take(50).ToListAsync(ct);
        return Ok(new { total = count, items = items.Select(Admin) });
    });

    [HttpGet("{id:guid}")]
    public Task<IActionResult> Get(Guid eventId, Guid id, CancellationToken ct) =>
        WithEvent(eventId, false, ct, async _ =>
        {
            var entry = await Entries(eventId).SingleOrDefaultAsync(x => x.Id == id, ct);
            if (entry is null) return NotFound();
            var history = await db.AuditRecords.Where(x => x.OrganizerId == entry.OrganizerId
                    && x.TargetEntityType == "Registration" && x.TargetEntityId == id.ToString())
                .OrderByDescending(x => x.TimestampUtc)
                .Select(x => new { x.Action, x.TimestampUtc, x.ActorUserId, x.MetadataJson })
                .ToListAsync(ct);
            return Ok(new { registration = Admin(entry), history });
        });

    [HttpPost]
    public Task<IActionResult> Create(Guid eventId, RegistrationInput input, CancellationToken ct) =>
        WithEvent(eventId, true, ct, item => Save(item, null, input, ct));

    [HttpPut("{id:guid}")]
    public Task<IActionResult> Update(Guid eventId, Guid id, RegistrationInput input, CancellationToken ct) =>
        WithEvent(eventId, true, ct, item => Save(item, id, input, ct));

    public sealed record VersionInput(long? Version);

    [HttpPost("{id:guid}/cancel")]
    public Task<IActionResult> Cancel(Guid eventId, Guid id, VersionInput input, CancellationToken ct) =>
        WithEvent(eventId, true, ct, async _ =>
        {
            var entry = await db.Registrations.SingleOrDefaultAsync(x => x.EventId == eventId && x.Id == id, ct);
            if (entry is null) return NotFound();
            if (entry.Version != input.Version) return StaleRegistration();
            var previousStatus = entry.RegistrationStatus;
            if (previousStatus == RegistrationStatus.Cancelled) return NoContent();
            if (entry.CheckedInAtUtc.HasValue) return ReverseCheckInFirst();
            if (!CanSetStatus(previousStatus, RegistrationStatus.Cancelled))
                return BadRequest("This registration cannot be withdrawn from its current status.");
            entry.RegistrationStatus = RegistrationStatus.Cancelled;
            entry.Version++;
            RecordStatusChange(entry, previousStatus);
            await db.SaveChangesAsync(ct);
            return NoContent();
        });

    public sealed record BibInput(string? BibNumber, BibAssignment? Assignment, long? Version = null);

    [HttpPut("{id:guid}/bib")]
    public Task<IActionResult> ChangeBib(Guid eventId, Guid id, BibInput input, CancellationToken ct) =>
        WithEvent(eventId, true, ct, async _ =>
        {
            var entry = await db.Registrations.SingleOrDefaultAsync(x => x.EventId == eventId && x.Id == id, ct);
            if (entry is null) return NotFound();
            if (entry.Version != input.Version) return StaleRegistration();
            if (entry.RegistrationStatus == RegistrationStatus.Cancelled)
                return Conflict("Reopen the registration before changing its reserved bib.");
            var occupied = await OccupiedBibs(eventId, id).ToListAsync(ct);
            var error = BibAllocator.Allocate(input.Assignment ?? new(), occupied, [input.BibNumber], out var bibs);
            if (error is not null) return Conflict(error);
            if (entry.BibNumber == bibs[0]) return NoContent();
            if (await FrozenRoster(eventId).AnyAsync(x => x.RegistrationId == id, ct))
                return Conflict(FrozenIdentityError);
            if (bibs[0] is string bib && await HasFrozenBibConflict(eventId, id, [bib], ct))
                return Conflict(FrozenIdentityError);
            if (entry.CheckedInAtUtc.HasValue) return ReverseCheckInFirst();
            entry.BibNumber = bibs[0];
            entry.Version++;
            Record(entry, "Registration.BibChanged");
            await db.SaveChangesAsync(ct);
            return NoContent();
        });

    private async Task<IActionResult> Save(Event item, Guid? id, RegistrationInput input, CancellationToken ct)
    {
        if (!id.HasValue && item.Status != EventStatus.RegistrationOpen) return RegistrationClosed();
        var entry = id.HasValue
            ? await db.Registrations.SingleOrDefaultAsync(x => x.EventId == item.Id && x.Id == id, ct)
            : null;
        if (id.HasValue && entry is null) return NotFound();
        if (entry is not null && entry.Version != input.Version) return StaleRegistration();
        var previousStatus = entry?.RegistrationStatus;
        var status = input.Status ?? previousStatus ?? RegistrationStatus.Pending;
        if (previousStatus == RegistrationStatus.Cancelled && status == RegistrationStatus.Pending &&
            item.Status != EventStatus.RegistrationOpen) return RegistrationClosed();
        if (!CanSetStatus(previousStatus, status))
            return BadRequest("That registration status transition is unavailable.");
        if (entry is not null && entry.RunnerId != input.RunnerId)
            return BadRequest("The runner on an existing registration is fixed.");
        await RunnerProfileWriteLock.Acquire(db, item.OrganizerId, ct);
        var runner = await db.Runners.SingleOrDefaultAsync(x => x.Id == input.RunnerId
            && x.OrganizerId == item.OrganizerId, ct);
        if (runner is null) return BadRequest("Select a runner from this organizer.");
        if (entry is null && await db.Registrations.AnyAsync(x => x.EventId == item.Id && x.RunnerId == runner.Id, ct))
            return Conflict("This runner already has a registration for this event.");

        var race = await RacesWithRegistrationOptions(item.Id).SingleOrDefaultAsync(x => x.Id == input.RaceId, ct);
        var categoryError = ResolveCategory(race, input.CategoryId, entry, out var categoryId, out var needsManagedCategory);
        if (categoryError is not null) return BadRequest(categoryError);
        input = input with { CategoryId = categoryId, Status = status };
        var error = Validate(item, race, runner, input, entry);
        if (error is not null) return BadRequest(error);
        var previousBib = entry?.BibNumber;
        var assignment = input.Assignment ?? new();
        var selectedBib = previousBib;
        if (entry is null || assignment.Mode != BibAssignmentMode.Existing ||
            !string.Equals(input.BibNumber, previousBib, StringComparison.Ordinal))
        {
            var occupied = await OccupiedBibs(item.Id, id).ToListAsync(ct);
            error = BibAllocator.Allocate(assignment, occupied, [input.BibNumber], out var bibs);
            if (error is not null) return Conflict(error);
            selectedBib = bibs[0];
        }
        if (entry is not null && (entry.RaceId != input.RaceId || entry.StartWaveId != input.WaveId || previousBib != selectedBib) &&
            await FrozenRoster(item.Id).AnyAsync(x => x.RegistrationId == entry.Id, ct))
            return Conflict(FrozenIdentityError);
        if ((entry is null || previousBib != selectedBib) && selectedBib is string bib &&
            await HasFrozenBibConflict(item.Id, id, [bib], ct))
            return Conflict(FrozenIdentityError);
        if ((previousStatus == RegistrationStatus.Cancelled || status == RegistrationStatus.Cancelled)
            && previousBib != selectedBib)
            return Conflict("Withdrawing or reopening a registration must keep its existing bib reserved.");
        if (entry?.CheckedInAtUtc is not null &&
            (entry.RaceId != input.RaceId || entry.RaceCategoryId != input.CategoryId ||
             entry.StartWaveId != input.WaveId || entry.BibNumber != selectedBib || previousStatus != status))
            return ReverseCheckInFirst();
        if (needsManagedCategory)
            input = input with { CategoryId = await ApplyManagedCategory(db, input.RaceId,
                await PlanManagedCategory(db, input.RaceId, ct), ct) };
        entry ??= new Registration { EventId = item.Id, OrganizerId = item.OrganizerId, Runner = runner };
        entry.Runner = runner;
        Apply(entry, input, selectedBib);
        if (id.HasValue)
        {
            // Inspect the normalized changes before modifying the version or adding audit records.
            if (db.Entry(entry).State == EntityState.Unchanged) return Ok(Admin(entry));
            entry.Version++;
        }
        else db.Registrations.Add(entry);
        if (previousStatus is { } previous && previous != status)
            RecordStatusChange(entry, previous);
        Record(entry, id.HasValue ? "Registration.Updated" : "Registration.Created");
        if (previousBib != entry.BibNumber) Record(entry, "Registration.BibChanged");
        await db.SaveChangesAsync(ct);
        return id.HasValue ? Ok(Admin(entry)) : CreatedAtAction(nameof(Get), new { eventId = item.Id, id = entry.Id }, Admin(entry));
    }

    private const string FrozenIdentityError = "Timing has reserved this registration identity or bib.";

    // Registration writes and timing arming/amendments take the same event lock before reading these reservations.
    private IQueryable<TimingRosterEntry> FrozenRoster(Guid eventId) =>
        db.Set<TimingRosterEntry>().Where(x => x.EventId == eventId);

    private IQueryable<string?> OccupiedBibs(Guid eventId, Guid? exceptRegistrationId = null) =>
        db.Registrations.Where(x => x.EventId == eventId && x.Id != exceptRegistrationId && x.BibNumber != null)
            .Select(x => x.BibNumber)
            .Concat(FrozenRoster(eventId).Where(x => x.RegistrationId != exceptRegistrationId).Select(x => (string?)x.BibNumber));

    // Compare against MySQL's bib collation as well as the allocator's in-memory comparison.
    private Task<bool> HasFrozenBibConflict(Guid eventId, Guid? exceptRegistrationId, string[] proposed, CancellationToken ct) =>
        proposed.Length == 0 ? Task.FromResult(false) : FrozenRoster(eventId)
            .AnyAsync(x => x.RegistrationId != exceptRegistrationId && proposed.Contains(x.BibNumber), ct);

    private IQueryable<Race> RacesWithRegistrationOptions(Guid eventId) => db.Races.AsNoTracking().AsSplitQuery()
        .Include(x => x.Categories).Include(x => x.StartWaves).Where(x => x.EventId == eventId);

    internal sealed record ManagedCategoryPlan(string Name, Guid? ReactivateId = null);

    internal static async Task<ManagedCategoryPlan> PlanManagedCategory(
        RaceTimingDbContext db, Guid raceId, CancellationToken ct)
    {
        var categories = db.RaceCategories.AsNoTracking().Where(x => x.RaceId == raceId);
        var open = await categories.SingleOrDefaultAsync(x => x.Name == "Open", ct);
        // Keep retired categories with historical references or custom eligibility intact.
        if (open is { Status: RecordStatus.Inactive, MinimumAge: null, MaximumAge: null }
            && string.Equals(open.Name, "Open", StringComparison.OrdinalIgnoreCase)
            && string.IsNullOrWhiteSpace(open.Description)
            && !await db.Registrations.AnyAsync(x => x.RaceCategoryId == open.Id, ct))
            return new(open.Name, open.Id);
        if (open is null) return new("Open");

        const string fallback = "Open (Managed)";
        var name = fallback;
        for (var suffix = 2; await categories.AnyAsync(x => x.Name == name, ct); suffix++)
            name = $"{fallback} {suffix}";
        return new(name);
    }

    internal static async Task<Guid> ApplyManagedCategory(
        RaceTimingDbContext db, Guid raceId, ManagedCategoryPlan plan, CancellationToken ct)
    {
        if (plan.ReactivateId is Guid id)
        {
            var category = await db.RaceCategories.SingleAsync(x => x.RaceId == raceId && x.Id == id, ct);
            category.Status = RecordStatus.Active;
            return category.Id;
        }
        return db.RaceCategories.Add(new RaceCategory { RaceId = raceId, Name = plan.Name }).Entity.Id;
    }

    private static string? ResolveCategory(Race? race, Guid? requested, Registration? existing,
        out Guid? categoryId, out bool needsManagedCategory)
    {
        categoryId = requested;
        needsManagedCategory = false;
        if (requested.HasValue || race is null) return null;
        if (existing?.RaceId == race.Id)
        {
            categoryId = existing.RaceCategoryId;
            return null;
        }

        var choices = race.Categories.Where(x => x.Status == RecordStatus.Active).Take(2).ToArray();
        if (choices.Length > 1)
            return "This race has multiple active registration categories. Specify the category for this legacy race.";
        categoryId = choices.SingleOrDefault()?.Id;
        needsManagedCategory = choices.Length == 0;
        return null;
    }

    private static string? Validate(Event item, Race? race, Runner runner, RegistrationInput input, Registration? existing)
    {
        if (!Enum.IsDefined(input.PaymentStatus))
            return "Select a valid payment status.";
        if (input.BibDisplayName?.Trim().Length > 120 ||
            (input.BibDisplayName is string name && (new StringInfo(name.Trim()).LengthInTextElements > 60 || name.Any(char.IsControl))))
            return "Name on Bib must be at most 60 printed characters without control characters.";
        if (input.Team?.Trim().Length > 100) return "Team must be at most 100 characters.";
        return ValidateAssignments(item, race, runner, input.CategoryId, input.WaveId, existing);
    }

    internal static string? ValidateAssignments(Event item, Race? race, Runner runner, Guid? ageGroupId,
        Guid? startWaveId, Registration? existing)
    {
        if (race is null || (race.Status != RecordStatus.Active && existing?.RaceId != race.Id))
            return "Select an active race from this event.";
        if (ageGroupId is Guid categoryId)
        {
            var category = race.Categories.FirstOrDefault(x => x.Id == categoryId);
            if (category is null || (category.Status != RecordStatus.Active && existing?.RaceCategoryId != categoryId))
                return "Select an active registration category from this race.";
            if (category.MinimumAge.HasValue || category.MaximumAge.HasValue)
            {
                var zone = TimeZoneInfo.FindSystemTimeZoneById(item.TimeZoneId);
                var date = DateOnly.FromDateTime(TimeZoneInfo.ConvertTimeFromUtc(
                    DateTime.SpecifyKind(race.StartAtUtc, DateTimeKind.Utc), zone));
                if (runner.Birthdate is not DateOnly birth || birth > date || birth > DateOnly.FromDateTime(DateTime.UtcNow))
                    return "This Age Group requires a valid birthdate.";
                var age = date.Year - birth.Year;
                if (birth.AddYears(age) > date) age--;
                if (age < category.MinimumAge || age > category.MaximumAge)
                    return "The runner is outside the category age limits.";
            }
        }
        var allowedWave = existing?.StartWaveId;
        if (startWaveId is Guid waveId && !race.StartWaves.Any(x => x.Id == waveId
            && (x.Status == RecordStatus.Active || allowedWave == x.Id)))
            return "Select an active Start Wave from this race.";
        return null;
    }

    private static void Apply(Registration entry, RegistrationInput input, string? bib)
    {
        entry.RaceId = input.RaceId;
        entry.RaceCategoryId = input.CategoryId;
        entry.StartWaveId = input.WaveId;
        entry.BibNumber = bib;
        var bibDisplayName = Optional(input.BibDisplayName);
        if (Optional(entry.BibDisplayName) != bibDisplayName) entry.BibDisplayName = bibDisplayName;
        var team = Optional(input.Team);
        if (Optional(entry.Team) != team) entry.Team = team;
        entry.RegistrationStatus = input.Status ?? RegistrationStatus.Pending;
        entry.PaymentStatus = input.PaymentStatus;
    }

    private static string? Optional(string? value) => string.IsNullOrWhiteSpace(value) ? null : value.Trim();

    private IQueryable<Registration> Entries(Guid eventId) => db.Registrations.AsNoTracking()
        .Include(x => x.Runner).Where(x => x.EventId == eventId);

    private static object Admin(Registration x) => new
    {
        x.Id, x.Version, checkedInAtUtc = CheckInTimestamp(x), x.RunnerId, x.RaceId, categoryId = x.RaceCategoryId, waveId = x.StartWaveId,
        x.BibNumber, x.BibDisplayName, x.EffectiveBibDisplayName, x.Team,
        status = (int)x.RegistrationStatus, paymentStatus = (int)x.PaymentStatus,
        runner = new { x.Runner.FirstName, x.Runner.LastName, x.Runner.Email, x.Runner.Gender,
            x.Runner.Birthdate, x.Runner.MobileNumber, x.Runner.EmergencyContact }
    };

    private static bool CanSetStatus(RegistrationStatus? from, RegistrationStatus to) =>
        Enum.IsDefined(to) && (from == to || (from, to) switch
        {
            (null, RegistrationStatus.Pending or RegistrationStatus.Confirmed or RegistrationStatus.Waitlisted) => true,
            (RegistrationStatus.Pending or RegistrationStatus.Waitlisted,
                RegistrationStatus.Confirmed or RegistrationStatus.Cancelled) => true,
            (RegistrationStatus.Confirmed, RegistrationStatus.Pending or RegistrationStatus.Cancelled) => true,
            (RegistrationStatus.Cancelled, RegistrationStatus.Pending) => true,
            _ => false
        });

    private ConflictObjectResult StaleRegistration()
    {
        var problem = new ProblemDetails
        {
            Status = StatusCodes.Status409Conflict,
            Title = "This registration has changed. Refresh it before submitting again."
        };
        problem.Extensions["code"] = "registration_version_conflict";
        return Conflict(problem);
    }

    private void RecordStatusChange(Registration entry, RegistrationStatus previous)
    {
        var action = (previous, entry.RegistrationStatus) switch
        {
            (RegistrationStatus.Cancelled, RegistrationStatus.Pending) => "Registration.Reopened",
            (RegistrationStatus.Confirmed, RegistrationStatus.Pending) => "Registration.StatusCorrected",
            (_, RegistrationStatus.Cancelled) => "Registration.Cancelled",
            _ => "Registration.StatusChanged"
        };
        Record(entry, action, new Dictionary<string, object?>
        {
            ["from"] = previous.ToString(),
            ["to"] = entry.RegistrationStatus.ToString()
        });
    }

    private void Record(Registration entry, string action, Dictionary<string, object?>? metadata = null) =>
        audit.Record(User, action, "Registration", entry.Id.ToString(), entry.OrganizerId, metadata);

    private ConflictObjectResult RegistrationClosed() =>
        Conflict("Creating or reopening a registration requires the Registration Open event status.");

    private static bool AllowsRegistrationWrites(EventStatus status) =>
        status is not (EventStatus.Completed or EventStatus.Cancelled);

    private async Task<IActionResult> WithEvent(Guid eventId, bool write, CancellationToken ct, Func<Event, Task<IActionResult>> action)
    {
        var scope = await db.Events.AsNoTracking().Where(x => x.Id == eventId)
            .Select(x => new { x.OrganizerId }).SingleOrDefaultAsync(ct);
        if (scope is null) return NotFound();
        if (!await authorization.CanAccessAsync(User, scope.OrganizerId, true, ct)) return Forbid();
        await using var transaction = write && db.Database.IsRelational()
            ? await db.Database.BeginTransactionAsync(IsolationLevel.ReadCommitted, ct) : null;
        try
        {
            var item = write ? await RaceConfigurationController.FindEventForWrite(db, eventId, ct)
                : await db.Events.AsNoTracking().SingleOrDefaultAsync(x => x.Id == eventId, ct);
            if (item is null) return NotFound();
            if (write && !AllowsRegistrationWrites(item.Status))
                return Conflict("Registration changes are closed for this event.");
            var result = await action(item);
            if (transaction is not null && result is not ObjectResult { StatusCode: >= 400 }
                && result is not StatusCodeResult { StatusCode: >= 400 })
                await transaction.CommitAsync(ct);
            return result;
        }
        catch (DbUpdateConcurrencyException)
        {
            return StaleRegistration();
        }
        catch (Exception ex) when (RaceConfigurationController.IsWriteConflict(ex))
        {
            return Conflict("A registration or bib changed concurrently. Reload and try again.");
        }
    }
}
