namespace RaceTiming.Application;

/// <summary>Eligibility for provisional display only. Does not change accepted slots or classifications.</summary>
public static class TvRanking
{
    public record Row(string Key, string Bib, string Name, string Division, string Category,
        int Sequence, string Checkpoint, long Elapsed, bool Finished, bool Official, int Rank = 0);

    public static Row[] Board(IEnumerable<Row> race, string division)
    {
        var rows = race.Where(x => division == "Overall" || x.Division == division)
            .OrderByDescending(x => x.Finished).ThenByDescending(x => x.Sequence)
            .ThenBy(x => x.Elapsed).ThenBy(x => x.Key).Take(6).ToArray();
        for (int i = 0; i < rows.Length; i++)
        {
            var row = rows[i];
            var tied = i > 0 && rows[i - 1].Finished == row.Finished &&
                rows[i - 1].Sequence == row.Sequence && rows[i - 1].Elapsed == row.Elapsed;
            rows[i] = row with { Rank = tied ? rows[i - 1].Rank : i + 1 };
        }
        return rows;
    }

    public static CalculatedVisit? LatestActive(OperationsProgress progress)
    {
        if (!progress.Active) return null;
        CalculatedVisit? last = null;
        // TimingCalculator supplies one accepted slot per occurrence in course order.
        foreach (var visit in progress.Timing.Visits)
        {
            if (visit.IsFinish) break;
            if (visit.CrossingAtUtc.HasValue && visit.GunElapsedMicroseconds is >= 0 &&
                !Invalid(visit) && (last == null || visit.CrossingAtUtc >= last.CrossingAtUtc))
                last = visit;
            else if (visit.IsMandatory) break;
        }
        return last;
    }

    private static bool Invalid(CalculatedVisit visit) => visit.Flags.Any(f => f is
        "before_official_gun" or "before_individual_start" or "invalid_segment_chronology"
        or "inconsistent_accepted_evidence" or "outside_frozen_window");

    public static bool Eligible(OperationsProgress progress)
    {
        var timing = progress.Timing;
        return !progress.Excluded && timing.ProvisionalFinish is
            { ResultsElapsedMicroseconds: >= 0, ResultsElapsedUnavailableReason: null } &&
            !timing.Readiness.MissingFinish && timing.Readiness.MissingMandatoryOccurrences.Count == 0 &&
            (timing.ResultsBasis == "Gun" ? !timing.Readiness.MissingOfficialGun : !timing.Readiness.MissingIndividualStart) &&
            !timing.Visits.Any(Invalid);
    }
}
