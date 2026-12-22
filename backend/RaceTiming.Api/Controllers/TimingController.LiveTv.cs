using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using RaceTiming.Domain.Entities;
using RaceTiming.Domain.Enums;

namespace RaceTiming.Api.Controllers;

public sealed partial class TimingController
{
    private static readonly string[] TvModes = ["overview", "finishers", "leaderboard", "checkpoints", "announcements"];
    public sealed record TvSettings(string[] Order, string[] Enabled, Guid[] Races, int RotationSeconds,
        int RefreshSeconds, bool Automatic, bool Highlights, bool Priority, string Theme, bool Branding);
    public sealed record TvUpdate(long Revision, bool PublicEnabled, TvSettings Settings);
    public sealed record TvMessage(long Revision, string Title, string Message, string Priority, Guid? RaceId,
        DateTimeOffset? StartsUtc, DateTimeOffset? ExpiresUtc, bool Active);
    private static TvSettings Defaults() => new(TvModes, TvModes, [], 20, 15, true, true, true, "dark", true);
    private static TvSettings Settings(LiveTvProfile? profile) => profile is null ? Defaults() :
        JsonSerializer.Deserialize<TvSettings>(profile.Settings)!;

    private IQueryable<LiveTvAnnouncement> Messages(Guid eventId) =>
        db.Set<LiveTvAnnouncement>().Where(x => x.EventId == eventId && x.RetiredUtc == null);

    [HttpGet("live-tv")]
    [ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
    public Task<IActionResult> TvConfiguration(Guid eventId, CancellationToken ct) => ReadRaceControl(eventId, ct, async item =>
    {
        if (item.Status != EventStatus.Live) return NotFound();
        var profile = await db.Set<LiveTvProfile>().AsNoTracking().SingleOrDefaultAsync(x => x.EventId == eventId, ct);
        var races = await db.Races.Where(x => x.EventId == eventId && x.Status == RecordStatus.Active)
            .OrderBy(x => x.Name).Select(x => new { x.Id, x.Name }).ToListAsync(ct);
        var messages = await Messages(eventId).AsNoTracking().OrderByDescending(x => x.ModifiedUtc).Take(50).ToListAsync(ct);
        return Ok(new { revision = profile?.Revision ?? 0, publicEnabled = profile?.PublicEnabled ?? false,
            settings = Settings(profile), defaults = Defaults(), races, messages = messages.Select(x => new {
                x.Id, x.Title, x.Message, x.Priority, x.RaceId, x.Active, x.Revision, x.CreatedBy, x.ModifiedBy,
                createdUtc = Utc(x.CreatedUtc), modifiedUtc = Utc(x.ModifiedUtc),
                startsUtc = x.StartsUtc is DateTime start ? Utc(start) : (DateTimeOffset?)null,
                expiresUtc = x.ExpiresUtc is DateTime end ? Utc(end) : (DateTimeOffset?)null
            }) });
    });

    [HttpPut("live-tv")]
    public Task<IActionResult> UpdateTv(Guid eventId, TvUpdate input, CancellationToken ct) => Write(eventId, ct, async item =>
    {
        if (item.Status != EventStatus.Live) return NotFound();
        var s = input.Settings;
        if (s is null || s.Order is not { Length: 5 } || !TvModes.ToHashSet().SetEquals(s.Order) ||
            s.Enabled is not { Length: >= 1 and <= 5 } || s.Enabled.Except(TvModes).Any() ||
            s.Enabled.Distinct().Count() != s.Enabled.Length || s.Races is null || s.Races.Length > 100 ||
            s.Theme is not ("dark" or "light") || s.RotationSeconds is < 5 or > 300 || s.RefreshSeconds is < 15 or > 300)
            return BadRequest("Choose at least one mode, valid intervals and a supported theme.");
        if (s.Races.Length > 0 && await db.Races.CountAsync(x => x.EventId == eventId &&
            x.Status == RecordStatus.Active && s.Races.Contains(x.Id), ct) != s.Races.Length)
            return BadRequest("Select active races from this event.");
        var profile = await db.Set<LiveTvProfile>().SingleOrDefaultAsync(x => x.EventId == eventId, ct);
        if ((profile?.Revision ?? 0) != input.Revision) return Conflict("Reload the current TV configuration.");
        if (profile is null) db.Add(profile = new LiveTvProfile { EventId = eventId, Settings = "" });
        profile.Revision++;
        profile.PublicEnabled = input.PublicEnabled;
        profile.Settings = JsonSerializer.Serialize(s);
        audit.Record(User, "LiveTv.Configured", nameof(LiveTvProfile), eventId.ToString(), item.OrganizerId);
        return Ok(new { profile.Revision });
    });

    [HttpPost("live-tv/announcements")]
    public Task<IActionResult> CreateTvMessage(Guid eventId, TvMessage input, CancellationToken ct) =>
        SaveTvMessage(eventId, null, input, ct);

    [HttpPut("live-tv/announcements/{id:guid}")]
    public Task<IActionResult> EditTvMessage(Guid eventId, Guid id, TvMessage input, CancellationToken ct) =>
        SaveTvMessage(eventId, id, input, ct);

    private static bool Contact(string value) => value.Contains('@') || Regex.IsMatch(value, @"(?:\d[ ()+.-]*){9,}");
    private Task<IActionResult> SaveTvMessage(Guid eventId, Guid? id, TvMessage input, CancellationToken ct) =>
        Write(eventId, ct, async item =>
        {
            if (item.Status != EventStatus.Live) return NotFound();
            if (string.IsNullOrWhiteSpace(input.Title) || input.Title.Length > 90 ||
                string.IsNullOrWhiteSpace(input.Message) || input.Message.Length > 360 ||
                input.Priority is not ("Normal" or "Important" or "Emergency") ||
                (input.Active && input.ExpiresUtc <= DateTimeOffset.UtcNow && input.StartsUtc == null) ||
                input.StartsUtc >= input.ExpiresUtc || Contact(input.Title) || Contact(input.Message))
                return BadRequest("Use a title and message without contact details, valid priority and chronological dates.");
            if (input.RaceId is Guid race && !await db.Races.AnyAsync(x => x.EventId == eventId &&
                x.Id == race && x.Status == RecordStatus.Active, ct)) return BadRequest("Invalid event race.");
            var now = DateTime.UtcNow;
            LiveTvAnnouncement? message;
            if (id.HasValue)
            {
                message = await Messages(eventId).SingleOrDefaultAsync(x => x.Id == id, ct);
                if (message is null) return NotFound();
                if (message.Revision != input.Revision) return Conflict("This announcement changed. Reload first.");
            }
            else
            {
                if (await Messages(eventId).CountAsync(ct) >= 50) return Conflict("Retire an announcement before adding another.");
                db.Add(message = new LiveTvAnnouncement { EventId = eventId, CreatedBy = Actor, CreatedUtc = now,
                    ModifiedBy = Actor, Title = "", Message = "", Priority = "" });
            }
            message.Title = input.Title.Trim();
            message.Message = input.Message.Trim();
            message.RaceId = input.RaceId;
            message.Priority = input.Priority;
            message.StartsUtc = input.StartsUtc?.UtcDateTime;
            message.ExpiresUtc = input.ExpiresUtc?.UtcDateTime;
            message.ModifiedBy = Actor;
            message.ModifiedUtc = now;
            message.Active = input.Active;
            message.Revision++;
            audit.Record(User, id.HasValue ? "LiveTv.Updated" : "LiveTv.Created", nameof(LiveTvAnnouncement),
                message.Id.ToString(), item.OrganizerId);
            return Ok(new { message.Id, message.Revision });
        });

    [HttpDelete("live-tv/announcements/{id:guid}")]
    public Task<IActionResult> RetireTvMessage(Guid eventId, Guid id, long revision, CancellationToken ct) =>
        Write(eventId, ct, async item =>
        {
            if (item.Status != EventStatus.Live) return NotFound();
            var message = await Messages(eventId).SingleOrDefaultAsync(x => x.Id == id, ct);
            if (message is null) return NotFound();
            if (message.Revision != revision) return Conflict("This announcement changed. Reload first.");
            message.Active = false;
            message.ModifiedUtc = DateTime.UtcNow;
            message.RetiredUtc = message.ModifiedUtc;
            message.ModifiedBy = Actor;
            message.Revision++;
            audit.Record(User, "LiveTv.Retired", nameof(LiveTvAnnouncement), id.ToString(), item.OrganizerId);
            return NoContent();
        });
}
