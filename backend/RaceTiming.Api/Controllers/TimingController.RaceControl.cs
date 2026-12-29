using System.Text.Json.Serialization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using RaceTiming.Application;
using RaceTiming.Domain.Entities;
using RaceTiming.Domain.Enums;

namespace RaceTiming.Api.Controllers;

public sealed partial class TimingController
{
    private IQueryable<TimingDecision> LatestDecisions => Latest(db.Set<TimingDecision>());

    private IQueryable<TimingDecision> Latest(IQueryable<TimingDecision> decisions) => decisions.Where(x =>
        !db.Set<TimingDecision>().Any(next => next.ObservationId == x.ObservationId && next.Revision > x.Revision));

    private IQueryable<OfficialRunnerDecision> OfficialDecisions(Guid eventId) =>
        db.Set<OfficialRunnerDecision>().AsNoTracking().Where(x => x.EventId == eventId);

    private IQueryable<TimingRosterEntry> BibConflicts(Guid eventId) =>
        db.Set<TimingRosterEntry>().Where(x => x.EventId == eventId && db.Registrations.Any(live =>
            live.EventId == eventId && live.Id != x.RegistrationId && live.BibNumber == x.BibNumber));

    private static bool GoodPage(int offset, int limit) => offset >= 0 && limit is >= 1 and <= 100;

    [HttpGet("control")]
    public Task<IActionResult> ControlOverview(Guid eventId, CancellationToken ct) =>
        ReadRaceControl(eventId, ct, async () =>
        {
            var races = await (from setup in db.Set<RaceTimingSetup>()
                join race in db.Races on setup.RaceId equals race.Id
                where setup.EventId == eventId
                orderby race.Name, race.Id
                select new { raceId = race.Id, race.Name, setup.TimeZoneId,
                    registered = db.Set<TimingRosterEntry>().Count(x => x.EventId == eventId && x.RaceId == race.Id),
                    acceptedVisits = db.Set<AcceptedTiming>().Count(x => x.EventId == eventId && x.RaceId == race.Id),
                    recordedFinishes = db.Set<AcceptedTiming>().Count(x => x.EventId == eventId && x.RaceId == race.Id &&
                        db.Set<TimingVisit>().Any(v => v.RaceId == race.Id && v.OccurrenceId == x.OccurrenceId && v.IsFinish)) })
                .ToListAsync(ct);
            var actionable = await Exceptions(eventId).CountAsync(ct);
            return Ok(new { races, actionable, bibConflicts = await BibConflicts(eventId).CountAsync(ct) });
        });

    private IQueryable<EvidenceException> Exceptions(Guid eventId) =>
        from decision in Latest(ExceptionDecisions)
        join observation in db.Set<TimingObservation>() on decision.ObservationId equals observation.Id
        where observation.EventId == eventId
        select new EvidenceException
        {
            ObservationId = observation.Id, RaceId = observation.RaceId, RegistrationId = observation.RegistrationId,
            BibNumber = observation.BibNumber, ObservedAtUtc = observation.ObservedAtUtc,
            ReceivedAtUtc = observation.ReceivedAtUtc, Outcome = decision.Outcome, Reason = decision.Reason,
            Revision = decision.Revision
        };

    private sealed class EvidenceException
    {
        public Guid ObservationId { get; init; }
        public Guid RaceId { get; init; }
        public Guid RegistrationId { get; init; }
        public required string BibNumber { get; init; }
        public DateTime ObservedAtUtc { get; init; }
        public required string Reason { get; init; }
        public DateTime ReceivedAtUtc { get; init; }
        public TimingOutcome Outcome { get; init; }
        public int Revision { get; init; }
    }

    [HttpGet("control/exceptions")]
    public Task<IActionResult> ControlExceptions(Guid eventId, CancellationToken ct, string kind = "evidence", int offset = 0, int limit = 25) =>
        ReadRaceControl(eventId, ct, async () =>
        {
            if (!GoodPage(offset, limit)) return BadRequest("Use a nonnegative offset and a limit from 1 to 100.");
            if (kind == "bib")
            {
                var conflicts = BibConflicts(eventId);
                var items = await conflicts.OrderBy(x => x.RegistrationId).Skip(offset).Take(limit)
                    .Select(x => new { x.RegistrationId, x.RaceId, x.BibNumber }).ToListAsync(ct);
                return Ok(new { offset, limit, total = await conflicts.CountAsync(ct), items });
            }
            if (kind != "evidence") return BadRequest("Choose evidence or bib.");
            var query = Exceptions(eventId);
            var rows = await query.OrderByDescending(x => x.ReceivedAtUtc).ThenBy(x => x.ObservationId)
                .Skip(offset).Take(limit).ToListAsync(ct);
            var raceIds = rows.Where(x => x.Outcome == TimingOutcome.SuspiciousClock).Select(x => x.RaceId).Distinct().ToArray();
            var setups = await db.Set<RaceTimingSetup>().Where(x => x.EventId == eventId && raceIds.Contains(x.RaceId))
                .ToDictionaryAsync(x => x.RaceId, ct);
            return Ok(new { offset, limit, total = await query.CountAsync(ct), items = rows.Select(x => new
            {
                x.ObservationId, x.RaceId, x.RegistrationId, x.BibNumber, x.Revision,
                receivedAtUtc = Utc(x.ReceivedAtUtc), outcome = x.Outcome.ToString(),
                diagnostic = CaptureDiagnostic(x.ObservedAtUtc, x.ReceivedAtUtc, x.Revision, x.Outcome, x.Reason,
                    setups.GetValueOrDefault(x.RaceId))
            }) });
        });

    [HttpGet("control/races/{raceId:guid}/runners")]
    public Task<IActionResult> ControlRunners(Guid eventId, Guid raceId, CancellationToken ct, int offset = 0, int limit = 25, bool grid = false) =>
        grid ? ResultSnapshot(eventId, ct, raceId) :
        ReadResults(eventId, raceId, ct, async setup =>
        {
            if (!GoodPage(offset, limit)) return BadRequest("Use a nonnegative offset and a limit from 1 to 100.");
            var status = await db.Events.Where(x => x.Id == eventId).Select(x => x.Status).SingleAsync(ct);
            var result = await RaceResultsSnapshot(eventId, raceId, status, setup, ct, offset, limit);
            return Ok(new { offset, limit, total = await ResultsRoster(setup).CountAsync(ct),
                items = result.Items, setup.TimeZoneId, status = status.ToString(), validated = false });
        });

    // ReadRaceControl pins one RepeatableRead transaction to this DbContext. The first
    // ordinary event SELECT establishes the InnoDB read view for every race below.
    [HttpGet("control/runners")]
    public Task<IActionResult> ResultSnapshot(Guid eventId, CancellationToken ct, [FromQuery] Guid? raceId = null) =>
        ReadRaceControl(eventId, ct, async item =>
        {
            if (item.Status is not (EventStatus.Ready or EventStatus.Live or EventStatus.Completed))
                return NotFound();

            var races = await db.Races.AsNoTracking().TagWith("Runner Results scope")
                .Where(x => x.EventId == eventId && x.Status == RecordStatus.Active &&
                    (!raceId.HasValue || x.Id == raceId))
                .OrderBy(x => x.Name).ThenBy(x => x.Id)
                .Select(x => new { raceId = x.Id, x.Name }).ToArrayAsync(ct);
            if (raceId.HasValue && races.Length == 0) return NotFound();

            var setups = await db.Set<RaceTimingSetup>().AsNoTracking()
                .Where(x => x.EventId == eventId && (!raceId.HasValue || x.RaceId == raceId))
                .ToDictionaryAsync(x => x.RaceId, ct);
            var items = new List<object>();
            var validated = item.Status == EventStatus.Completed;
            foreach (var race in races)
            {
                var result = await RaceResultsSnapshot(eventId, race.raceId, item.Status, setups.GetValueOrDefault(race.raceId), ct);
                items.AddRange(result.Items);
                validated &= result.Validated;
            }
            return Ok(new
            {
                eventId, raceId, races, status = item.Status.ToString(), item.TimeZoneId,
                validated = validated && items.Count != 0, total = items.Count, items
            });
        });

    private async Task<(List<object> Items, bool Validated)> RaceResultsSnapshot(
        Guid eventId, Guid raceId, EventStatus status, RaceTimingSetup? setup, CancellationToken ct,
        int offset = 0, int? limit = null)
    {
        // The existing paged calculation-warnings view uses frozen entries only.
        var grid = limit == null;
        List<TimingRosterEntry> entries = [];
        if (setup != null)
        {
            IQueryable<TimingRosterEntry> roster = ResultsRoster(setup).OrderBy(x => x.RegistrationId);
            if (limit is int size) roster = roster.Skip(offset).Take(size);
            entries = await roster.ToListAsync(ct);
        }
        var profiles = await db.Registrations.Where(x => grid && x.EventId == eventId && x.RaceId == raceId)
            .Select(x => new { x.Id, x.Runner.FirstName, x.Runner.LastName, x.Runner.Gender, x.Team,
                AgeGroup = x.RaceCategory == null ? null : x.RaceCategory.Name })
            .ToDictionaryAsync(x => x.Id, ct);
        var ids = entries.Select(x => x.RegistrationId).ToArray();
        var decisions = OfficialDecisions(eventId).Where(x => x.RaceId == raceId);
        var latest = await decisions.Where(x => ids.Contains(x.RegistrationId) &&
            !decisions.Any(next => next.RegistrationId == x.RegistrationId && next.Revision > x.Revision))
            .ToDictionaryAsync(x => x.RegistrationId, ct);
        var conflicts = await BibConflicts(eventId).Where(x => ids.Contains(x.RegistrationId))
            .Select(x => x.RegistrationId).ToListAsync(ct);
        RegistrationTiming[] results = setup == null ? [] : await CalculateResults(setup, entries, ct);
        var rows = results.Select(timing =>
        {
            var decision = latest.GetValueOrDefault(timing.RegistrationId);
            var bibConflict = conflicts.Contains(timing.RegistrationId);
            var profile = profiles.GetValueOrDefault(timing.RegistrationId);
            var penaltySeconds = decision?.PenaltySeconds ?? 0;
            var recorded = timing.ProvisionalFinish is { ResultsElapsedUnavailableReason: null,
                ResultsElapsedMicroseconds: >= 0 } finish ? finish.ResultsElapsedMicroseconds : null;
            return new
            {
                raceId, runnerName = $"{profile?.FirstName} {profile?.LastName}".Trim(),
                gender = profile?.Gender, ageGroup = profile?.AgeGroup, team = profile?.Team,
                penaltySeconds, recorded, official = OfficialTimingPolicy.OfficialElapsed(recorded, penaltySeconds),
                timing, warnings = CalculationWarnings(timing), bibConflict, classification = (decision?.Classification ?? OfficialClassification.Pending).ToString(),
                revision = decision?.Revision ?? 0,
                needsReview = decision is { Classification: not OfficialClassification.Pending } &&
                    decision.EvidenceFingerprint != OfficialTimingPolicy.Fingerprint(timing, bibConflict)
            };
        }).ToArray();
        var eligible = rows.Where(x => grid && x.classification == nameof(OfficialClassification.Finished) &&
            !x.needsReview && !x.bibConflict && x.official.HasValue &&
            TvRanking.Eligible(new(x.timing, default, OfficialClassification.Finished))).ToArray();
        var overall = OfficialTimingPolicy.Places(eligible.Select(x => (x.timing.RegistrationId, x.official!.Value, (string?)"All")));
        var gender = OfficialTimingPolicy.Places(eligible.Select(x => (x.timing.RegistrationId, x.official!.Value, (string?)Division(x.gender))));
        var age = OfficialTimingPolicy.Places(eligible.Select(x => (x.timing.RegistrationId, x.official!.Value, x.ageGroup)));
        int? Rank(Dictionary<Guid, int> places, Guid id) => places.TryGetValue(id, out var place) ? place : null;
        var items = rows.Select(x => (object)new
        {
            x.raceId, x.runnerName, x.gender, x.ageGroup, x.team, x.penaltySeconds, x.recorded, x.official,
            x.timing, x.warnings, x.bibConflict, x.classification, x.revision, x.needsReview,
            overallRank = Rank(overall, x.timing.RegistrationId), genderRank = Rank(gender, x.timing.RegistrationId),
            ageGroupRank = Rank(age, x.timing.RegistrationId)
        }).ToList();

        if (!grid) return (items, false);

        // Keep frozen bib ownership. A newly eligible registration is visible even before
        // an authorized roster amendment, but has no timing slots or official decision.
        var frozen = ids.ToHashSet();
        var registrations = await EligibleRoster(eventId, raceId).OrderBy(x => x.Id)
            .Select(x => new { x.Id, x.BibNumber }).ToListAsync(ct);
        foreach (var registration in registrations.Where(x => !frozen.Contains(x.Id)))
        {
            var profile = profiles[registration.Id];
            items.Add(new
            {
                raceId, runnerName = $"{profile.FirstName} {profile.LastName}".Trim(),
                profile.Gender, profile.AgeGroup, profile.Team,
                timing = new { registrationId = registration.Id, registration.BibNumber, visits = Array.Empty<object>() },
                awaitingRoster = true, classification = nameof(OfficialClassification.Pending),
                penaltySeconds = 0, revision = 0, warnings = Array.Empty<string>(),
                needsReview = false, bibConflict = false, recorded = (long?)null, official = (long?)null,
                overallRank = (int?)null, genderRank = (int?)null, ageGroupRank = (int?)null
            });
        }

        var validated = status == EventStatus.Completed && items.Count == rows.Length &&
            rows.All(x => !x.needsReview && !x.bibConflict && x.classification != nameof(OfficialClassification.Pending) &&
                (x.classification != nameof(OfficialClassification.Finished) || overall.ContainsKey(x.timing.RegistrationId))) &&
            !await Exceptions(eventId).AnyAsync(x => x.RaceId == raceId, ct);
        return (items, validated);
    }

    private static IReadOnlyList<string> CalculationWarnings(RegistrationTiming timing)
    {
        var warnings = new List<string>();
        if (timing.Readiness.MissingOfficialGun) warnings.Add("missing_official_gun");
        if (timing.Readiness.MissingIndividualStart) warnings.Add("missing_individual_start");
        if (timing.Readiness.MissingMandatoryOccurrences.Count > 0) warnings.Add("missing_mandatory_evidence");
        if (timing.RaceCutoff?.Status == "over_limit" || timing.Visits.Any(x => x.Cutoff?.Status == "over_limit"))
            warnings.Add("calculated_cutoff_exceeded");
        return warnings;
    }

    public sealed record ClassificationInput(OfficialClassification? Classification, int? ExpectedRevision, string Reason,
        [property: JsonNumberHandling(JsonNumberHandling.Strict)] int? PenaltySeconds = null);

    [HttpPost("control/races/{raceId:guid}/runners/{registrationId:guid}/classification")]
    public Task<IActionResult> Classify(Guid eventId, Guid raceId, Guid registrationId, ClassificationInput input, CancellationToken ct) =>
        Write(eventId, ct, async item =>
        {
            if (input.PenaltySeconds is < 0) return BadRequest("Penalty seconds must be nonnegative.");
            if (input.Classification is not OfficialClassification classification || !Enum.IsDefined(classification) ||
                input.ExpectedRevision is not int expectedRevision || expectedRevision < 0 || !ValidText(input.Reason, 300))
                return BadRequest("Provide a classification, expected revision and reason of up to 300 characters.");
            var setup = await db.Set<RaceTimingSetup>().SingleOrDefaultAsync(x => x.EventId == eventId && x.RaceId == raceId, ct);
            if (setup is null) return NotFound();
            var entry = await ResultsRoster(setup).SingleOrDefaultAsync(x => x.RegistrationId == registrationId, ct);
            if (entry is null) return NotFound();
            if (item.Status is not (EventStatus.Live or EventStatus.Completed))
                return ConflictProblem("classification_closed", "Official classification requires a live or completed event.");
            var last = await OfficialDecisions(eventId).Where(x => x.RegistrationId == registrationId)
                .OrderByDescending(x => x.Revision).FirstOrDefaultAsync(ct);
            if ((last?.Revision ?? 0) != expectedRevision)
                return ConflictProblem("stale_classification", "Reload the runner before changing the official classification.");

            var timing = (await CalculateResults(setup, [entry], ct))[0];
            var bibConflict = await HasConflictingLiveBibOwner(eventId, entry.RegistrationId, entry.BibNumber, ct);
            if (!OfficialTimingPolicy.CanClassify(classification, timing, bibConflict))
                return ConflictProblem("finish_evidence_required", "Finished requires an accepted finish crossing and a reconciled bib.");
            var decision = new OfficialRunnerDecision
            {
                EventId = eventId, RaceId = raceId, RegistrationId = registrationId, Revision = expectedRevision + 1,
                PenaltySeconds = input.PenaltySeconds ?? last?.PenaltySeconds ?? 0,
                Classification = classification, ActorUserId = Actor, Reason = input.Reason.Trim(),
                DecidedAtUtc = Instant(DateTimeOffset.UtcNow), EvidenceFingerprint = OfficialTimingPolicy.Fingerprint(timing, bibConflict)
            };
            db.Add(decision);
            audit.Record(User, "Timing.ClassificationDecided", nameof(OfficialRunnerDecision), registrationId.ToString(), item.OrganizerId);
            return StatusCode(201, new { decision.Revision, classification = decision.Classification.ToString() });
        });

    [HttpGet("control/audit")]
    public Task<IActionResult> ControlAudit(Guid eventId, CancellationToken ct, string kind = "classification", int offset = 0, int limit = 25) =>
        ReadRaceControl(eventId, ct, async () =>
        {
            if (!GoodPage(offset, limit)) return BadRequest("Use a nonnegative offset and a limit from 1 to 100.");
            if (kind == "evidence")
            {
                var evidence = from decision in db.Set<TimingDecision>()
                    join observation in db.Set<TimingObservation>() on decision.ObservationId equals observation.Id
                    where observation.EventId == eventId
                    select new { observation.BibNumber, decision };
                var rows = await evidence.OrderByDescending(x => x.decision.DecidedAtUtc).ThenBy(x => x.decision.ObservationId)
                    .ThenByDescending(x => x.decision.Revision).Skip(offset).Take(limit).ToListAsync(ct);
                return Ok(new { offset, limit, total = await evidence.CountAsync(ct), items = rows.Select(x => new
                {
                    x.BibNumber, x.decision.ObservationId, x.decision.Revision, x.decision.ActorUserId, x.decision.Reason,
                    classification = x.decision.Outcome.ToString(), decidedAtUtc = Utc(x.decision.DecidedAtUtc)
                }) });
            }
            if (kind != "classification") return BadRequest("Choose classification or evidence.");
            var records = OfficialDecisions(eventId);
            var decisions = await (from decision in records
                join roster in db.Set<TimingRosterEntry>() on new { decision.EventId, decision.RegistrationId }
                    equals new { roster.EventId, roster.RegistrationId }
                orderby decision.DecidedAtUtc descending, decision.RegistrationId, decision.Revision descending
                select new { decision, roster.BibNumber,
                    PreviousPenaltySeconds = records.Where(x => x.RegistrationId == decision.RegistrationId &&
                        x.Revision == decision.Revision - 1).Select(x => (int?)x.PenaltySeconds).FirstOrDefault() ?? 0,
                    Previous = records.Where(x => x.RegistrationId == decision.RegistrationId &&
                    x.Revision == decision.Revision - 1).Select(x => (OfficialClassification?)x.Classification).FirstOrDefault() })
                .Skip(offset).Take(limit).ToListAsync(ct);
            return Ok(new { offset, limit, total = await records.CountAsync(ct), items = decisions.Select(x => new
            {
                x.BibNumber, x.decision.RegistrationId, x.decision.Revision, x.decision.ActorUserId, x.decision.Reason,
                x.PreviousPenaltySeconds, x.decision.PenaltySeconds,
                classification = x.decision.Classification.ToString(), previousClassification = (x.Previous ?? OfficialClassification.Pending).ToString(),
                decidedAtUtc = Utc(x.decision.DecidedAtUtc)
            }) });
        });

    [HttpGet("control/observations/{observationId:guid}/resolution")]
    public Task<IActionResult> ResolutionOptions(Guid eventId, Guid observationId, CancellationToken ct) =>
        ReadRaceControl(eventId, ct, async () =>
        {
            var observation = await db.Set<TimingObservation>().SingleOrDefaultAsync(x => x.EventId == eventId && x.Id == observationId, ct);
            if (observation is null) return NotFound();
            var decisions = await db.Set<TimingDecision>().Where(x => x.ObservationId == observationId)
                .OrderBy(x => x.Revision).ToListAsync(ct);
            var setup = await db.Set<RaceTimingSetup>().SingleOrDefaultAsync(x => x.RaceId == observation.RaceId, ct);
            var accepted = await db.Set<AcceptedTiming>().Where(x => x.RegistrationId == observation.RegistrationId)
                .ToDictionaryAsync(x => x.OccurrenceId, ct);
            var visits = await Visits(observation.RaceId, observation.CheckpointId).ToListAsync(ct);
            var choices = new List<object>();
            var bibConflict = await HasConflictingLiveBibOwner(eventId, observation.RegistrationId, observation.BibNumber, ct);
            foreach (var visit in visits)
            {
                var slot = accepted.GetValueOrDefault(visit.OccurrenceId);
                var effect = slot?.ObservationId == observationId ? "AlreadyAccepted" :
                    bibConflict ? "BibIdentityConflict" : (await ValidateSlot(observation, visit.OccurrenceId, ct)).ToString();
                choices.Add(new { visit.OccurrenceId, visit.Sequence, visit.Name, effect, currentObservationId = slot?.ObservationId });
            }
            return Ok(new
            {
                observation.Id, observation.BibNumber, observedAtUtc = Utc(observation.ObservedAtUtc),
                receivedAtUtc = Utc(observation.ReceivedAtUtc), acceptedOccurrenceId = accepted.Values
                    .FirstOrDefault(x => x.ObservationId == observationId)?.OccurrenceId,
                diagnostic = CaptureDiagnostic(observation, decisions.FirstOrDefault(), setup),
                choices, decisions = decisions.Select(x => new
                {
                    x.Revision, x.OccurrenceId, outcome = x.Outcome.ToString(), x.Reason, x.ActorUserId, decidedAtUtc = Utc(x.DecidedAtUtc)
                })
            });
        });
}
