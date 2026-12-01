using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using RaceTiming.Application;
using RaceTiming.Domain.Entities;
using RaceTiming.Domain.Enums;

namespace RaceTiming.Api.Controllers;

public sealed partial class TimingController
{
    [HttpGet("operations")]
    [ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
    public Task<IActionResult> Operations(Guid eventId, CancellationToken ct, Guid? raceId = null) =>
        ReadRaceControl(eventId, ct, async item =>
        {
            var now = DateTimeOffset.UtcNow;
            var live = item.Status == EventStatus.Live;
            var races = await db.Races.AsNoTracking().Where(x => x.EventId == eventId && (!raceId.HasValue || x.Id == raceId))
                .OrderBy(x => x.Name).ThenBy(x => x.Id).Select(x => new { x.Id, x.Name, x.DistanceKm, x.Status }).ToListAsync(ct);
            if (raceId.HasValue && races.Count == 0) return NotFound();

            var registrations = (await db.Registrations.Where(x => x.EventId == eventId && (!raceId.HasValue || x.RaceId == raceId))
                .GroupBy(x => new { x.RaceId, x.RegistrationStatus })
                .Select(x => new { x.Key.RaceId, Status = x.Key.RegistrationStatus, Count = x.Count() }).ToListAsync(ct))
                .ToLookup(x => x.RaceId);
            var setups = await db.Set<RaceTimingSetup>().AsNoTracking()
                .Where(x => x.EventId == eventId && (!raceId.HasValue || x.RaceId == raceId)).ToListAsync(ct);
            var visits = (await db.Set<TimingVisit>().AsNoTracking()
                .Where(x => x.EventId == eventId && (!raceId.HasValue || x.RaceId == raceId)).ToListAsync(ct)).ToLookup(x => x.RaceId);
            var stationIds = visits.SelectMany(x => x).Select(x => x.CheckpointId).Distinct().ToArray();
            var stations = await db.Set<PhysicalCheckpoint>().AsNoTracking()
                .Where(x => x.EventId == eventId && stationIds.Contains(x.Id)).ToDictionaryAsync(x => x.Id, x => x.Name, ct);
            var entries = await OperationsEntries(eventId, raceId)
                .Select(x => new { x.Roster, x.RegistrationStatus, x.Classification }).ToListAsync(ct);
            var timing = await CalculateResults(eventId, setups, entries.Select(x => x.Roster).ToArray(), ct, restrictToEntries: false, frozenVisits: visits);
            var runners = timing.Select((row, index) => (entries[index].Roster.RaceId,
                Progress: new OperationsProgress(row, entries[index].RegistrationStatus, entries[index].Classification)))
                .ToLookup(x => x.RaceId, x => x.Progress);
            var outcomes = (await OperationsOutcomes(eventId, raceId)
                .GroupBy(x => new { x.RaceId, x.Outcome, x.OccurrenceId })
                .Select(x => new { x.Key.RaceId, x.Key.Outcome, x.Key.OccurrenceId, Count = x.Count() })
                .ToListAsync(ct)).ToLookup(x => x.RaceId);
            var armed = setups.Select(x => x.RaceId).ToHashSet();

            var result = races.Select(race =>
            {
                var raceRunners = runners[race.Id].ToArray();
                var registrationCounts = registrations[race.Id].ToDictionary(x => x.Status, x => x.Count);
                var counts = new OperationsCounts(registrationCounts.Values.Sum(), registrationCounts.GetValueOrDefault(RegistrationStatus.Confirmed),
                    raceRunners.Length, raceRunners.Count(x => x.Started), live ? raceRunners.Count(x => x.Active) : 0,
                    raceRunners.Count(x => x.Classification == OfficialClassification.Finished),
                    raceRunners.Count(x => x.Classification == OfficialClassification.Dns),
                    raceRunners.Count(x => x.Classification == OfficialClassification.Dnf),
                    raceRunners.Count(x => x.Classification == OfficialClassification.Dq),
                    raceRunners.Count(x => x.Timing.ProvisionalFinish is not null),
                    registrationCounts.GetValueOrDefault(RegistrationStatus.Pending),
                    registrationCounts.GetValueOrDefault(RegistrationStatus.Waitlisted),
                    registrationCounts.GetValueOrDefault(RegistrationStatus.Cancelled),
                    registrationCounts.GetValueOrDefault(RegistrationStatus.Dns),
                    registrationCounts.GetValueOrDefault(RegistrationStatus.Dnf),
                    registrationCounts.GetValueOrDefault(RegistrationStatus.Disqualified));
                var checkpoints = RaceOperations.Checkpoints(visits[race.Id].ToArray(), raceRunners, now, live);
                var raceOutcomes = outcomes[race.Id];
                var byOutcome = raceOutcomes.GroupBy(x => x.Outcome).ToDictionary(x => x.Key, x => x.Sum(y => y.Count));
                var occurrenceExceptions = raceOutcomes.Where(x => x.OccurrenceId.HasValue && x.Outcome != TimingOutcome.Invalidated)
                    .GroupBy(x => x.OccurrenceId!.Value).ToDictionary(x => x.Key, x => x.Sum(y => y.Count));
                var rejected = byOutcome.GetValueOrDefault(TimingOutcome.Invalidated);
                var exceptions = new OperationsExceptions(byOutcome.Values.Sum() - rejected, rejected,
                    byOutcome.GetValueOrDefault(TimingOutcome.SuspiciousClock),
                    byOutcome.GetValueOrDefault(TimingOutcome.AmbiguousOccurrence), checkpoints.Sum(x => x.MissingSplits));
                return new { raceId = race.Id, race.Name, race.DistanceKm, status = race.Status.ToString(),
                    armed = armed.Contains(race.Id), counts, exceptions,
                    checkpoints = checkpoints.Select(x => new { timing = x, physicalCheckpointName = stations.GetValueOrDefault(x.CheckpointId), unresolvedObservations =
                        occurrenceExceptions.GetValueOrDefault(x.OccurrenceId) }) };
            }).ToArray();

            return Ok(new { eventId, raceId, eventStatus = item.Status.ToString(), calculatedAtUtc = now, counts = result.Select(x => x.counts).Aggregate(new OperationsCounts(), (a, b) => a + b),
                exceptions = result.Select(x => x.exceptions).Aggregate(new OperationsExceptions(), (a, b) => a + b), races = result });
        });

    [HttpGet("operations/runners")]
    [ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
    public Task<IActionResult> OperationsRunners(Guid eventId, CancellationToken ct, Guid? raceId = null,
        Guid? waveId = null, OfficialClassification? status = null, string? search = null, int offset = 0, int limit = 25, string? bib = null) =>
        ReadRaceControl(eventId, ct, async item =>
        {
            if (!GoodPage(offset, limit) || search?.Length > 100 || bib?.Length > 32 || (status.HasValue && !Enum.IsDefined(status.Value)))
                return BadRequest("Use a valid status, a search up to 100 characters, a nonnegative offset and a limit from 1 to 100.");
            if (raceId.HasValue && !await db.Races.AnyAsync(x => x.EventId == eventId && x.Id == raceId, ct))
                return NotFound();
            var now = DateTimeOffset.UtcNow;
            var live = item.Status == EventStatus.Live;
            var query = OperationsEntries(eventId, raceId);
            if (!string.IsNullOrWhiteSpace(bib)) query = query.Where(x => x.Roster.BibNumber == bib.Trim());
            if (waveId.HasValue) query = query.Where(x => x.Roster.WaveId == waveId);
            if (status.HasValue) query = query.Where(x => x.Classification == status);
            if (!string.IsNullOrWhiteSpace(search))
            {
                var term = search.Trim();
                query = query.Where(x => x.Roster.BibNumber.Contains(term) || (x.DisplayName != null && x.DisplayName.Contains(term)) ||
                    (x.FirstName + " " + x.LastName).Contains(term));
            }
            var total = await query.CountAsync(ct);
            var page = await query.OrderBy(x => x.RaceName).ThenBy(x => x.Roster.RaceId).ThenBy(x => x.Roster.BibNumber)
                .ThenBy(x => x.Roster.RegistrationId).Skip(offset).Take(limit).ToListAsync(ct);
            var raceIds = page.Select(x => x.Roster.RaceId).Distinct().ToArray();
            var setups = await db.Set<RaceTimingSetup>().AsNoTracking().Where(x => x.EventId == eventId && raceIds.Contains(x.RaceId)).ToListAsync(ct);
            var results = await CalculateResults(eventId, setups, page.Select(x => x.Roster).ToArray(), ct, restrictToEntries: true);
            var ids = page.Select(x => x.Roster.RegistrationId).ToArray();
            var unresolved = await OperationsOutcomes(eventId, raceId).Where(x => ids.Contains(x.RegistrationId) && x.Outcome != TimingOutcome.Invalidated)
                .GroupBy(x => x.RegistrationId).Select(x => new { Id = x.Key, Count = x.Count() }).ToDictionaryAsync(x => x.Id, x => x.Count, ct);
            var items = results.Select((timing, index) =>
                RunnerProgress(page[index], timing, live, now, unresolved.GetValueOrDefault(timing.RegistrationId))).ToArray();
            var races = await db.Races.AsNoTracking().Where(x => x.EventId == eventId)
                .OrderBy(x => x.Name).ThenBy(x => x.Id).Select(x => new { raceId = x.Id, x.Name }).ToListAsync(ct);
            return Ok(new { eventId, raceId, eventStatus = item.Status.ToString(), calculatedAtUtc = now, offset, limit, total, items, races });
        });

    [HttpGet("operations/runners/{registrationId:guid}")]
    [ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
    public Task<IActionResult> OperationsRunner(Guid eventId, Guid registrationId, CancellationToken ct) =>
        ReadRaceControl(eventId, ct, async item =>
        {
            var row = await OperationsEntries(eventId, null).SingleOrDefaultAsync(x => x.Roster.RegistrationId == registrationId, ct);
            if (row is null) return NotFound();
            var setup = await db.Set<RaceTimingSetup>().AsNoTracking()
                .SingleAsync(x => x.EventId == eventId && x.RaceId == row.Roster.RaceId, ct);
            var timing = (await CalculateResults(setup, [row.Roster], ct))[0];
            var unresolved = await OperationsOutcomes(eventId, row.Roster.RaceId)
                .Where(x => x.RegistrationId == registrationId && x.Outcome != TimingOutcome.Invalidated)
                .GroupBy(x => x.OccurrenceId).Select(x => new { OccurrenceId = x.Key, Count = x.Count() }).ToListAsync(ct);
            var byOccurrence = unresolved.Where(x => x.OccurrenceId.HasValue).ToDictionary(x => x.OccurrenceId!.Value, x => x.Count);
            var now = DateTimeOffset.UtcNow;
            return Ok(new { eventId, registrationId, eventStatus = item.Status.ToString(), calculatedAtUtc = now,
                runner = RunnerProgress(row, timing, item.Status == EventStatus.Live, now, unresolved.Sum(x => x.Count)),
                unresolvedWithoutOccurrence = unresolved.Where(x => !x.OccurrenceId.HasValue).Sum(x => x.Count),
                timing.CutoffBasis, visits = timing.Visits.Select(visit => new { timing = visit,
                    unresolvedObservations = byOccurrence.GetValueOrDefault(visit.OccurrenceId) }) });
        });

    private static object RunnerProgress(OperationsEntry row, RegistrationTiming timing, bool live, DateTimeOffset now, int unresolved)
    {
        var progress = new OperationsProgress(timing, row.RegistrationStatus, row.Classification);
        var last = progress.Last;
        var elapsed = timing.ResultsBasis == nameof(TimingBasis.Gun) ? last?.GunElapsedMicroseconds : last?.NetElapsedMicroseconds;
        return new { timing.RegistrationId, timing.BibNumber,
            name = Registration.DisplayName(row.DisplayName, row.FirstName, row.LastName),
            row.Roster.RaceId, row.RaceName, timing.WaveId, row.WaveName, timing.OfficialGunAtUtc, timing.IndividualStartAtUtc,
            classification = row.Classification.ToString(), registrationStatus = row.RegistrationStatus.ToString(),
            started = progress.Started, active = live && progress.Active, last = VisitProgress(last),
            nextExpected = live ? VisitProgress(progress.Next(now)) : null,
            elapsedMicroseconds = elapsed >= 0 ? elapsed : null, timing.ResultsBasis, finishAtUtc = timing.ProvisionalFinish?.CrossingAtUtc,
            missingOccurrenceIds = timing.Visits.Where(progress.IsMissing).Select(x => x.OccurrenceId),
            unresolvedObservations = unresolved };
    }

    private static object? VisitProgress(CalculatedVisit? visit) => visit is null ? null :
        new { visit.OccurrenceId, visit.CheckpointId, visit.Sequence, visit.Name, visit.CrossingAtUtc };

    private IQueryable<OperationsEntry> OperationsEntries(Guid eventId, Guid? raceId)
    {
        var decisions = OfficialDecisions(eventId);
        return from roster in db.Set<TimingRosterEntry>().AsNoTracking()
            join registration in db.Registrations on roster.RegistrationId equals registration.Id
            join race in db.Races on roster.RaceId equals race.Id
            where roster.EventId == eventId && registration.EventId == eventId && race.EventId == eventId &&
                (!raceId.HasValue || roster.RaceId == raceId)
            select new OperationsEntry
            {
                Roster = roster, RegistrationStatus = registration.RegistrationStatus, RaceName = race.Name,
                WaveName = db.Set<StartWave>().Where(x => x.Id == roster.WaveId && x.RaceId == roster.RaceId)
                    .Select(x => x.Name).FirstOrDefault(),
                DisplayName = registration.BibDisplayName, FirstName = registration.Runner.FirstName, LastName = registration.Runner.LastName,
                Classification = decisions.Where(x => x.RegistrationId == roster.RegistrationId && x.RaceId == roster.RaceId)
                    .OrderByDescending(x => x.Revision).Select(x => (OfficialClassification?)x.Classification).FirstOrDefault()
                    ?? OfficialClassification.Pending
            };
    }

    private IQueryable<OperationsOutcome> OperationsOutcomes(Guid eventId, Guid? raceId)
    {
        var decisions = db.Set<TimingDecision>();
        return from observation in db.Set<TimingObservation>().AsNoTracking()
            where observation.EventId == eventId && (!raceId.HasValue || observation.RaceId == raceId)
            let outcome = decisions.Where(x => x.ObservationId == observation.Id).OrderByDescending(x => x.Revision)
                .Select(x => (TimingOutcome?)x.Outcome).FirstOrDefault()
            where outcome.HasValue && outcome.Value != TimingOutcome.Accepted
            select new OperationsOutcome
            {
                RaceId = observation.RaceId, RegistrationId = observation.RegistrationId, Outcome = outcome.Value,
                OccurrenceId = outcome == TimingOutcome.AmbiguousOccurrence ? null :
                    decisions.Where(x => x.ObservationId == observation.Id).OrderByDescending(x => x.Revision)
                        .Select(x => x.OccurrenceId).FirstOrDefault() ?? observation.ProposedOccurrenceId
            };
    }

    private sealed class OperationsEntry
    {
        public required TimingRosterEntry Roster { get; init; }
        public required string RaceName { get; init; }
        public string? WaveName { get; init; }
        public string? DisplayName { get; init; }
        public required string FirstName { get; init; }
        public required string LastName { get; init; }
        public RegistrationStatus RegistrationStatus { get; init; }
        public OfficialClassification Classification { get; init; }
    }

    private sealed class OperationsOutcome
    {
        public Guid RaceId { get; init; }
        public Guid RegistrationId { get; init; }
        public Guid? OccurrenceId { get; init; }
        public TimingOutcome Outcome { get; init; }
    }
}
