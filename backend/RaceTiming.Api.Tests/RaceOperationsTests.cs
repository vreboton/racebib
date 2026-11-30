using RaceTiming.Application;
using RaceTiming.Domain.Entities;
using RaceTiming.Domain.Enums;
using Xunit;

namespace RaceTiming.Api.Tests;

public sealed class RaceOperationsTests
{
    [Fact]
    public void RepeatedVisitsKeepExpectedRunnersSeparateFromMissingAndWithdrawn()
    {
        var now = DateTimeOffset.UtcNow;
        var race = Guid.NewGuid();
        var station = Guid.NewGuid();
        var setup = new RaceTimingSetup { RaceId = race, TimeZoneId = "UTC" };
        var visits = Enumerable.Range(1, 4).Select(i => new TimingVisit
        {
            RaceId = race, OccurrenceId = Guid.NewGuid(), CheckpointId = station, Name = $"Visit {i}", Sequence = i,
            IsStart = i == 1, IsFinish = i == 4, IsMandatory = true
        }).ToArray();
        OperationsProgress Progress(OfficialClassification classification, RegistrationStatus status, params int[] crossings)
        {
            var entry = new TimingRosterEntry { RegistrationId = Guid.NewGuid(), RaceId = race, BibNumber = "0042" };
            var gun = new OfficialGunDeclaration { RaceId = race, GunAtUtc = now.UtcDateTime.AddHours(-1), ActorUserId = "director", Reason = "Start" };
            var evidence = crossings.Select(i => new CrossingEvidence(visits[i - 1].OccurrenceId, Guid.NewGuid(), 1,
                now.UtcDateTime.AddMinutes(i - 5), true)).ToArray();
            return new OperationsProgress(TimingCalculator.Calculate(setup, entry, null, [gun], visits, evidence), status, classification);
        }
        var pending = Progress(OfficialClassification.Pending, RegistrationStatus.Confirmed, 1, 3);
        var dnf = Progress(OfficialClassification.Dnf, RegistrationStatus.Confirmed, 1, 2);
        var dq = Progress(OfficialClassification.Dq, RegistrationStatus.Confirmed, 1, 2);
        var dns = Progress(OfficialClassification.Dns, RegistrationStatus.Confirmed);
        var ordinary = Progress(OfficialClassification.Pending, RegistrationStatus.Confirmed, 1);
        var provisional = Progress(OfficialClassification.Pending, RegistrationStatus.Confirmed, 1, 4);
        var result = RaceOperations.Checkpoints(visits, [pending, dnf, dq, dns, ordinary, provisional], now, live: true);

        Assert.Equal(5, result[1].ExpectedFromPrevious);
        Assert.Equal(1, result[1].StillExpected);
        Assert.Equal(2, result[1].MissingSplits);
        Assert.Equal(2, result[1].AcceptedRunners);
        Assert.Equal(1, result[2].WithdrawnBefore);
        Assert.Equal(3, result[2].ExcludedBefore);
        Assert.Equal(1, result[3].StillExpected);
        Assert.Equal(visits[3].OccurrenceId, pending.Next(now)?.OccurrenceId);
        Assert.Null(dnf.Next(now));
        Assert.Null(provisional.Next(now));
        Assert.False(provisional.Active);
        Assert.False(dns.Started);
    }
}
