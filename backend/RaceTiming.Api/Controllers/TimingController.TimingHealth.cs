using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using RaceTiming.Domain.Entities;

namespace RaceTiming.Api.Controllers;

public sealed partial class TimingController
{
    private static readonly TimingOutcome[] ExceptionOutcomes =
        [TimingOutcome.AmbiguousOccurrence, TimingOutcome.SlotConflict, TimingOutcome.SequenceConflict, TimingOutcome.SuspiciousClock];

    private IQueryable<TimingDecision> ExceptionDecisions =>
        db.Set<TimingDecision>().Where(x => ExceptionOutcomes.Contains(x.Outcome));

    [HttpGet("operations/timing-health")]
    [ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
    public Task<IActionResult> TimingHealth(Guid eventId, CancellationToken ct, Guid? raceId = null,
        Guid? checkpointId = null, Guid? occurrenceId = null, TimingOutcome? outcome = null,
        bool? resolved = null, int offset = 0, int limit = 25) =>
        ReadRaceControl(eventId, ct, async () =>
        {
            if (!GoodPage(offset, limit) || (occurrenceId.HasValue && !raceId.HasValue) ||
                (outcome.HasValue && !Enum.IsDefined(outcome.Value)))
                return BadRequest("Invalid page or filter. An occurrence requires a race.");

            var races = await db.Races.Where(x => x.EventId == eventId).OrderBy(x => x.Name).ThenBy(x => x.Id)
                .Select(x => new { raceId = x.Id, x.Name }).ToListAsync(ct);
            var stations = await db.Set<PhysicalCheckpoint>().Where(x => x.EventId == eventId)
                .OrderBy(x => x.Name).ThenBy(x => x.Id).Select(x => new { checkpointId = x.Id, x.Name }).ToListAsync(ct);
            var visits = await db.Set<TimingVisit>().Where(x => x.EventId == eventId)
                .OrderBy(x => x.RaceId).ThenBy(x => x.Sequence)
                .Select(x => new { x.RaceId, x.CheckpointId, x.OccurrenceId, x.Sequence, x.Name }).ToListAsync(ct);
            if ((raceId.HasValue && !races.Any(x => x.raceId == raceId)) ||
                (checkpointId.HasValue && !stations.Any(x => x.checkpointId == checkpointId)) ||
                (occurrenceId.HasValue && !visits.Any(x => x.OccurrenceId == occurrenceId &&
                    (!raceId.HasValue || x.RaceId == raceId) && (!checkpointId.HasValue || x.CheckpointId == checkpointId))))
                return NotFound();

            var observations = db.Set<TimingObservation>().AsNoTracking().Where(x => x.EventId == eventId &&
                (!raceId.HasValue || x.RaceId == raceId) && (!checkpointId.HasValue || x.CheckpointId == checkpointId));
            var scoped = from observation in observations
                         join decision in LatestDecisions on observation.Id equals decision.ObservationId into decisions
                         from decision in decisions.DefaultIfEmpty()
                         let current = (TimingOutcome?)decision.Outcome
                         let occurrence = current == TimingOutcome.AmbiguousOccurrence ? null :
                             decision.OccurrenceId ?? observation.ProposedOccurrenceId
                         where !occurrenceId.HasValue || occurrence == occurrenceId
                         let unresolved = current.HasValue && ExceptionOutcomes.Contains(current.Value)
                         let wasException = ExceptionDecisions.Any(x => x.ObservationId == observation.Id && x.Revision < decision.Revision)
                         select new { Observation = observation, Decision = decision, Current = current, Occurrence = occurrence,
                             Unresolved = unresolved, Resolved = !unresolved && (wasException || current == TimingOutcome.Invalidated) };

            var groups = await scoped.GroupBy(x => new { x.Observation.CheckpointId, x.Current })
                .Select(g => new { g.Key.CheckpointId, g.Key.Current, Received = g.Count(),
                    Unresolved = g.Count(x => x.Unresolved), Resolved = g.Count(x => x.Resolved),

                    LatestCrossing = g.Max(x => x.Observation.ObservedAtUtc) }).ToListAsync(ct);
            // Without filters, the slot projection supplies accepted membership. The observation
            // supplies its physical checkpoint, and the latest decision does not restrict the count.
            var slotObservations = raceId.HasValue || checkpointId.HasValue || occurrenceId.HasValue
                ? scoped.Select(row => row.Observation)
                : observations;
            var slots = await (from slot in db.Set<AcceptedTiming>()
                join observation in slotObservations on slot.ObservationId equals observation.Id
                where slot.EventId == eventId
                group slot by observation.CheckpointId into g
                select new { CheckpointId = g.Key, Count = g.Count() }).ToDictionaryAsync(x => x.CheckpointId, x => x.Count, ct);

            // One ordered lookup per station using the receipt index. The tie-breaker matches the exception page.
            var latestIds = await db.Set<PhysicalCheckpoint>().Where(x => x.EventId == eventId &&
                    (!checkpointId.HasValue || x.Id == checkpointId))
                .Select(station => scoped.Where(row => row.Observation.CheckpointId == station.Id)
                    .OrderByDescending(row => row.Observation.ReceivedAtUtc).ThenBy(row => row.Observation.Id)
                    .Select(row => (Guid?)row.Observation.Id).FirstOrDefault()).ToListAsync(ct);
            var receiptIds = latestIds.OfType<Guid>().ToArray();
            var latest = await observations.Where(x => receiptIds.Contains(x.Id))
                .Select(x => new { x.CheckpointId, x.ReceivedAtUtc, x.ObservedAtUtc, x.DeviceId, x.Id }).ToListAsync(ct);
            var latestByStation = latest.ToDictionary(x => x.CheckpointId);
            var byStation = groups.ToLookup(x => x.CheckpointId);
            var activity = stations.Where(station => (!checkpointId.HasValue || station.checkpointId == checkpointId) &&
                ((!raceId.HasValue && !occurrenceId.HasValue) || byStation.Contains(station.checkpointId) ||
                visits.Any(x => x.CheckpointId == station.checkpointId && (!raceId.HasValue || x.RaceId == raceId) &&
                    (!occurrenceId.HasValue || x.OccurrenceId == occurrenceId))))
                .Select(station =>
                {
                    var rows = byStation[station.checkpointId];
                    var receipt = latestByStation.GetValueOrDefault(station.checkpointId);
                    return new { station.checkpointId, station.Name,
                        raceIds = visits.Where(x => x.CheckpointId == station.checkpointId &&
                            (!raceId.HasValue || x.RaceId == raceId) && (!occurrenceId.HasValue || x.OccurrenceId == occurrenceId))
                            .Select(x => x.RaceId).Distinct(),
                        received = rows.Sum(x => x.Received), acceptedSlots = slots.GetValueOrDefault(station.checkpointId),
                        unresolved = rows.Sum(x => x.Unresolved),
                        latestReceiptUtc = receipt is null ? (DateTimeOffset?)null : Utc(receipt.ReceivedAtUtc),
                        latestCrossingUtc = rows.Any() ? (DateTimeOffset?)Utc(rows.Max(x => x.LatestCrossing)) : null,
                        receiptDelaySeconds = receipt is not null && receipt.ReceivedAtUtc >= receipt.ObservedAtUtc
                            ? (double?)(receipt.ReceivedAtUtc - receipt.ObservedAtUtc).TotalSeconds : null,
                        latestReceiptObservationId = receipt?.Id,
                        lastKnownDeviceId = receipt is not null && receipt.DeviceId != Guid.Empty ? (Guid?)receipt.DeviceId : null };
                });

            // Keep the unresolved page driven by event observations even when exceptions are sparse.
            // Joining on outcome alone lets MySQL start at the unscoped decision table.
            var allDecisions = db.Set<TimingDecision>();
            var exceptions = resolved switch
            {
                true => scoped.Where(x => x.Resolved && (!outcome.HasValue || x.Current == outcome)),
                false => from row in scoped
                         let current = allDecisions.Where(x => x.ObservationId == row.Observation.Id)
                             .OrderByDescending(x => x.Revision).Select(x => (TimingOutcome?)x.Outcome).FirstOrDefault()
                         where ExceptionOutcomes.Contains(current ?? TimingOutcome.Accepted) &&
                             (!outcome.HasValue || current == outcome)
                         select row,
                _ => scoped.Where(x => (x.Unresolved || x.Resolved) && (!outcome.HasValue || x.Current == outcome))
            };
            // The groups already cover this snapshot and every decision filter.
            var total = groups.Where(x => !outcome.HasValue || x.Current == outcome)
                .Sum(x => resolved switch { true => x.Resolved, false => x.Unresolved, _ => x.Unresolved + x.Resolved });
            var page = await exceptions.OrderByDescending(x => x.Observation.ReceivedAtUtc).ThenBy(x => x.Observation.Id)
                .Skip(offset).Take(limit).ToListAsync(ct);
            var registrations = page.Select(x => x.Observation.RegistrationId).Distinct().ToArray();
            var names = await db.Registrations.Where(x => x.EventId == eventId && registrations.Contains(x.Id))
                .Select(x => new { x.Id, x.BibDisplayName, x.Runner.FirstName, x.Runner.LastName }).ToListAsync(ct);
            var nameById = names.ToDictionary(x => x.Id,
                x => Registration.DisplayName(x.BibDisplayName, x.FirstName, x.LastName));
            return Ok(new { eventId, raceId, checkpointId, occurrenceId, calculatedAtUtc = DateTime.UtcNow, races, stations, visits,
                received = groups.Sum(x => x.Received), acceptedObservations = groups.Where(x => x.Current == TimingOutcome.Accepted).Sum(x => x.Received),
                acceptedSlots = slots.Values.Sum(), unresolved = groups.Sum(x => x.Unresolved), resolved = groups.Sum(x => x.Resolved),
                decisions = groups.Where(x => x.Current.HasValue).GroupBy(x => x.Current!.Value)
                    .ToDictionary(x => x.Key.ToString(), x => x.Sum(y => y.Received)), activity, total, offset, limit,
                items = page.Select(x => new { observationId = x.Observation.Id, x.Observation.BibNumber,
                    name = nameById.GetValueOrDefault(x.Observation.RegistrationId), x.Observation.RaceId,
                    x.Observation.CheckpointId, occurrenceId = x.Occurrence,
                    observedAtUtc = Utc(x.Observation.ObservedAtUtc), receivedAtUtc = Utc(x.Observation.ReceivedAtUtc),
                    outcome = x.Current!.Value.ToString(), x.Decision.Reason, resolved = x.Resolved }) });
        });
}
