using RaceTiming.Domain.Entities;
using RaceTiming.Domain.Enums;

namespace RaceTiming.Application;

public sealed record OperationsProgress(RegistrationTiming Timing, RegistrationStatus RegistrationStatus,
    OfficialClassification Classification)
{
    public bool Started => Timing.Visits.Any(x => x.CrossingAtUtc.HasValue);
    public bool Withdrawn => Classification == OfficialClassification.Dnf ||
        (Classification == OfficialClassification.Pending && RegistrationStatus is RegistrationStatus.Cancelled or RegistrationStatus.Dnf);
    public bool Excluded => Classification is OfficialClassification.Dns or OfficialClassification.Dnf or OfficialClassification.Dq ||
        (Classification == OfficialClassification.Pending &&
         RegistrationStatus is RegistrationStatus.Cancelled or RegistrationStatus.Dns or RegistrationStatus.Dnf or RegistrationStatus.Disqualified);
    public bool Active => Started && !Excluded && Classification == OfficialClassification.Pending && Timing.ProvisionalFinish is null;

    public CalculatedVisit? Last => Timing.Visits.LastOrDefault(x => x.CrossingAtUtc.HasValue);

    public CalculatedVisit? Next(DateTimeOffset now) =>
        Excluded || Classification == OfficialClassification.Finished || Timing.ProvisionalFinish is not null ||
        (!Started && !(Timing.OfficialGunAtUtc <= now)) ? null :
        Timing.Visits.SkipWhile(x => x.Sequence <= (Last?.Sequence ?? 0)).FirstOrDefault();

    public bool IsMissing(CalculatedVisit visit) => visit.IsMandatory && visit.CrossingAtUtc is null &&
        (Last?.Sequence > visit.Sequence || Classification == OfficialClassification.Finished);
}

public sealed record OperationsCheckpoint(Guid OccurrenceId, Guid CheckpointId, int Sequence, string Name,
    decimal DistanceKm, int? CutoffDurationSeconds,
    int EligibleRunners, int AcceptedRunners, int ExpectedFromPrevious, int StillExpected,
    int WithdrawnBefore, int ExcludedBefore, int MissingSplits, DateTimeOffset? LatestCrossingAtUtc);

public static class RaceOperations
{
    public static OperationsCheckpoint[] Checkpoints(IReadOnlyList<TimingVisit> visits,
        IReadOnlyList<OperationsProgress> runners, DateTimeOffset now, bool live)
    {
        var ordered = visits.OrderBy(x => x.Sequence).ToArray();
        var counts = ordered.Select(_ => new CheckpointCounts()).ToArray();
        foreach (var runner in runners)
        {
            var visitsForRunner = runner.Timing.Visits;
            var last = runner.Last?.Sequence ?? 0;
            for (var i = 0; i < ordered.Length; i++)
            {
                var crossing = visitsForRunner[i];
                var count = counts[i];
                var reached = crossing.CrossingAtUtc;
                var fromPrevious = i == 0 ? runner.Timing.OfficialGunAtUtc <= now :
                    visitsForRunner[i - 1].CrossingAtUtc.HasValue;
                if (fromPrevious) count.Expected++;
                if (reached is DateTimeOffset at)
                {
                    count.Accepted++;
                    if (count.Latest is null || at > count.Latest) count.Latest = at;
                }
                else if (last < crossing.Sequence)
                {
                    if (runner.Withdrawn) count.Withdrawn++;
                    if (runner.Excluded) count.Excluded++;
                    else if (live && fromPrevious && runner.Classification != OfficialClassification.Finished) count.Incoming++;
                }
                if (crossing.IsMandatory && reached is null &&
                    (last > crossing.Sequence || runner.Classification == OfficialClassification.Finished)) count.Missing++;
            }
        }

        return ordered.Select((visit, i) =>
        {
            var count = counts[i];
            return new OperationsCheckpoint(visit.OccurrenceId, visit.CheckpointId, visit.Sequence, visit.Name,
                visit.DistanceKm, visit.CutoffDurationSeconds,
                runners.Count, count.Accepted, count.Expected, count.Incoming, count.Withdrawn,
                count.Excluded, count.Missing, count.Latest);
        }).ToArray();
    }

    private sealed class CheckpointCounts
    {
        public int Accepted;
        public int Expected;
        public int Incoming;
        public int Withdrawn;
        public int Excluded;
        public int Missing;
        public DateTimeOffset? Latest;
    }
}

public sealed record OperationsCounts(int Registered = 0, int Confirmed = 0, int EligibleStarters = 0,
    int Started = 0, int Active = 0, int Finishers = 0, int Dns = 0, int Dnf = 0, int Dq = 0, int RecordedFinishes = 0,
    int PendingRegistrations = 0, int WaitlistedRegistrations = 0, int CancelledRegistrations = 0,
    int HistoricalDns = 0, int HistoricalDnf = 0, int HistoricalDq = 0)
{
    public static OperationsCounts operator +(OperationsCounts a, OperationsCounts b) => new(
        a.Registered + b.Registered, a.Confirmed + b.Confirmed, a.EligibleStarters + b.EligibleStarters,
        a.Started + b.Started, a.Active + b.Active, a.Finishers + b.Finishers, a.Dns + b.Dns, a.Dnf + b.Dnf,
        a.Dq + b.Dq, a.RecordedFinishes + b.RecordedFinishes, a.PendingRegistrations + b.PendingRegistrations,
        a.WaitlistedRegistrations + b.WaitlistedRegistrations, a.CancelledRegistrations + b.CancelledRegistrations,
        a.HistoricalDns + b.HistoricalDns, a.HistoricalDnf + b.HistoricalDnf, a.HistoricalDq + b.HistoricalDq);
}

public sealed record OperationsExceptions(int Unresolved = 0, int Rejected = 0, int SuspiciousClock = 0,
    int Ambiguous = 0, int MissingExpectedSplits = 0)
{
    public static OperationsExceptions operator +(OperationsExceptions a, OperationsExceptions b) => new(
        a.Unresolved + b.Unresolved, a.Rejected + b.Rejected, a.SuspiciousClock + b.SuspiciousClock,
        a.Ambiguous + b.Ambiguous, a.MissingExpectedSplits + b.MissingExpectedSplits);
}
