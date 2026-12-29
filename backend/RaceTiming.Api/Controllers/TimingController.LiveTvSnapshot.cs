using System.Data;
using System.Security.Claims;
using RaceTiming.Api.Services;
using System.Security.Cryptography;
using System.Text;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Caching.Memory;
using RaceTiming.Application;
using RaceTiming.Domain.Entities;
using RaceTiming.Domain.Enums;

namespace RaceTiming.Api.Controllers;

public sealed partial class TimingController
{
    private static readonly SemaphoreSlim[] TvLocks = Enumerable.Range(0, 64).Select(_ => new SemaphoreSlim(1)).ToArray();

    private sealed record ViewingGrant(Guid EventId, Guid OrganizerId, string UserId, string? Version,
        string? JwtId, DateTime EventVersion, DateTimeOffset Expires);

    [HttpPost("live-tv/session")]
    [ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
    public Task<IActionResult> IssueTvSession(Guid eventId, [FromServices] IMemoryCache cache, CancellationToken ct) =>
        ReadRaceControl(eventId, ct, item =>
        {
            if (item.Status != EventStatus.Live) return Task.FromResult<IActionResult>(NotFound());
            var secret = Convert.ToHexString(RandomNumberGenerator.GetBytes(32));
            var expires = DateTimeOffset.UtcNow.AddHours(12);
            var grant = new ViewingGrant(eventId, item.OrganizerId, Actor, User.FindFirstValue(PasswordSessions.Claim),
                User.FindFirstValue("jti"), item.UpdatedAt, expires);
            cache.Set(("tv-grant", secret), grant, expires);
            return Task.FromResult<IActionResult>(Ok(new { secret, expires }));
        });

    [HttpGet("live-tv/session/snapshot")]
    [AllowAnonymous] // Only a TV grant is accepted here. It never authenticates a principal.
    [ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
    public Task<IActionResult> SessionSnapshot(Guid eventId, [FromServices] IMemoryCache cache, CancellationToken ct) =>
        WithGenerationRetry(eventId, cache, ct, async () =>
        {
            var header = Request.Headers.Authorization.ToString();
            if (header.Length != 67 || !header.StartsWith("TV ", StringComparison.Ordinal)) return Unauthorized();
            var key = ("tv-grant", header[3..]);
            if (!cache.TryGetValue<ViewingGrant>(key, out var grant) || grant is null ||
                grant.EventId != eventId || grant.Expires <= DateTimeOffset.UtcNow) return Unauthorized();
            await using var tx = await db.Database.BeginTransactionAsync(IsolationLevel.RepeatableRead, ct);
            var item = await EnabledEvents.AsNoTracking().SingleOrDefaultAsync(x => x.Id == eventId &&
                x.OrganizerId == grant.OrganizerId, ct);
            if (item is null || item.Status != EventStatus.Live || item.UpdatedAt != grant.EventVersion ||
                !await db.Users.AnyAsync(x => x.Id == grant.UserId && x.IsActive, ct) ||
                !await db.OrganizerMemberships.AnyAsync(m => m.UserId == grant.UserId && m.OrganizerId == grant.OrganizerId &&
                    m.IsActive && (m.Role == OrganizerRole.EventAdministrator || m.Role == OrganizerRole.RaceDirector), ct) ||
                await PasswordSessions.For(db, grant.UserId).Select(x => x.Value).SingleOrDefaultAsync(ct) != grant.Version ||
                await db.RevokedTokens.AnyAsync(x => x.JwtId == grant.JwtId, ct))
            {
                cache.Remove(key);
                return item is not null && item.Status != EventStatus.Live
                    ? Unauthorized(new { code = "event_not_live" }) : Unauthorized();
            }
            var result = await Screen(item, false, cache, ct, grant);
            await tx.CommitAsync(ct);
            return result;
        });

    // A losing reader must dispose its repeatable-read transaction before waiting.
    // Re-open and re-authorize against the latest configuration after the producer exits.
    private sealed class BusySnapshot : IActionResult
    {
        public Task ExecuteResultAsync(ActionContext context) => throw new InvalidOperationException();
    }

    private static readonly System.Diagnostics.ActivitySource SnapshotActivity = new("RaceBib.LiveTv");

    private sealed class Prepared(Event item, long revision, bool isPublic, ViewingGrant? grant, object payload)
        : OkObjectResult(payload)
    {
        public Event Item => item;
        public long Revision => revision;
        public bool IsPublic => isPublic;
        public ViewingGrant? Grant => grant;
    }

    // The generation transaction has been disposed. Take the lifecycle row lock BEFORE
    // establishing a fresh consistent read. Its first nonlocking read linearizes access.
    private async Task<IActionResult> Publish(Prepared response, IMemoryCache cache, CancellationToken ct)
    {
        using var publishing = SnapshotActivity.StartActivity("tv.publish");
        var original = response.Item;
        var grant = response.Grant;
        await using var tx = await db.Database.BeginTransactionAsync(IsolationLevel.RepeatableRead, ct);
        var current = (await db.Events.FromSqlInterpolated(
            $"SELECT * FROM Events WHERE Id = {original.Id} FOR SHARE").AsNoTracking().ToListAsync(ct)).SingleOrDefault();
        if (current is null || current.OrganizerId != original.OrganizerId ||
            current.Status != EventStatus.Live || current.UpdatedAt != original.UpdatedAt)
        {
            if (grant is not null)
            {
                RemoveGrant();
                return current is not null && current.Status != EventStatus.Live
                    ? Unauthorized(new { code = "event_not_live" }) : Unauthorized();
            }
            return !response.IsPublic && current is not null && current.Status != EventStatus.Live
                ? NotFound(new { code = "event_not_live" }) : NotFound();
        }

        var access = await EnabledEvents.Where(e => e.Id == original.Id)
            .Select(e => new {
                Profile = db.Set<LiveTvProfile>().Where(p => p.EventId == e.Id)
                    .Select(p => new { p.Revision, p.PublicEnabled }).SingleOrDefault()
            }).SingleOrDefaultAsync(ct);
        if (access is null || (response.IsPublic && access.Profile?.PublicEnabled != true)) return NotFound();
        if ((access.Profile?.Revision ?? 0) != response.Revision) return new BusySnapshot();

        if (!response.IsPublic)
        {
            var user = grant?.UserId ?? Actor;
            var version = grant is null ? User.FindFirstValue(PasswordSessions.Claim) : grant.Version;
            var jwt = grant is null ? User.FindFirstValue("jti") : grant.JwtId;
            var sessions = PasswordSessions.For(db, user);
            var allowed = await db.OrganizerMemberships.AnyAsync(m => m.UserId == user &&
                m.OrganizerId == original.OrganizerId && m.IsActive &&
                (m.Role == OrganizerRole.EventAdministrator || m.Role == OrganizerRole.RaceDirector) &&
                db.Users.Any(u => u.Id == user && u.IsActive) &&
                !db.RevokedTokens.Any(t => t.JwtId == jwt) &&
                sessions.Select(s => s.Value).FirstOrDefault() == version, ct);
            if (grant is not null)
            {
                if (!allowed || grant.Expires <= DateTimeOffset.UtcNow ||
                    !cache.TryGetValue<ViewingGrant>(GrantKey(), out var active) || active != grant)
                {
                    RemoveGrant();
                    return Unauthorized();
                }
            }
            else if (!allowed) return Forbid();
        }
        await tx.CommitAsync(ct);
        return response;

        (string, string) GrantKey() => ("tv-grant", Request.Headers.Authorization.ToString()[3..]);
        void RemoveGrant() => cache.Remove(GrantKey());
    }

    private static SemaphoreSlim Gate(Guid id) => TvLocks[(uint)id.GetHashCode() % TvLocks.Length];
    private async Task<IActionResult> WithGenerationRetry(Guid id, IMemoryCache cache, CancellationToken ct, Func<Task<IActionResult>> read)
    {
        while (true)
        {
            var result = await read();
            if (result is Prepared prepared) result = await Publish(prepared, cache, ct);
            if (result is not BusySnapshot) return result;
            using var waiting = SnapshotActivity.StartActivity("tv.wait");
            var gate = Gate(id);
            await gate.WaitAsync(ct);
            gate.Release();
        }
    }

    [HttpGet("live-tv/snapshot")]
    [ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
    public Task<IActionResult> TvSnapshot(Guid eventId, [FromServices] IMemoryCache cache, CancellationToken ct) =>
        WithGenerationRetry(eventId, cache, ct, () => ReadRaceControl(eventId, ct, item => Screen(item, false, cache, ct)));

    [HttpGet("/api/v1/public/events/{eventId:guid}/live-tv")]
    [AllowAnonymous]
    [ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
    public Task<IActionResult> PublicTv(Guid eventId, [FromServices] IMemoryCache cache, CancellationToken ct) =>
        WithGenerationRetry(eventId, cache, ct, async () =>
    {
        await using var tx = await db.Database.BeginTransactionAsync(IsolationLevel.RepeatableRead, ct);
        var item = await EnabledEvents.AsNoTracking().SingleOrDefaultAsync(x => x.Id == eventId &&
            x.Status == EventStatus.Live, ct);
        if (item is null) return NotFound();
        var result = await Screen(item, true, cache, ct);
        await tx.CommitAsync(ct);
        return result;
    });

    private sealed record TvData(DateTimeOffset Generated, object[] Races, HashSet<Guid> Included);
    private async Task<IActionResult> Screen(Event item, bool isPublic, IMemoryCache cache, CancellationToken ct, ViewingGrant? grant = null)
    {
        if (item.Status != EventStatus.Live) return NotFound();
        // Never cache access decisions, schedules, unpublished text or audit fields.
        var profile = await db.Set<LiveTvProfile>().AsNoTracking().SingleOrDefaultAsync(x => x.EventId == item.Id, ct);
        if (isPublic && profile?.PublicEnabled != true) return NotFound();
        var settings = Settings(profile);
        var key = ("live-tv", item.OrganizerId, item.Id, profile?.Revision ?? 0, item.Status, item.UpdatedAt);
        var gate = Gate(item.Id);
        if (!cache.TryGetValue<TvData>(key, out var snapshot))
        {
            if (!gate.Wait(0)) return new BusySnapshot();
            try
            {
                if (!cache.TryGetValue(key, out snapshot))
                {
                    using var generating = SnapshotActivity.StartActivity("tv.generate");
                    snapshot = await BuildScreen(item, settings, ct);
                    if (snapshot is null) return Problem(statusCode: 422, title: "Select fewer races for this screen.");
                    cache.Set(key, snapshot, TimeSpan.FromSeconds(10));
                }
            }
            finally { gate.Release(); }
        }
        var now = DateTime.UtcNow;
        var messages = await Messages(item.Id).AsNoTracking().Where(x => x.Active &&
            (!x.StartsUtc.HasValue || x.StartsUtc <= now) && (!x.ExpiresUtc.HasValue || now < x.ExpiresUtc))
            .OrderByDescending(x => x.ModifiedUtc).ThenBy(x => x.Id).Take(50).ToListAsync(ct);
        return new Prepared(item, profile?.Revision ?? 0, isPublic, grant, new {
            name = ScreenText(item.Name), organizer = settings.Branding ? ScreenText(item.OrganizerName) : "",
            zone = EventsController.BrowserTimeZone(item.TimeZoneId), settings,
            generated = snapshot!.Generated, serverUtc = Utc(now), snapshot.Races,
            messages = messages.Where(x => !x.RaceId.HasValue || snapshot.Included.Contains(x.RaceId.Value))
                .Select(x => new { x.Id, x.RaceId, x.Title, x.Message, x.Priority, x.Revision,
                    expiresUtc = x.ExpiresUtc is DateTime expiry ? Utc(expiry) : (DateTimeOffset?)null })
        });
    }

    private static string ScreenText(string? value) => string.IsNullOrWhiteSpace(value) || Contact(value) ? "" : value.Trim();
    private static string Division(string? value) => value?.Trim().ToLowerInvariant() switch
    {
        "m" or "male" => "Male", "f" or "female" => "Female", _ => ""
    };

    private sealed record TvFinish(string Key, string Bib, string Name, string Category, string Division,
        DateTimeOffset Finish, long? Elapsed, bool Official);

    private async Task<TvData?> BuildScreen(Event item, TvSettings settings, CancellationToken ct)
    {
        var eventId = item.Id;
        var now = DateTimeOffset.UtcNow;
        var query = db.Races.AsNoTracking().Where(x => x.EventId == eventId && x.Status == RecordStatus.Active);
        if (settings.Races.Length > 0) query = query.Where(x => settings.Races.Contains(x.Id));
        var races = await query.OrderBy(x => x.Name).ThenBy(x => x.Id).Select(x => new { x.Id, x.Name, x.DistanceKm }).Take(101).ToArrayAsync(ct);
        if (races.Length > 100) return null;
        if (races.Length == 0) return new(now, [], []);
        var ids = races.Select(x => x.Id).ToArray();
        var registrations = db.Registrations.AsNoTracking().Where(x => x.EventId == eventId && ids.Contains(x.RaceId));
        var stats = await registrations.GroupBy(x => x.RaceId).Select(g => new
        {
            Id = g.Key, Registered = g.Count(),
            Checked = g.Count(x => x.RegistrationStatus == RegistrationStatus.Confirmed &&
                x.CheckedInAtUtc != null && !string.IsNullOrWhiteSpace(x.BibNumber))
        }).ToDictionaryAsync(x => x.Id, ct);
        var setups = await db.Set<RaceTimingSetup>().AsNoTracking().Where(x => x.EventId == eventId &&
            ids.Contains(x.RaceId)).ToArrayAsync(ct);
        var points = await db.Set<TimingVisit>().AsNoTracking().Where(x => x.EventId == eventId &&
            ids.Contains(x.RaceId)).OrderBy(x => x.Sequence).Take(501).ToArrayAsync(ct);
        if (points.Length > 500) return null;
        var visits = points.ToLookup(x => x.RaceId);
        var decisions = OfficialDecisions(eventId);
        var latestDecisions = await decisions.Where(d => ids.Contains(d.RaceId) &&
            !decisions.Any(next => next.RegistrationId == d.RegistrationId && next.Revision > d.Revision))
            .Select(d => new { d.RegistrationId, d.Classification, d.PenaltySeconds, d.EvidenceFingerprint })
            .ToDictionaryAsync(d => d.RegistrationId, ct);
        var conflicts = (await BibConflicts(eventId).Select(x => x.RegistrationId).ToListAsync(ct)).ToHashSet();
        var entries = await (from roster in db.Set<TimingRosterEntry>().AsNoTracking()
            join r in registrations on roster.RegistrationId equals r.Id
            where roster.EventId == eventId && roster.RaceId == r.RaceId
            select new { Roster = roster, r.RegistrationStatus, r.BibDisplayName, r.Runner.PublicDisplayName, r.Runner.Gender,
                Category = r.RaceCategory == null ? null : r.RaceCategory.Name }).ToArrayAsync(ct);
        var timing = await CalculateResults(eventId, setups, entries.Select(e => e.Roster).ToArray(), ct, false, visits);
        var grouped = entries.Select((e, i) => new { e.Roster.RaceId, Bib = ScreenText(e.Roster.BibNumber),
            Name = ScreenText(e.PublicDisplayName),
            FinishName = e.RegistrationStatus == RegistrationStatus.Confirmed
                ? ScreenText(string.IsNullOrWhiteSpace(e.BibDisplayName) ? e.PublicDisplayName : e.BibDisplayName)
                : "",
            Category = ScreenText(e.Category), Gender = Division(e.Gender),
            Progress = new OperationsProgress(timing[i], e.RegistrationStatus,
                latestDecisions.GetValueOrDefault(e.Roster.RegistrationId)?.Classification ?? OfficialClassification.Pending)
        }).ToLookup(x => x.RaceId);
        // Bounded decision-order feed independent of the crossing-time list. Never replay
        // a replacement as a new arrival, even when the initial crossing is off screen.
        var accepted = await (from slot in db.Set<AcceptedTiming>()
            join visit in db.Set<TimingVisit>() on new { slot.RaceId, slot.OccurrenceId }
                equals new { visit.RaceId, visit.OccurrenceId }
            join decision in db.Set<TimingDecision>() on new { slot.ObservationId, Revision = slot.DecisionRevision }
                equals new { decision.ObservationId, decision.Revision }
            where slot.EventId == eventId && ids.Contains(slot.RaceId) && visit.IsFinish &&
                decision.Outcome == TimingOutcome.Accepted && decision.OccurrenceId == slot.OccurrenceId
            orderby decision.DecidedAtUtc descending, slot.RegistrationId
            select new { slot.RegistrationId, slot.OccurrenceId, decision.DecidedAtUtc })
            .Take(60).ToDictionaryAsync(x => x.RegistrationId, ct);
        // MySQL evaluated a correlated EXISTS before LIMIT. Restrict both dimensions
        // to the bounded page before grouping, returning only a minimum per slot.
        var recentIds = accepted.Keys.ToArray();
        var finishIds = accepted.Values.Select(x => x.OccurrenceId).Distinct().ToArray();
        var firstAcceptance = await (from prior in db.Set<TimingObservation>()
            join d in db.Set<TimingDecision>() on prior.Id equals d.ObservationId
            where prior.EventId == eventId && ids.Contains(prior.RaceId) && recentIds.Contains(prior.RegistrationId)
                && d.Outcome == TimingOutcome.Accepted && d.OccurrenceId.HasValue && finishIds.Contains(d.OccurrenceId.Value)
            group d by new { prior.RegistrationId, d.OccurrenceId } into g
            select new { g.Key.RegistrationId, g.Key.OccurrenceId, First = g.Min(x => x.DecidedAtUtc) })
            .ToDictionaryAsync(x => (x.RegistrationId, x.OccurrenceId!.Value), x => x.First, ct);
        var guns = db.Set<OfficialGunDeclaration>();
        var current = await (from gun in guns
            where ids.Contains(gun.RaceId) && !guns.Any(next => next.SupersedesId == gun.Id)
            select new { gun.RaceId, gun.WaveId, gun.GunAtUtc,
                Wave = db.StartWaves.Where(w => w.Id == gun.WaveId && w.RaceId == gun.RaceId).Select(w => w.Name).FirstOrDefault()
            }).Take(501).ToArrayAsync(ct);
        if (current.Length > 500) return null;
        var starts = current.GroupBy(x => (x.RaceId, x.WaveId)).Where(g => g.Count() == 1)
            .Select(g => g.Single()).OrderBy(x => x.GunAtUtc).ToLookup(x => x.RaceId);
        var result = new List<object>();
        foreach (var race in races)
        {
            var setup = setups.SingleOrDefault(s => s.RaceId == race.Id);
            var runners = grouped[race.Id].ToArray();
            var progress = runners.Select(x => x.Progress).ToArray();
            int Count(OfficialClassification status) => progress.Count(x => x.Classification == status);
            string DisplayKey(Guid id) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes($"{race.Id}:{id}")))[..24];
            var candidates = runners.Where(x => !x.Progress.Excluded && x.Progress.Timing.ProvisionalFinish != null &&
                !conflicts.Contains(x.Progress.Timing.RegistrationId))
                .Select(x =>
                {
                    var t = x.Progress.Timing;
                    var f = t.ProvisionalFinish!;
                    var key = DisplayKey(t.RegistrationId);
                    return new { t.RegistrationId, Eligible = TvRanking.Eligible(x.Progress), Finish = new TvFinish(key, x.Bib, x.FinishName, x.Category, x.Gender, f.CrossingAtUtc,
                        OfficialTimingPolicy.OfficialElapsed(f.ResultsElapsedMicroseconds, latestDecisions.GetValueOrDefault(t.RegistrationId)?.PenaltySeconds ?? 0),
                        x.Progress.Classification == OfficialClassification.Finished &&
                            latestDecisions[t.RegistrationId].EvidenceFingerprint == OfficialTimingPolicy.Fingerprint(t, false)) };
                }).ToArray();
            var finishes = candidates.Select(x => x.Finish).ToArray();
            var updates = candidates.Where(x => accepted.ContainsKey(x.RegistrationId))
                .Select(x =>
                {
                    var slot = accepted[x.RegistrationId];
                    return new { finish = x.Finish, at = Utc(slot.DecidedAtUtc),
                        replacement = firstAcceptance[(slot.RegistrationId, slot.OccurrenceId)] < slot.DecidedAtUtc };
                }).ToArray();
            // Keep finish-only rows and arrival feeds intact for existing consumers.
            var timed = candidates.Where(x => x.Eligible).Select(x => x.Finish).OrderBy(x => x.Elapsed).ThenBy(x => x.Key).ToArray();
            var standings = timed.Select(f => new TvRanking.Row(f.Key, f.Bib, f.Name, f.Division,
                f.Category, 0, "Finish", f.Elapsed!.Value, true, f.Official)).ToList();
            foreach (var runner in runners)
            {
                var id = runner.Progress.Timing.RegistrationId;
                if (conflicts.Contains(id) || TvRanking.LatestActive(runner.Progress) is not { } visit) continue;
                standings.Add(new(DisplayKey(id), runner.Bib, runner.FinishName, runner.Gender, runner.Category,
                    visit.Sequence, ScreenText(visit.Name), visit.GunElapsedMicroseconds!.Value, false, false));
            }
            var arrivals = runners.SelectMany(x => x.Progress.Timing.Visits.Where(v => v.CrossingAtUtc.HasValue)
                .Select(v => new { v.OccurrenceId, v.CrossingAtUtc, x.Bib, x.Name })).ToLookup(x => x.OccurrenceId);
            var stations = RaceOperations.Checkpoints(visits[race.Id].ToArray(), progress, now, item.Status == EventStatus.Live);
            var totals = stats.GetValueOrDefault(race.Id);
            result.Add(new {
                race.Id, race.DistanceKm, name = ScreenText(race.Name),
                scheduledGunUtc = setup == null ? (DateTimeOffset?)null : Utc(setup.ScheduledGunUtc),
                registered = totals?.Registered ?? 0, checkedIn = totals?.Checked ?? 0,
                started = progress.Count(x => x.Started), onCourse = item.Status == EventStatus.Live ? progress.Count(x => x.Active) : 0,
                finished = finishes.Length, official = finishes.Count(f => f.Official),
                dns = Count(OfficialClassification.Dns), dnf = Count(OfficialClassification.Dnf), dq = Count(OfficialClassification.Dq),
                starts = starts[race.Id].Select(x => new { name = ScreenText(x.Wave), at = Utc(x.GunAtUtc) }),
                basis = setup?.ResultsBasis.ToString(), cutoffBasis = setup?.CutoffBasis.ToString(),
                updates, latest = finishes.OrderByDescending(f => f.Finish).ThenBy(x => x.Key).Take(20).ToArray(),
                boards = new[] { "Overall", "Male", "Female" }.Select(division => new { division,
                    standings = TvRanking.Board(standings, division),
                    rows = timed.Where(x => division == "Overall" || x.Division == division).Take(6).ToArray() }).ToArray(),
                checkpoints = stations.Select(s => new { s.Sequence, name = ScreenText(s.Name), s.DistanceKm,
                    s.CutoffDurationSeconds, passed = s.AcceptedRunners, latest = s.LatestCrossingAtUtc,
                    arrivals = arrivals[s.OccurrenceId].OrderByDescending(x => x.CrossingAtUtc).ThenBy(x => x.Bib)
                        .Take(4).Select(x => new { x.Bib, x.Name, at = x.CrossingAtUtc }).ToArray() }).ToArray()
            });
        }
        return new(now, result.ToArray(), ids.ToHashSet());
    }
}
