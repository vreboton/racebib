using RaceTiming.Application;
using RaceTiming.Domain.Enums;
using RaceTiming.Domain.Entities;
using Xunit;

namespace RaceTiming.Api.Tests;

public class TvRankingTests
{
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
