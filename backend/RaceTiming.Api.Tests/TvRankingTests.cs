using RaceTiming.Application;
using RaceTiming.Domain.Enums;
using RaceTiming.Domain.Entities;
using Xunit;

namespace RaceTiming.Api.Tests;

public class TvRankingTests
{
    [Fact]
    public void RanksWithinDivisionByFinishThenSequenceTimeAndStableKey()
    {
        var first = new TvRanking.Row("a", "1", "A", "Female", "Open", 3, "Loop", 200, false, false);
        TvRanking.Row[] race = [first with { Key = "d", Sequence = 2, Elapsed = 100 },
            first with { Key = "c", Elapsed = 300 }, first with { Key = "b" }, first,
            first with { Key = "e", Finished = true, Sequence = 0, Elapsed = 500, Division = "Male" }];
        var board = TvRanking.Board(race, "Overall");
        Assert.Equal(["e", "a", "b", "c", "d"], board.Select(x => x.Key));
        Assert.Equal([1, 2, 2, 4, 5], board.Select(x => x.Rank));
        Assert.Equal([1, 1, 3, 4], TvRanking.Board(race, "Female").Select(x => x.Rank));
        Assert.Equal("e", Assert.Single(TvRanking.Board(race, "Male")).Key);
    }

    [Fact]
    public void UsesAcceptedLoopOccurrencesAndRecomputesAfterCorrections()
    {
        var a = Guid.NewGuid();
        var b = Guid.NewGuid();
        var start = DateTime.UtcNow;
        OfficialGunDeclaration Gun(Guid id, int hour) => new() { RaceId = id, GunAtUtc = start.AddHours(hour),
            ActorUserId = "manager", Reason = "test" };
        var guns = new[] { Gun(a, 0), Gun(b, 1) };
        var visits = Enumerable.Range(1, 3).Select(i => new TimingVisit { OccurrenceId = Guid.NewGuid(),
            CheckpointId = Point, Sequence = i, Name = $"Loop {i}", IsMandatory = true }).ToArray();
        CrossingEvidence At(int i, int hour) => new(visits[i].OccurrenceId, Guid.NewGuid(), 1, start.AddHours(hour), true);
        OperationsProgress Progress(Guid id, params CrossingEvidence[] slots) => new(
            TimingCalculator.Calculate(new RaceTimingSetup { RaceId = id, WindowStartUtc = start,
                WindowEndUtc = start.AddDays(2), TimeZoneId = "UTC" }, new TimingRosterEntry { RaceId = id,
                BibNumber = "1" }, null, guns, visits, slots), RegistrationStatus.Confirmed, OfficialClassification.Pending);
        var one = At(0, 2);
        var two = At(1, 25);
        Assert.Null(TvRanking.LatestActive(Progress(a)));
        Assert.Null(TvRanking.LatestActive(Progress(a, two)));
        Assert.Equal(1, TvRanking.LatestActive(Progress(a, one, At(2, 26)))!.Sequence);
        Assert.Equal(1, TvRanking.LatestActive(Progress(a, one, At(1, 1)))!.Sequence);
        Assert.Equal(1, TvRanking.LatestActive(Progress(a, one, two with { IsConsistent = false }))!.Sequence);
        var corrected = Progress(a, two, one);
        Assert.Equal(90_000_000_000L, TvRanking.LatestActive(corrected)!.GunElapsedMicroseconds);
        Assert.Equal(86_400_000_000L, TvRanking.LatestActive(Progress(b, one, two))!.GunElapsedMicroseconds);
        foreach (var status in new[] { RegistrationStatus.Dnf, RegistrationStatus.Dns, RegistrationStatus.Disqualified })
            Assert.Null(TvRanking.LatestActive(corrected with { RegistrationStatus = status }));
    }

    private static readonly Guid Point = Guid.NewGuid();
    private static OperationsProgress Valid()
    {
        var now = DateTimeOffset.UtcNow;
        var finish = new ProvisionalFinish(Point, now, 100, 80, 100, null, null, null);
        var timing = new RegistrationTiming(Guid.NewGuid(), "09", null, null, Guid.NewGuid(), now.AddMinutes(-2),
            now.AddMinutes(-1), "Gun", "Gun", [], finish, null, new(false, false, false, [], [], false, []));
        return new(timing, RegistrationStatus.Confirmed, OfficialClassification.Pending);
    }

    [Theory]
    [InlineData(OfficialClassification.Dq)]
    [InlineData(OfficialClassification.Dnf)]
    [InlineData(OfficialClassification.Dns)]
    public void ExcludesOfficialWithdrawals(OfficialClassification status) =>
        Assert.False(TvRanking.Eligible(Valid() with { Classification = status }));

    [Fact]
    public void UsesResultsBasisAndReadiness()
    {
        var progress = Valid();
        var t = progress.Timing;
        Assert.True(TvRanking.Eligible(progress));
        Assert.False(TvRanking.Eligible(progress with { Timing = t with { Readiness = t.Readiness with { MissingOfficialGun = true } } }));
        Assert.False(TvRanking.Eligible(progress with { Timing = t with { ResultsBasis = "Net",
            Readiness = t.Readiness with { MissingIndividualStart = true } } }));
        Assert.False(TvRanking.Eligible(progress with { Timing = t with { Readiness = t.Readiness with { MissingMandatoryOccurrences = [Point] } } }));
        foreach (var elapsed in new long?[] { null, -1 })
            Assert.False(TvRanking.Eligible(progress with { Timing = t with {
                ProvisionalFinish = t.ProvisionalFinish! with { ResultsElapsedMicroseconds = elapsed } } }));
    }

    [Theory]
    [InlineData("invalid_segment_chronology")]
    [InlineData("before_individual_start")]
    [InlineData("before_official_gun")]
    [InlineData("inconsistent_accepted_evidence")]
    public void RechecksCorrectedEvidence(string flag)
    {
        var progress = Valid();
        var v = new CalculatedVisit(Point, Guid.NewGuid(), 1, "Finish", 1, false, true, true,
            DateTimeOffset.UtcNow, Guid.NewGuid(), 1, 100, 80, 10, null, null, null, [flag]);
        Assert.False(TvRanking.Eligible(progress with { Timing = progress.Timing with { Visits = [v] } }));
        Assert.True(TvRanking.Eligible(progress with { Timing = progress.Timing with { Visits = [v with { Flags = [] }] } }));
    }
}
