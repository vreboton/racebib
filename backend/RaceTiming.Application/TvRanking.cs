namespace RaceTiming.Application;

/// <summary>Eligibility for provisional display only. Does not change accepted slots or classifications.</summary>
public static class TvRanking
{
    public static bool Eligible(OperationsProgress progress)
    {
        var timing = progress.Timing;
        return !progress.Excluded && timing.ProvisionalFinish is
            { ResultsElapsedMicroseconds: >= 0, ResultsElapsedUnavailableReason: null } &&
            !timing.Readiness.MissingFinish && timing.Readiness.MissingMandatoryOccurrences.Count == 0 &&
            (timing.ResultsBasis == "Gun" ? !timing.Readiness.MissingOfficialGun : !timing.Readiness.MissingIndividualStart) &&
            !timing.Visits.Any(v => v.Flags.Any(f => f is "before_official_gun" or "before_individual_start"
                or "invalid_segment_chronology" or "inconsistent_accepted_evidence" or "outside_frozen_window"));
    }
}
