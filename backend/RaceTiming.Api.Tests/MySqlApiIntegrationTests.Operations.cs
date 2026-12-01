using System.Diagnostics;
using System.Data;
using Microsoft.EntityFrameworkCore.Diagnostics;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using RaceTiming.Domain.Entities;
using RaceTiming.Domain.Enums;
using RaceTiming.Infrastructure.Persistence;
using Xunit;

namespace RaceTiming.Api.Tests;

public sealed partial class MySqlApiIntegrationTests
{
    [MySqlIntegrationFact]
    [Trait("Category", "MySqlIntegration")]
    public async Task OperationsReconcilesAndMeasuresOneHundredFiveHundredAndOneThousandRunners()
    {
        await using var data = new MySqlTestData(Services);
        var director = await data.CreateAccountAsync();
        var organizer = await data.CreateOrganizerAsync(director, OrganizerRole.RaceDirector);
        var eventId = await data.CreateEventAsync(organizer);
        using var manager = await CheckInClient(director);
        using var scope = Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<RaceTimingDbContext>();
        var path = $"/api/v1/events/{eventId}/timing/operations";
        var now = DateTimeOffset.FromUnixTimeSeconds(DateTimeOffset.UtcNow.ToUnixTimeSeconds()).UtcDateTime.AddMinutes(-5);
        var location = new PhysicalCheckpoint { EventId = eventId, Code = "SHARED", Name = "Shared gate" };
        var assignment = new CheckpointAssignment { EventId = eventId, CheckpointId = location.Id,
            UserId = director.Id, Generation = Guid.NewGuid(), Active = true };
        var races = new List<Guid>();
        var visits = new Dictionary<Guid, TimingVisit[]>();
        var waves = new Dictionary<Guid, Guid>();
        var eventRow = await db.Events.SingleAsync(x => x.Id == eventId);
        eventRow.Status = EventStatus.Live;
        db.AddRange(location, assignment);

        foreach (var distance in new[] { 20, 40 })
        {
            var course = new Course { EventId = eventId, Name = $"Course {distance}", DistanceKm = distance };
            var race = new Race { EventId = eventId, CourseId = course.Id, Name = $"Race {distance}", DistanceKm = distance, StartAtUtc = now };
            var wave = new StartWave { RaceId = race.Id, Name = "Wave A", Sequence = 1, StartAtUtc = now };
            races.Add(race.Id);
            waves.Add(race.Id, wave.Id);
            db.AddRange(course, race, wave,
                new RaceTimingSetup { EventId = eventId, RaceId = race.Id, CourseId = course.Id, TimeZoneId = "UTC",
                    ScheduledGunUtc = now, WindowStartUtc = now.AddHours(-1), WindowEndUtc = now.AddHours(24), ArmedAtUtc = now },
                new TimingWave { RaceId = race.Id, WaveId = wave.Id, ScheduledGunUtc = now },
                new OfficialGunDeclaration { RaceId = race.Id, WaveId = wave.Id, GunAtUtc = now,
                    DeclaredAtUtc = now, ActorUserId = director.Id, Reason = "Synthetic wave start" });
            visits[race.Id] = Enumerable.Range(1, 3).Select(sequence =>
            {
                var point = new CourseCheckpoint { CourseId = course.Id, Sequence = sequence,
                    Code = $"P{sequence}", Name = $"Visit {sequence}", DistanceFromStartKm = (sequence - 1) * distance / 2,
                    IsStart = sequence == 1, IsFinish = sequence == 3, IsMandatory = true };
                db.Add(point);
                return new TimingVisit { EventId = eventId, RaceId = race.Id, OccurrenceId = point.Id,
                    CheckpointId = location.Id, Sequence = sequence, Name = point.Name, DistanceKm = point.DistanceFromStartKm,
                    IsStart = point.IsStart, IsFinish = point.IsFinish, IsMandatory = true };
            }).ToArray();
            db.AddRange(visits[race.Id]);
        }

        try
        {
            await db.SaveChangesAsync();
            var seeded = 0;
            foreach (var count in new[] { 100, 500, 1000 })
            {
                for (var number = seeded; number < count; number++)
                {
                    var raceId = races[number % races.Count];
                    var bib = (1000 + number).ToString();
                    var runner = new Runner { OrganizerId = organizer, FirstName = "Synthetic", LastName = $"Runner {bib}" };
                    var registration = new Registration { EventId = eventId, OrganizerId = organizer, RaceId = raceId,
                        RunnerId = runner.Id, Runner = runner, BibNumber = bib, StartWaveId = waves[raceId],
                        RegistrationStatus = RegistrationStatus.Confirmed };
                    db.AddRange(registration, new TimingRosterEntry { EventId = eventId, RaceId = raceId,
                        RegistrationId = registration.Id, WaveId = registration.StartWaveId, BibNumber = bib });
                    foreach (var visit in visits[raceId].Take(number % 3 + 1))
                    {
                        var observation = new TimingObservation { Id = Guid.NewGuid(), EventId = eventId, RaceId = raceId,
                            RegistrationId = registration.Id, CheckpointId = location.Id, ProposedOccurrenceId = visit.OccurrenceId,
                            BibNumber = bib, ObservedAtUtc = now.AddSeconds(visit.Sequence), ReceivedAtUtc = now.AddMinutes(1),
                            ActorUserId = director.Id, DeviceId = Guid.NewGuid(), IdempotencyKey = Guid.NewGuid(),
                            AssignmentGeneration = assignment.Generation };
                        db.AddRange(observation, new TimingDecision { ObservationId = observation.Id, Revision = 1,
                            OccurrenceId = visit.OccurrenceId, Outcome = TimingOutcome.Accepted, DecidedAtUtc = now.AddMinutes(1),
                            ActorUserId = director.Id, Reason = "Accepted" }, new AcceptedTiming { EventId = eventId, RaceId = raceId,
                            RegistrationId = registration.Id, OccurrenceId = visit.OccurrenceId, ObservationId = observation.Id, DecisionRevision = 1 });
                    }
                }
                await db.SaveChangesAsync();
                db.ChangeTracker.Clear();
                seeded = count;

                using var commands = new OperationsCommandCapture();
                _ = await manager.GetFromJsonAsync<JsonElement>(path);
                _ = await manager.GetFromJsonAsync<JsonElement>(path + "/runners");
                var summaryTimes = new List<double>();
                var pageTimes = new List<double>();
                var bibTimes = new List<double>();
                var nameTimes = new List<double>();
                var historyTimes = new List<double>();
                for (var sample = 0; sample < 5; sample++)
                {
                    var elapsed = Stopwatch.StartNew();
                    var summary = await manager.GetFromJsonAsync<JsonElement>(path);
                    summaryTimes.Add(elapsed.Elapsed.TotalMilliseconds);
                    var counts = summary.GetProperty("counts");
                    Assert.Equal(count, counts.GetProperty("registered").GetInt32());
                    Assert.Equal(count, counts.GetProperty("eligibleStarters").GetInt32());
                    Assert.Equal(count, counts.GetProperty("started").GetInt32());
                    var recordedFinishes = Enumerable.Range(0, count).Count(n => n % 3 == 2);
                    Assert.Equal(recordedFinishes, counts.GetProperty("recordedFinishes").GetInt32());
                    Assert.Equal(0, counts.GetProperty("finishers").GetInt32());
                    Assert.Equal(count - recordedFinishes, counts.GetProperty("active").GetInt32());
                    foreach (var row in summary.GetProperty("races").EnumerateArray())
                    {
                        Assert.Equal(count / 2, row.GetProperty("counts").GetProperty("registered").GetInt32());
                        var points = row.GetProperty("checkpoints");
                        Assert.Equal(3, points.GetArrayLength());
                        Assert.All(points.EnumerateArray(), point => Assert.Equal(location.Id, point.GetProperty("timing").GetProperty("checkpointId").GetGuid()));
                    }
                    elapsed.Restart();
                    var page = await manager.GetFromJsonAsync<JsonElement>(path + "/runners");
                    pageTimes.Add(elapsed.Elapsed.TotalMilliseconds);
                    Assert.Equal(count, page.GetProperty("total").GetInt32());
                    Assert.Equal(25, page.GetProperty("items").GetArrayLength());
                    elapsed.Restart();
                    var bib = await manager.GetFromJsonAsync<JsonElement>(path + "/runners?bib=1000");
                    bibTimes.Add(elapsed.Elapsed.TotalMilliseconds);
                    Assert.Equal(1, bib.GetProperty("total").GetInt32());
                    var id = bib.GetProperty("items")[0].GetProperty("registrationId").GetGuid();
                    elapsed.Restart();
                    var name = await manager.GetFromJsonAsync<JsonElement>(path + "/runners?search=Runner%201000");
                    nameTimes.Add(elapsed.Elapsed.TotalMilliseconds);
                    Assert.Equal(1, name.GetProperty("total").GetInt32());
                    elapsed.Restart();
                    var history = await manager.GetFromJsonAsync<JsonElement>(path + $"/runners/{id}");
                    historyTimes.Add(elapsed.Elapsed.TotalMilliseconds);
                    Assert.Equal(id, history.GetProperty("registrationId").GetGuid());
                    Assert.Equal(3, history.GetProperty("visits").GetArrayLength());
                }
                Console.WriteLine($"TRACKING {count}: list {Measure(pageTimes)}; bib {Measure(bibTimes)}; name {Measure(nameTimes)}; detail {Measure(historyTimes)} ms (median/max)");
                commands.Stop();
                var plans = await OperationsPlans(db, commands.Commands.Values);
                Assert.Contains("AcceptedTimings", plans);
                Assert.Contains("TimingObservations", plans);
                Console.WriteLine($"OPERATIONS {count}: summary median/max {summaryTimes.Order().ElementAt(2):F1}/{summaryTimes.Max():F1} ms; " +
                    $"page median/max {pageTimes.Order().ElementAt(2):F1}/{pageTimes.Max():F1} ms; query plans: {plans}");
            }
        }
        finally
        {
            await db.Set<AcceptedTiming>().Where(x => x.EventId == eventId).ExecuteDeleteAsync();
            await db.Set<TimingDecision>().Where(x => db.Set<TimingObservation>().Any(o => o.EventId == eventId && o.Id == x.ObservationId)).ExecuteDeleteAsync();
            await db.Set<TimingObservation>().Where(x => x.EventId == eventId).ExecuteDeleteAsync();
            await db.Set<OfficialGunDeclaration>().Where(x => races.Contains(x.RaceId)).ExecuteDeleteAsync();
            await db.Set<TimingRosterEntry>().Where(x => x.EventId == eventId).ExecuteDeleteAsync();
            await db.Set<TimingWave>().Where(x => races.Contains(x.RaceId)).ExecuteDeleteAsync();
            await db.Set<TimingVisit>().Where(x => x.EventId == eventId).ExecuteDeleteAsync();
            await db.Set<RaceTimingSetup>().Where(x => x.EventId == eventId).ExecuteDeleteAsync();
            await db.Set<CheckpointAssignment>().Where(x => x.EventId == eventId).ExecuteDeleteAsync();
            await db.Set<PhysicalCheckpoint>().Where(x => x.EventId == eventId).ExecuteDeleteAsync();
        }
    }

    private static string Measure(List<double> timings) => $"{timings.Order().ElementAt(2):F1}/{timings.Max():F1}";

    private static async Task<string> OperationsPlans(RaceTimingDbContext db, IEnumerable<OperationsCommand> commands)
    {
        var plans = new List<string>();
        await db.Database.OpenConnectionAsync();
        try
        {
            foreach (var captured in commands)
            {
                await using var command = db.Database.GetDbConnection().CreateCommand();
                command.CommandText = "EXPLAIN ANALYZE " + captured.Sql;
                foreach (var (name, type, value) in captured.Parameters)
                {
                    var parameter = command.CreateParameter();
                    parameter.ParameterName = name;
                    parameter.DbType = type;
                    parameter.Value = value;
                    command.Parameters.Add(parameter);
                }
                plans.Add(captured.Sql.Split('\n', 2)[0] + "\n" + (string)(await command.ExecuteScalarAsync())!);
            }
            return string.Join("\n", plans);
        }
        finally { await db.Database.CloseConnectionAsync(); }
    }

    private sealed record OperationsCommand(string Sql, (string Name, DbType Type, object? Value)[] Parameters);

    private sealed class OperationsCommandCapture : IObserver<DiagnosticListener>,
        IObserver<KeyValuePair<string, object?>>, IDisposable
    {
        private readonly IDisposable allListeners;
        private IDisposable? subscription;
        public Dictionary<string, OperationsCommand> Commands { get; } = new();

        public OperationsCommandCapture() => allListeners = DiagnosticListener.AllListeners.Subscribe(this);

        public void OnNext(DiagnosticListener listener)
        {
            if (listener.Name == "Microsoft.EntityFrameworkCore")
                subscription = listener.Subscribe(this, name => name == RelationalEventId.CommandExecuting.Name);
        }

        public void OnNext(KeyValuePair<string, object?> notification)
        {
            if (notification.Value is not CommandEventData data) return;
            var sql = data.Command.CommandText;
            if (!sql.Contains("`AcceptedTimings`") && !sql.Contains("`TimingRosterEntries`") &&
                !(sql.Contains("`TimingObservations`") && sql.Contains("GROUP BY"))) return;
            var parameters = data.Command.Parameters.Cast<System.Data.Common.DbParameter>()
                .Select(x => (x.ParameterName, x.DbType, x.Value)).ToArray();
            Commands.TryAdd(sql, new OperationsCommand(sql, parameters));
        }

        public void OnCompleted() { }
        public void OnError(Exception error) { }
        public void Stop() => subscription?.Dispose();
        public void Dispose() { Stop(); allListeners.Dispose(); }
    }
}
