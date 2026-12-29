using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using RaceTiming.Api.Controllers;
using RaceTiming.Application;
using RaceTiming.Domain.Entities;
using RaceTiming.Domain.Enums;
using RaceTiming.Infrastructure.Persistence;
using Xunit;

namespace RaceTiming.Api.Tests;

public sealed partial class MySqlApiIntegrationTests
{
    [MySqlIntegrationFact]
    [Trait("Category", "MySqlIntegration")]
    public async Task TimingPreservesRepeatedVisitsAndRebuildsAcceptedSlotsUnderConcurrentSubmissions()
    {
        await using var data = new MySqlTestData(Services);
        var director = await data.CreateAccountAsync();
        var operatorAccount = await data.CreateAccountAsync();
        var secondOperator = await data.CreateAccountAsync(systemAdministrator: true);
        var organizer = await data.CreateOrganizerAsync(director, OrganizerRole.RaceDirector);
        var eventId = await data.CreateEventAsync(organizer);
        var otherEventId = await data.CreateEventAsync(organizer);
        using var manager = await CheckInClient(director);
        using var station = await CheckInClient(operatorAccount);
        using var second = await CheckInClient(secondOperator);
        var path = $"/api/v1/events/{eventId}/timing";

        using var scope = Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<RaceTimingDbContext>();
        var item = await db.Events.SingleAsync(x => x.Id == eventId);
        var now = DateTimeOffset.FromUnixTimeSeconds(DateTimeOffset.UtcNow.ToUnixTimeSeconds());
        item.StartDate = now.UtcDateTime.AddHours(-1);
        item.EndDate = now.UtcDateTime.AddHours(49);
        var course = new Course { EventId = eventId, Name = "Out and back", DistanceKm = 10 };
        var points = Enumerable.Range(1, 4).Select(i => new CourseCheckpoint
        {
            CourseId = course.Id, Code = $"P{i}", Name = $"Visit {i}", Sequence = i, DistanceFromStartKm = (i - 1) * 10m / 3m,
            IsStart = i == 1, IsFinish = i == 4, HasCutoff = i == 2, CutoffDurationSeconds = i == 2 ? 3600 : null
        }).ToArray();
        var race = new Race { EventId = eventId, CourseId = course.Id, Name = "Timing", DistanceKm = 10, StartAtUtc = now.UtcDateTime.AddMinutes(-30) };
        var runner = new Runner { OrganizerId = organizer, FirstName = "Synthetic", LastName = "Runner" };
        var registration = new Registration
        {
            EventId = eventId, RaceId = race.Id, RunnerId = runner.Id, OrganizerId = organizer,
            BibNumber = "0042", RegistrationStatus = RegistrationStatus.Confirmed
        };
        var wave = new StartWave { RaceId = race.Id, Name = "Wave 1", Sequence = 1, StartAtUtc = now.UtcDateTime.AddMinutes(-25) };
        registration.StartWaveId = wave.Id;
        db.AddRange(course, race, wave, runner, registration);
        db.AddRange(points);
        await db.SaveChangesAsync();

        try
        {
            var gate = await CreatedId(await manager.PostAsJsonAsync(path + "/checkpoints", new { name = "Gate", code = "G" }));
            var aid = await CreatedId(await manager.PostAsJsonAsync(path + "/checkpoints", new { name = "Aid", code = "A" }));
            foreach (var point in points)
            {
                var target = point.IsStart || point.IsFinish ? gate : aid;
                using var mapped = await manager.PutAsJsonAsync(path + $"/courses/{course.Id}/occurrences/{point.Id}/checkpoint", new { checkpointId = target });
                Assert.Equal(HttpStatusCode.NoContent, mapped.StatusCode);
            }

            var registrationsPath = $"/api/v1/events/{eventId}/registrations";
            var bibPath = registrationsPath + $"/{registration.Id}/bib";
            using var beforeArm = await manager.PutAsJsonAsync(bibPath, new { bibNumber = "0043", version = 1 });
            Assert.Equal(HttpStatusCode.NoContent, beforeArm.StatusCode);
            using var restoreBib = await manager.PutAsJsonAsync(bibPath, new { bibNumber = "0042", version = 2 });
            Assert.Equal(HttpStatusCode.NoContent, restoreBib.StatusCode);
            item.Status = EventStatus.Live;
            await db.SaveChangesAsync();
            var gatePath = path + $"/checkpoints/{gate}";
            var gateGeneration = await Grant(manager, gatePath, operatorAccount.Id);
            var gateLookup = gatePath + "/registrations?bib=0042";
            Assert.Equal(HttpStatusCode.Forbidden, (await second.GetAsync(gateLookup)).StatusCode);
            using var unarmed = await station.GetAsync(gateLookup);
            Assert.Equal(HttpStatusCode.NotFound, unarmed.StatusCode);
            Assert.Equal("checkpoint_not_armed", (await unarmed.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("code").GetString());
            using var arm = await manager.PostAsJsonAsync(path + $"/races/{race.Id}/arm", new { });
            Assert.Equal(HttpStatusCode.Created, arm.StatusCode);
            var shared = await station.GetFromJsonAsync<JsonElement>(gateLookup);
            Assert.Equal(2, shared.GetProperty("occurrences").GetArrayLength());
            using var unknown = await station.GetAsync(gatePath + "/registrations?bib=9999");
            Assert.Equal(HttpStatusCode.NotFound, unknown.StatusCode);
            Assert.DoesNotContain("checkpoint_not_armed", await unknown.Content.ReadAsStringAsync());
            var setup = await manager.GetFromJsonAsync<JsonElement>(path + "/setup");
            Assert.Equal(2, setup.GetProperty("locations").GetArrayLength());
            Assert.Equal(4, setup.GetProperty("mappings").GetArrayLength());
            Assert.Equal("Active", Assert.Single(setup.GetProperty("setups").EnumerateArray()).GetProperty("windowStatus").GetString());
            var operatorDetails = await manager.GetFromJsonAsync<JsonElement>(path + "/setup/operator?email=" + Uri.EscapeDataString(operatorAccount.Email));
            Assert.Equal(operatorAccount.Id, operatorDetails.GetProperty("id").GetString());
            using var deniedSetup = await station.GetAsync(path + "/setup");
            Assert.Equal(HttpStatusCode.Forbidden, deniedSetup.StatusCode);
            var clockProbe = await station.GetFromJsonAsync<JsonElement>("/api/v1/me/timing-clock");
            Assert.InRange(clockProbe.GetProperty("serverUtc").GetDateTimeOffset(), now.AddSeconds(-10), DateTimeOffset.UtcNow.AddSeconds(1));
            using var frozenChange = await manager.PutAsJsonAsync(bibPath, new { bibNumber = "0043", version = 3 });
            Assert.Equal(HttpStatusCode.Conflict, frozenChange.StatusCode);
            using var frozenWave = await manager.PutAsJsonAsync(registrationsPath + $"/{registration.Id}",
                new { raceId = race.Id, runnerId = runner.Id, bibNumber = "0042", version = 3 });
            Assert.Equal(HttpStatusCode.Conflict, frozenWave.StatusCode);
            using var remap = await manager.PutAsJsonAsync(path + $"/courses/{course.Id}/occurrences/{points[1].Id}/checkpoint", new { checkpointId = gate });
            Assert.Equal(HttpStatusCode.Conflict, remap.StatusCode);
            using var gun = await manager.PostAsJsonAsync(path + $"/races/{race.Id}/gun-starts",
                new { gunAtUtc = now.AddMinutes(-20), reason = "Actual race start" });
            Assert.Equal(HttpStatusCode.Created, gun.StatusCode);

            using var waveGun = await manager.PostAsJsonAsync(path + $"/races/{race.Id}/gun-starts",
                new { waveId = wave.Id, gunAtUtc = now.AddMinutes(-19), reason = "Actual wave start" });
            Assert.Equal(HttpStatusCode.Created, waveGun.StatusCode);

            var lateRunner = new Runner { OrganizerId = organizer, FirstName = "Late", LastName = "Entrant" };
            var lateRegistration = new Registration
            {
                EventId = eventId, RaceId = race.Id, RunnerId = lateRunner.Id, OrganizerId = organizer,
                BibNumber = "0100", RegistrationStatus = RegistrationStatus.Confirmed, StartWaveId = wave.Id
            };
            db.AddRange(lateRunner, lateRegistration);
            await db.SaveChangesAsync();
            var amendmentPath = path + $"/races/{race.Id}/roster/{lateRegistration.Id}";
            var eligible = await manager.GetFromJsonAsync<JsonElement>(path + $"/setup/races/{race.Id}/late-registrations?bib=0100");
            Assert.Equal(lateRegistration.Id, eligible.GetProperty("id").GetGuid());
            using var amendment = await manager.PostAsJsonAsync(amendmentPath, new { reason = "Late entry approved" });
            Assert.Equal(HttpStatusCode.NoContent, amendment.StatusCode);
            using var repeatedAmendment = await manager.PostAsJsonAsync(amendmentPath, new { reason = "Repeat approval" });
            Assert.Equal(HttpStatusCode.Conflict, repeatedAmendment.StatusCode);
            Assert.Contains("Late entry approved", (await db.AuditRecords.SingleAsync(x =>
                x.Action == "Timing.RosterAmended" && x.TargetEntityId == lateRegistration.Id.ToString())).MetadataJson);

            var stationPath = path + $"/checkpoints/{aid}";
            using (var constraints = Services.CreateScope())
            {
                var constrainedDb = constraints.ServiceProvider.GetRequiredService<RaceTimingDbContext>();
                constrainedDb.Add(new CheckpointAssignment
                {
                    EventId = otherEventId, CheckpointId = aid, UserId = operatorAccount.Id,
                    Generation = Guid.NewGuid(), Active = true
                });
                await Assert.ThrowsAsync<DbUpdateException>(() => constrainedDb.SaveChangesAsync());
            }
            var generation = await Grant(manager, stationPath, operatorAccount.Id);
            var assigned = await station.GetFromJsonAsync<JsonElement>("/api/v1/me/timing-assignments");
            var limits = assigned.EnumerateArray().Single(x => x.GetProperty("checkpointId").GetGuid() == aid)
                .GetProperty("cutoffs");
            Assert.Equal(2, limits.GetArrayLength());
            Assert.Equal(3600, limits[0].GetProperty("cutoffDurationSeconds").GetInt32());
            Assert.Equal(JsonValueKind.Null, limits[1].GetProperty("cutoffDurationSeconds").ValueKind);
            var starts = limits[0].GetProperty("starts");
            Assert.Equal(wave.Name, starts[1].GetProperty("waveName").GetString());
            Assert.Equal(TimeSpan.FromMinutes(1), starts[1].GetProperty("gunUtc").GetDateTimeOffset() -
                starts[0].GetProperty("gunUtc").GetDateTimeOffset());
            var device = Guid.NewGuid();
            using var forbidden = await second.GetAsync(stationPath + "/registrations?bib=0042");
            Assert.Equal(HttpStatusCode.Forbidden, forbidden.StatusCode);
            var secondGeneration = await Grant(manager, stationPath, secondOperator.Id);
            using var otherEvent = await station.GetAsync($"/api/v1/events/{otherEventId}/timing/checkpoints/{aid}/registrations?bib=0042");
            Assert.Equal(HttpStatusCode.Forbidden, otherEvent.StatusCode);
            using var lookup = await station.GetAsync(stationPath + "/registrations?bib=0042");
            Assert.Equal(HttpStatusCode.OK, lookup.StatusCode);
            var match = await lookup.Content.ReadFromJsonAsync<JsonElement>();
            Assert.Equal(2, match.GetProperty("occurrences").GetArrayLength());
            using var lateLookup = await station.GetAsync(stationPath + "/registrations?bib=0100");
            Assert.Equal(HttpStatusCode.OK, lateLookup.StatusCode);

            var permitPath = stationPath + "/offline-permit";
            var policyPath = stationPath + $"/assignments/{operatorAccount.Id}/offline-policy";
            async Task<long> VerifyPermit()
            {
                using var response = await station.PostAsJsonAsync(permitPath, new { });
                Assert.Equal(HttpStatusCode.OK, response.StatusCode);
                var signedPermit = await response.Content.ReadFromJsonAsync<JsonElement>();
                var payload = Microsoft.AspNetCore.WebUtilities.WebEncoders.Base64UrlDecode(signedPermit.GetProperty("payload").GetString()!);
                var signature = Microsoft.AspNetCore.WebUtilities.WebEncoders.Base64UrlDecode(signedPermit.GetProperty("signature").GetString()!);
                Assert.True(MySqlApiFactory.OfflinePermitKey.VerifyData(payload, signature, System.Security.Cryptography.HashAlgorithmName.SHA256,
                    System.Security.Cryptography.DSASignatureFormat.IeeeP1363FixedFieldConcatenation));
                using var decoded = JsonDocument.Parse(payload);
                var permit = decoded.RootElement;
                Assert.Equal(operatorAccount.Id, permit.GetProperty("operatorId").GetString());
                Assert.Equal(eventId, permit.GetProperty("eventId").GetGuid());
                Assert.Equal(aid, permit.GetProperty("checkpointId").GetGuid());
                Assert.Equal(generation, permit.GetProperty("generation").GetGuid());
                Assert.True(permit.GetProperty("expiresAt").GetInt64() <= new DateTimeOffset(item.EndDate).ToUnixTimeSeconds());
                return permit.GetProperty("expiresAt").GetInt64() - permit.GetProperty("issuedAt").GetInt64();
            }

            var verifyPath = permitPath + "?verifyOnly=true";
            using var verifiedAccess = await station.PostAsJsonAsync(verifyPath, new { });
            Assert.Equal(HttpStatusCode.OK, verifiedAccess.StatusCode);
            var verifiedGeneration = await verifiedAccess.Content.ReadFromJsonAsync<JsonElement>();
            Assert.Equal(generation, verifiedGeneration.GetProperty("generation").GetGuid());
            Assert.False(verifiedGeneration.TryGetProperty("signature", out _));
            using var unassignedAccess = await station.PostAsJsonAsync(
                $"/api/v1/events/{otherEventId}/timing/checkpoints/{aid}/offline-permit?verifyOnly=true", new { });
            Assert.Equal(HttpStatusCode.Forbidden, unassignedAccess.StatusCode);

            Assert.Equal(12 * 3600, await VerifyPermit());
            using var unauthorizedPolicy = await station.PutAsJsonAsync(policyPath, new { hours = 48, reason = "Not a manager", generation });
            Assert.Equal(HttpStatusCode.Forbidden, unauthorizedPolicy.StatusCode);
            using var excessivePolicy = await manager.PutAsJsonAsync(policyPath, new { hours = 49, reason = "Out of bounds", generation });
            Assert.Equal(HttpStatusCode.BadRequest, excessivePolicy.StatusCode);
            using var crossEventPermit = await station.PostAsJsonAsync($"/api/v1/events/{otherEventId}/timing/checkpoints/{aid}/offline-permit", new { });
            Assert.Equal(HttpStatusCode.Forbidden, crossEventPermit.StatusCode);
            foreach (var hours in new[] { 24, 36, 48 })
            {
                using var approved = await manager.PutAsJsonAsync(policyPath, new { hours, reason = "Approved coverage", generation });
                Assert.Equal(HttpStatusCode.NoContent, approved.StatusCode);
                var duration = await VerifyPermit();
                Assert.Equal(hours * 3600, duration);
            }

            var permitBoundary = now.UtcDateTime.AddHours(2);
            await db.Set<RaceTimingSetup>().Where(x => x.RaceId == race.Id)
                .ExecuteUpdateAsync(x => x.SetProperty(setup => setup.WindowEndUtc, permitBoundary));
            Assert.InRange(await VerifyPermit(), 3600, 7200);
            await db.Set<RaceTimingSetup>().Where(x => x.RaceId == race.Id)
                .ExecuteUpdateAsync(x => x.SetProperty(setup => setup.WindowEndUtc, item.EndDate));
            var closedAt = now.UtcDateTime.AddMinutes(-1);
            await db.Events.Where(x => x.Id == eventId).ExecuteUpdateAsync(x => x.SetProperty(e => e.EndDate, closedAt));
            using var closedAccess = await station.PostAsJsonAsync(verifyPath, new { });
            Assert.Equal(HttpStatusCode.Conflict, closedAccess.StatusCode);
            Assert.Equal("offline_window_closed", Assert.Single(closedAccess.Headers.GetValues("RaceBib-Authorization-Denial")));
            await db.Events.Where(x => x.Id == eventId).ExecuteUpdateAsync(x => x.SetProperty(e => e.EndDate, item.EndDate));
            var permitAudits = await db.AuditRecords.Where(x => x.OrganizerId == organizer &&
                (x.Action == "Timing.OfflinePolicyChanged" || x.Action == "Timing.OfflinePermitIssued"))
                .Select(x => x.MetadataJson).ToListAsync();
            Assert.Equal(8, permitAudits.Count);
            Assert.All(permitAudits, metadata => Assert.Contains(eventId.ToString(), metadata!));


            var start = new TimingController.ObservationInput(Guid.NewGuid(), registration.Id, race.Id, "0042",
                points[0].Id, now.AddMinutes(-18), device, gateGeneration, TimingSource.Manual);
            // Simulate receipt after the frozen window, while the event remains Live.
            var expiredWindow = now.UtcDateTime.AddMinutes(-1);
            await db.Set<RaceTimingSetup>().Where(x => x.RaceId == race.Id)
                .ExecuteUpdateAsync(x => x.SetProperty(setup => setup.WindowEndUtc, expiredWindow));
            var startReceipt = await Send(station, gatePath, Guid.NewGuid(), start);
            Assert.Equal("Accepted", startReceipt.Body.GetProperty("outcome").GetString());
            Assert.True(startReceipt.Body.GetProperty("receivedAtUtc").GetDateTime() > expiredWindow);
            Assert.Equal(start.ObservedAtUtc.UtcDateTime, startReceipt.Body.GetProperty("observedAtUtc").GetDateTime());
            await db.Set<RaceTimingSetup>().Where(x => x.RaceId == race.Id)
                .ExecuteUpdateAsync(x => x.SetProperty(setup => setup.WindowEndUtc, item.EndDate));

            var lateVisit = new TimingController.ObservationInput(Guid.NewGuid(), registration.Id, race.Id, "0042",
                points[2].Id, now.AddMinutes(-1), device, generation, TimingSource.Scanner);
            var key = Guid.NewGuid();
            var retries = await Task.WhenAll(Send(station, stationPath, key, lateVisit), Send(station, stationPath, key, lateVisit));
            Assert.Contains(retries, x => x.Status == HttpStatusCode.Created);
            Assert.Contains(retries, x => x.Status == HttpStatusCode.OK);
            Assert.All(retries, x => Assert.Equal("Accepted", x.Body.GetProperty("outcome").GetString()));
            Assert.Equal(retries[0].Body.GetProperty("receivedAtUtc").GetString(), retries[1].Body.GetProperty("receivedAtUtc").GetString());
            Assert.Equal(HttpStatusCode.Conflict, (await Send(station, stationPath, key, lateVisit with { Source = TimingSource.Manual })).Status);

            var earlier = lateVisit with { ObservationId = Guid.NewGuid(), OccurrenceId = null, ObservedAtUtc = now.AddMinutes(-3) };
            var ambiguous = await Send(station, stationPath, Guid.NewGuid(), earlier);
            Assert.Equal("AmbiguousOccurrence", ambiguous.Body.GetProperty("outcome").GetString());
            var healthPath = path + "/operations/timing-health";
            using (var healthResponse = await manager.GetAsync(healthPath))
            {
                var healthBody = await healthResponse.Content.ReadAsStringAsync();
                Assert.True(healthResponse.IsSuccessStatusCode, healthBody);
                Assert.True(healthResponse.Headers.CacheControl?.NoStore);
                var health = JsonSerializer.Deserialize<JsonElement>(healthBody);
                Assert.Equal(3, health.GetProperty("received").GetInt32());
                Assert.Equal(2, health.GetProperty("acceptedObservations").GetInt32());
                Assert.Equal(2, health.GetProperty("acceptedSlots").GetInt32());
                Assert.Equal(1, health.GetProperty("unresolved").GetInt32());
                Assert.Equal(0, health.GetProperty("resolved").GetInt32());
                var issue = Assert.Single(health.GetProperty("items").EnumerateArray());
                Assert.Equal(earlier.ObservationId, issue.GetProperty("observationId").GetGuid());
                Assert.Equal(JsonValueKind.Null, issue.GetProperty("occurrenceId").ValueKind);
                var aidActivity = health.GetProperty("activity").EnumerateArray()
                    .Single(x => x.GetProperty("checkpointId").GetGuid() == aid);
                Assert.Equal(2, aidActivity.GetProperty("received").GetInt32());
                Assert.Equal(1, aidActivity.GetProperty("acceptedSlots").GetInt32());
                Assert.Equal(1, health.GetProperty("activity").EnumerateArray()
                    .Single(x => x.GetProperty("checkpointId").GetGuid() == gate).GetProperty("acceptedSlots").GetInt32());
                Assert.Equal(device, aidActivity.GetProperty("lastKnownDeviceId").GetGuid());
                Assert.True(aidActivity.GetProperty("receiptDelaySeconds").GetDouble() >= 0);
            }
            var visitHealth = await manager.GetFromJsonAsync<JsonElement>(
                healthPath + $"?raceId={race.Id}&checkpointId={aid}&occurrenceId={points[2].Id}");
            Assert.Equal(1, visitHealth.GetProperty("received").GetInt32());
            Assert.Equal(1, visitHealth.GetProperty("acceptedSlots").GetInt32());
            Assert.Equal(0, visitHealth.GetProperty("unresolved").GetInt32());
            var pageHealth = await manager.GetFromJsonAsync<JsonElement>(
                healthPath + "?outcome=AmbiguousOccurrence&resolved=false&offset=1&limit=1");
            Assert.Equal(1, pageHealth.GetProperty("total").GetInt32());
            Assert.Empty(pageHealth.GetProperty("items").EnumerateArray());

            var exceptions = await manager.GetFromJsonAsync<JsonElement>(path + "/control/exceptions?limit=1");
            Assert.Equal(1, exceptions.GetProperty("total").GetInt32());
            Assert.Equal(earlier.ObservationId, exceptions.GetProperty("items")[0].GetProperty("observationId").GetGuid());
            var emptyExceptions = await manager.GetFromJsonAsync<JsonElement>(path + "/control/exceptions?limit=1&offset=1");
            Assert.Equal(0, emptyExceptions.GetProperty("items").GetArrayLength());
            using var operationsResponse = await manager.GetAsync(path + "/operations");
            Assert.Equal(HttpStatusCode.OK, operationsResponse.StatusCode);
            Assert.True(operationsResponse.Headers.CacheControl?.NoStore);
            var operations = await operationsResponse.Content.ReadFromJsonAsync<JsonElement>();
            Assert.InRange(operations.GetProperty("calculatedAtUtc").GetDateTimeOffset(), now, DateTimeOffset.UtcNow);
            var raceOperations = Assert.Single(operations.GetProperty("races").EnumerateArray());
            var operationsCounts = raceOperations.GetProperty("counts");
            Assert.Equal(2, operationsCounts.GetProperty("eligibleStarters").GetInt32());
            Assert.Equal(1, operationsCounts.GetProperty("started").GetInt32());
            Assert.Equal(0, operationsCounts.GetProperty("finishers").GetInt32());
            Assert.Equal(1, operations.GetProperty("exceptions").GetProperty("ambiguous").GetInt32());
            var aidVisits = raceOperations.GetProperty("checkpoints").EnumerateArray()
                .Select(x => x.GetProperty("timing")).Where(x => x.GetProperty("checkpointId").GetGuid() == aid).ToArray();
            Assert.Equal(points[1].Id, aidVisits[0].GetProperty("occurrenceId").GetGuid());
            Assert.Equal(3600, aidVisits[0].GetProperty("cutoffDurationSeconds").GetInt32());
            Assert.Equal(JsonValueKind.Null, aidVisits[1].GetProperty("cutoffDurationSeconds").ValueKind);
            Assert.InRange(aidVisits[0].GetProperty("distanceKm").GetDecimal(), 3.33m, 3.34m);
            Assert.All(raceOperations.GetProperty("checkpoints").EnumerateArray()
                .Where(x => x.GetProperty("timing").GetProperty("checkpointId").GetGuid() == aid),
                x => Assert.Equal("Aid", x.GetProperty("physicalCheckpointName").GetString()));
            Assert.Equal(0, aidVisits[0].GetProperty("acceptedRunners").GetInt32());
            Assert.Equal(0, aidVisits[0].GetProperty("stillExpected").GetInt32());
            Assert.Equal(points[2].Id, aidVisits[1].GetProperty("occurrenceId").GetGuid());
            Assert.Equal(1, aidVisits[1].GetProperty("acceptedRunners").GetInt32());

            var screen = await manager.GetFromJsonAsync<JsonElement>(path + "/live-tv/snapshot");
            var tvRace = Assert.Single(screen.GetProperty("races").EnumerateArray());
            // Replayed uploads produce one row. The missing mandatory first loop blocks the second.
            var overall = tvRace.GetProperty("boards")[0];
            Assert.Empty(overall.GetProperty("rows").EnumerateArray());
            var leader = Assert.Single(overall.GetProperty("standings").EnumerateArray());
            Assert.Equal("0042", leader.GetProperty("bib").GetString());
            Assert.Equal(1, leader.GetProperty("sequence").GetInt32());
            Assert.Equal(60_000_000L, leader.GetProperty("elapsed").GetInt64());

            Assert.Equal(1, tvRace.GetProperty("started").GetInt32());
            Assert.Equal(2, tvRace.GetProperty("starts").GetArrayLength());
            Assert.Equal(0, tvRace.GetProperty("checkpoints")[1].GetProperty("passed").GetInt32());
            Assert.Equal(1, tvRace.GetProperty("checkpoints")[2].GetProperty("passed").GetInt32());
            Assert.DoesNotContain("Synthetic", screen.GetRawText());
            Assert.DoesNotContain("observationId", screen.GetRawText());

            var progressPath = path + $"/operations/runners?raceId={race.Id}&waveId={wave.Id}&status=Pending&search=0042&limit=1";
            var progress = await manager.GetFromJsonAsync<JsonElement>(progressPath);
            Assert.Equal(1, progress.GetProperty("total").GetInt32());
            var progressRow = Assert.Single(progress.GetProperty("items").EnumerateArray());
            Assert.Equal(points[2].Id, progressRow.GetProperty("last").GetProperty("occurrenceId").GetGuid());
            Assert.Equal(points[3].Id, progressRow.GetProperty("nextExpected").GetProperty("occurrenceId").GetGuid());
            Assert.Equal("Wave 1", progressRow.GetProperty("waveName").GetString());
            var bibMatch = await manager.GetFromJsonAsync<JsonElement>(path + "/operations/runners?bib=0042");
            Assert.Equal(1, bibMatch.GetProperty("total").GetInt32());
            Assert.Equal(0, (await manager.GetFromJsonAsync<JsonElement>(path + "/operations/runners?bib=42"))
                .GetProperty("total").GetInt32());
            var trackingPath = path + $"/operations/runners/{registration.Id}";
            using var historyResponse = await manager.GetAsync(trackingPath);
            Assert.True(historyResponse.Headers.CacheControl?.NoStore);
            var tracking = await historyResponse.Content.ReadFromJsonAsync<JsonElement>();
            var historyVisits = tracking.GetProperty("visits").EnumerateArray().Select(x => x.GetProperty("timing")).ToArray();
            Assert.Equal(points.Select(x => x.Id), historyVisits.Select(x => x.GetProperty("occurrenceId").GetGuid()));
            Assert.Equal(aid, historyVisits[1].GetProperty("checkpointId").GetGuid());
            Assert.Equal(aid, historyVisits[2].GetProperty("checkpointId").GetGuid());
            Assert.Equal(JsonValueKind.Null, historyVisits[1].GetProperty("crossingAtUtc").ValueKind);
            Assert.Equal(1, tracking.GetProperty("unresolvedWithoutOccurrence").GetInt32());
            using var deniedHistory = await station.GetAsync(trackingPath);
            Assert.Equal(HttpStatusCode.Forbidden, deniedHistory.StatusCode);
            using var wrongEventHistory = await manager.GetAsync($"/api/v1/events/{otherEventId}/timing/operations/runners/{registration.Id}");
            Assert.Equal(HttpStatusCode.NotFound, wrongEventHistory.StatusCode);
            Assert.Empty((await manager.GetFromJsonAsync<JsonElement>(progressPath + "&offset=1")).GetProperty("items").EnumerateArray());
            using var forbiddenOperations = await station.GetAsync(path + "/operations");
            Assert.Equal(HttpStatusCode.Forbidden, forbiddenOperations.StatusCode);
            var preview = await manager.GetFromJsonAsync<JsonElement>(path + $"/control/observations/{earlier.ObservationId}/resolution");
            Assert.Equal(2, preview.GetProperty("choices").GetArrayLength());
            Assert.Equal(1, preview.GetProperty("decisions")[0].GetProperty("revision").GetInt32());
            var competing = earlier with { ObservationId = Guid.NewGuid(), OccurrenceId = points[1].Id,
                AssignmentGeneration = secondGeneration, DeviceId = Guid.NewGuid() };
            var confirmation = station.PostAsJsonAsync(stationPath + $"/observations/{earlier.ObservationId}/confirm",
                new { occurrenceId = points[1].Id, assignmentGeneration = generation, expectedRevision = 1 });
            var competition = Send(second, stationPath, Guid.NewGuid(), competing);
            using var confirmed = await confirmation;
            var competitor = await competition;
            Assert.Equal(HttpStatusCode.OK, confirmed.StatusCode);
            Assert.Equal(HttpStatusCode.Created, competitor.Status);
            var confirmedBody = await confirmed.Content.ReadFromJsonAsync<JsonElement>();
            Assert.Equal(new[] { "Accepted", "SlotConflict" },
                new[] { confirmedBody.GetProperty("outcome").GetString(), competitor.Body.GetProperty("outcome").GetString() }.Order());

            // Once the earlier loop is accepted, the next generation includes both visits.
            using (var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20)))
            {
                JsonElement nextScreen;
                do
                {
                    await Task.Delay(500, timeout.Token);
                    nextScreen = await manager.GetFromJsonAsync<JsonElement>(path + "/live-tv/snapshot", timeout.Token);
                } while (nextScreen.GetProperty("generated").GetString() == screen.GetProperty("generated").GetString());
                var updated = Assert.Single(nextScreen.GetProperty("races")[0].GetProperty("boards")[0]
                    .GetProperty("standings").EnumerateArray());
                Assert.Equal(3, updated.GetProperty("sequence").GetInt32());
                Assert.Equal(1_080_000_000L, updated.GetProperty("elapsed").GetInt64());
            }

            var clock = lateVisit with { ObservationId = Guid.NewGuid(), ObservedAtUtc = now.AddHours(1).ToOffset(TimeSpan.FromHours(8)) };
            var offsetless = JsonSerializer.SerializeToNode(clock, new JsonSerializerOptions(JsonSerializerDefaults.Web))!.AsObject();
            offsetless["observedAtUtc"] = "2026-11-27T12:00:00";
            using var invalidCapture = await station.PostAsJsonAsync(stationPath + "/observations", offsetless);
            Assert.Equal(HttpStatusCode.BadRequest, invalidCapture.StatusCode);
            var clockKey = Guid.NewGuid();
            var suspect = await Send(station, stationPath, clockKey, clock);
            var diagnostic = suspect.Body.GetProperty("diagnostic");
            Assert.Equal("observed_ahead_of_server_clock", diagnostic.GetProperty("code").GetString());
            Assert.Equal(suspect.Body.GetProperty("receivedAtUtc").GetDateTimeOffset().AddMinutes(2),
                diagnostic.GetProperty("boundaryAtUtc").GetDateTimeOffset());
            var replayed = await Send(station, stationPath, clockKey, clock);
            Assert.Equal(HttpStatusCode.OK, replayed.Status);
            Assert.Equal(diagnostic.GetRawText(), replayed.Body.GetProperty("diagnostic").GetRawText());
            Assert.Equal("SuspiciousClock", suspect.Body.GetProperty("outcome").GetString());
            Assert.Equal(clock.ObservedAtUtc, suspect.Body.GetProperty("observedAtUtc").GetDateTimeOffset());

            using var denyCorrection = await station.PostAsJsonAsync(path + $"/observations/{lateVisit.ObservationId}/resolve",
                new { expectedRevision = 1, reason = "Wrong visit" });
            Assert.Equal(HttpStatusCode.Forbidden, denyCorrection.StatusCode);
            using var invalidate = await manager.PostAsJsonAsync(path + $"/observations/{lateVisit.ObservationId}/resolve",
                new { expectedRevision = 1, reason = "Wrong visit" });
            Assert.Equal(HttpStatusCode.OK, invalidate.StatusCode);
            using var forbiddenHealth = await station.GetAsync(healthPath);
            Assert.Equal(HttpStatusCode.Forbidden, forbiddenHealth.StatusCode);
            using var wrongVisitHealth = await manager.GetAsync(healthPath + $"?raceId={race.Id}&occurrenceId={Guid.NewGuid()}");
            Assert.Equal(HttpStatusCode.NotFound, wrongVisitHealth.StatusCode);
            var revisedHealth = await manager.GetFromJsonAsync<JsonElement>(healthPath + "?resolved=true&outcome=Invalidated");
            Assert.Equal(5, revisedHealth.GetProperty("received").GetInt32());
            Assert.Equal(confirmedBody.GetProperty("outcome").GetString() == "Accepted" ? 2 : 1,
                revisedHealth.GetProperty("resolved").GetInt32());
            Assert.Equal(2, revisedHealth.GetProperty("acceptedSlots").GetInt32());
            var invalidatedRow = Assert.Single(revisedHealth.GetProperty("items").EnumerateArray());
            Assert.Equal(lateVisit.ObservationId, invalidatedRow.GetProperty("observationId").GetGuid());
            Assert.Equal("Wrong visit", invalidatedRow.GetProperty("reason").GetString());
            var latestAid = revisedHealth.GetProperty("activity").EnumerateArray()
                .Single(x => x.GetProperty("checkpointId").GetGuid() == aid);
            Assert.Equal(clock.ObservationId, latestAid.GetProperty("latestReceiptObservationId").GetGuid());
            Assert.Equal(JsonValueKind.Null, latestAid.GetProperty("receiptDelaySeconds").ValueKind);
            var filteredAid = await manager.GetFromJsonAsync<JsonElement>(healthPath + $"?raceId={race.Id}&checkpointId={aid}");
            Assert.Equal(latestAid.GetProperty("acceptedSlots").GetInt32(), filteredAid.GetProperty("acceptedSlots").GetInt32());
            var removedOccurrence = await manager.GetFromJsonAsync<JsonElement>(
                healthPath + $"?raceId={race.Id}&checkpointId={aid}&occurrenceId={points[2].Id}");
            Assert.Equal(0, removedOccurrence.GetProperty("acceptedSlots").GetInt32());

            var observations = await db.Set<TimingObservation>().Where(x => x.EventId == eventId).ToListAsync();
            var observationIds = observations.Select(x => x.Id).ToArray();
            var decisions = await db.Set<TimingDecision>().Where(x => observationIds.Contains(x.ObservationId)).ToListAsync();
            var existing = await db.Set<AcceptedTiming>().Where(x => x.EventId == eventId).ToListAsync();
            var rebuilt = TimingProjection.Reconstruct(observations.OrderByDescending(x => x.Id), decisions.OrderByDescending(x => x.Revision));
            Assert.Equal(existing.OrderBy(x => x.OccurrenceId).Select(x => (x.OccurrenceId, x.ObservationId)),
                rebuilt.OrderBy(x => x.OccurrenceId).Select(x => (x.OccurrenceId, x.ObservationId)));
            Assert.Equal(2, existing.Count);
            var corrected = await manager.GetFromJsonAsync<JsonElement>(path + $"/operations?raceId={race.Id}");
            Assert.Equal(1, corrected.GetProperty("exceptions").GetProperty("rejected").GetInt32());
            Assert.Equal(0, corrected.GetProperty("races")[0].GetProperty("checkpoints")[2]
                .GetProperty("timing").GetProperty("acceptedRunners").GetInt32());
            Assert.Contains(existing, x => x.OccurrenceId == points[0].Id && x.ObservationId == start.ObservationId);
            Assert.Contains(existing, x => x.OccurrenceId == points[1].Id);
            Assert.Equal(5, observations.Count);
            var unresolved = confirmedBody.GetProperty("outcome").GetString() == "SlotConflict" ? earlier : competing;
            using var blockedSlot = await manager.PostAsJsonAsync(path + $"/observations/{unresolved.ObservationId}/resolve",
                new { occurrenceId = points[1].Id, expectedRevision = unresolved == earlier ? 2 : 1, reason = "Check occupied visit" });
            Assert.Equal(HttpStatusCode.Conflict, blockedSlot.StatusCode);

            var finishCandidate = start with { ObservationId = Guid.NewGuid(), OccurrenceId = null, ObservedAtUtc = now };
            var pendingFinish = await Send(station, gatePath, Guid.NewGuid(), finishCandidate);
            Assert.Equal("AmbiguousOccurrence", pendingFinish.Body.GetProperty("outcome").GetString());
            var finishAction = new { occurrenceId = points[3].Id, expectedRevision = 1, reason = "Confirmed finish visit" };
            var resolutions = await Task.WhenAll(
                manager.PostAsJsonAsync(path + $"/observations/{finishCandidate.ObservationId}/resolve", finishAction),
                manager.PostAsJsonAsync(path + $"/observations/{finishCandidate.ObservationId}/resolve", finishAction));
            try
            {
                Assert.Single(resolutions, x => x.StatusCode == HttpStatusCode.OK);
                var stale = Assert.Single(resolutions, x => x.StatusCode == HttpStatusCode.Conflict);
                Assert.Equal("stale_decision", (await stale.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("code").GetString());
            }
            finally { foreach (var response in resolutions) response.Dispose(); }

            var before = lateVisit with { ObservationId = Guid.NewGuid(), ObservedAtUtc = item.StartDate.AddTicks(-10) };
            var after = lateVisit with { ObservationId = Guid.NewGuid(), ObservedAtUtc = item.EndDate.AddTicks(10) };
            var earlyResult = await Send(station, stationPath, Guid.NewGuid(), before);
            var lateResult = await Send(station, stationPath, Guid.NewGuid(), after);
            Assert.Equal("observed_before_timing_window", earlyResult.Body.GetProperty("diagnostic").GetProperty("code").GetString());
            Assert.Equal("observed_after_timing_window", lateResult.Body.GetProperty("diagnostic").GetProperty("code").GetString());
            Assert.Equal(item.EndDate, lateResult.Body.GetProperty("diagnostic").GetProperty("boundaryAtUtc").GetDateTime());

            // Model evidence written before diagnostic codes existed.
            await db.Set<TimingDecision>().Where(x => x.ObservationId == before.ObservationId)
                .ExecuteUpdateAsync(x => x.SetProperty(d => d.Reason, "SuspiciousClock"));
            var legacy = await manager.GetFromJsonAsync<JsonElement>(path + $"/control/observations/{before.ObservationId}/resolution");
            Assert.Equal(JsonValueKind.Null, legacy.GetProperty("diagnostic").ValueKind);
            var legacyDecision = Assert.Single(legacy.GetProperty("decisions").EnumerateArray());
            Assert.Equal(1, legacyDecision.GetProperty("revision").GetInt32());
            Assert.Equal("SuspiciousClock", legacyDecision.GetProperty("reason").GetString());

            // Optional synthetic load probe. Only runs inside this disposable MySQL fixture.
            if (Environment.GetEnvironmentVariable("RACEBIB_TV_PROBE") == "1")
            {
                using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(60));
                var count = 0;
                async Task ReadScreens()
                {
                    while (!stop.IsCancellationRequested)
                    {
                        using var response = await manager.GetAsync(path + "/live-tv/snapshot");
                        response.EnsureSuccessStatusCode();
                        Interlocked.Increment(ref count);
                    }
                }
                Task[] readers = [];
                try
                {
                    foreach (var load in new[] { 0, 4 })
                    {
                        readers = Enumerable.Range(0, load).Select(_ => ReadScreens()).ToArray();
                        var samples = new List<double>();
                        var total = System.Diagnostics.Stopwatch.StartNew();
                        for (var n = 0; n < 40; n++)
                        {
                            var watch = System.Diagnostics.Stopwatch.StartNew();
                            var receipt = await Send(station, stationPath, Guid.NewGuid(),
                                lateVisit with { ObservationId = Guid.NewGuid(), ObservedAtUtc = now.AddMilliseconds(n + load * 100) });
                            Assert.Equal(HttpStatusCode.Created, receipt.Status);
                            samples.Add(watch.Elapsed.TotalMilliseconds);
                        }
                        var rate = samples.Count / total.Elapsed.TotalSeconds;
                        samples.Sort();
                        Console.WriteLine($"TVPROBE readers={load} writes=40 snapshots={count} p50={samples[19]:F2}ms p95={samples[37]:F2}ms rate={rate:F2}/s");
                    }
                }
                finally
                {
                    stop.Cancel();
                    await Task.WhenAll(readers);
                }
            }

            using var revoke = await manager.PutAsJsonAsync(stationPath + $"/assignments/{operatorAccount.Id}", new { active = false });
            Assert.Equal(HttpStatusCode.OK, revoke.StatusCode);
            using var revokedPermit = await station.PostAsJsonAsync(permitPath, new { });
            Assert.Equal(HttpStatusCode.Forbidden, revokedPermit.StatusCode);
            Assert.Equal(HttpStatusCode.Forbidden, (await Send(station, stationPath, key, lateVisit)).Status);
            Assert.NotEqual(generation, await Grant(manager, stationPath, operatorAccount.Id));
            var liveAssignments = await station.GetFromJsonAsync<JsonElement>("/api/v1/me/timing-assignments");
            Assert.Contains(liveAssignments.EnumerateArray(), row =>
                row.GetProperty("eventId").GetGuid() == eventId && row.GetProperty("eventStatus").GetString() == "Live");
            var observationsBefore = await db.Set<TimingObservation>().CountAsync(x => x.EventId == eventId);
            var acceptedBefore = await db.Set<AcceptedTiming>().CountAsync(x => x.EventId == eventId);
            using var completed = await manager.PatchAsJsonAsync($"/api/v1/events/{eventId}/status", new { status = "Completed" });
            Assert.Equal(HttpStatusCode.OK, completed.StatusCode);
            var closedOperations = await manager.GetFromJsonAsync<JsonElement>(path + "/operations");
            Assert.Equal("Completed", closedOperations.GetProperty("eventStatus").GetString());
            Assert.Equal(0, closedOperations.GetProperty("counts").GetProperty("active").GetInt32());
            Assert.All(closedOperations.GetProperty("races")[0].GetProperty("checkpoints").EnumerateArray(),
                x => Assert.Equal(0, x.GetProperty("timing").GetProperty("stillExpected").GetInt32()));
            using var completedPermit = await station.PostAsJsonAsync(permitPath, new { });
            Assert.Equal(HttpStatusCode.Conflict, completedPermit.StatusCode);
            var afterCompletion = await station.GetFromJsonAsync<JsonElement>("/api/v1/me/timing-assignments");
            Assert.DoesNotContain(afterCompletion.EnumerateArray(), row => row.GetProperty("eventId").GetGuid() == eventId);
            using var closedGrant = await manager.PutAsJsonAsync(stationPath + $"/assignments/{operatorAccount.Id}", new { active = true });
            Assert.Equal(HttpStatusCode.Conflict, closedGrant.StatusCode);
            Assert.Equal("event_completed", (await closedGrant.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("code").GetString());
            Assert.True(await db.Set<CheckpointAssignment>().AnyAsync(x => x.EventId == eventId && x.UserId == operatorAccount.Id && x.Active));
            Assert.Equal(observationsBefore, await db.Set<TimingObservation>().CountAsync(x => x.EventId == eventId));
            Assert.Equal(acceptedBefore, await db.Set<AcceptedTiming>().CountAsync(x => x.EventId == eventId));
            Assert.Equal(HttpStatusCode.Forbidden, (await Send(station, stationPath, key, lateVisit)).Status);
        }
        finally
        {
            await db.Set<AcceptedTiming>().Where(x => x.EventId == eventId).ExecuteDeleteAsync();
            await db.Set<TimingDecision>().Where(x => db.Set<TimingObservation>().Any(o => o.EventId == eventId && o.Id == x.ObservationId)).ExecuteDeleteAsync();
            await db.Set<TimingObservation>().Where(x => x.EventId == eventId).ExecuteDeleteAsync();
            await db.Set<OfficialGunDeclaration>().Where(x => x.RaceId == race.Id).ExecuteDeleteAsync();
            await db.Set<TimingRosterEntry>().Where(x => x.EventId == eventId).ExecuteDeleteAsync();
            await db.Set<TimingWave>().Where(x => x.RaceId == race.Id).ExecuteDeleteAsync();
            await db.Set<TimingVisit>().Where(x => x.EventId == eventId).ExecuteDeleteAsync();
            await db.Set<RaceTimingSetup>().Where(x => x.EventId == eventId).ExecuteDeleteAsync();
            await db.Set<CheckpointAssignment>().Where(x => x.EventId == eventId).ExecuteDeleteAsync();
            await db.Set<CheckpointMapping>().Where(x => x.EventId == eventId).ExecuteDeleteAsync();
            await db.Set<PhysicalCheckpoint>().Where(x => x.EventId == eventId).ExecuteDeleteAsync();
        }
    }

    [MySqlIntegrationFact]
    [Trait("Category", "MySqlIntegration")]
    public async Task FrozenBibOverridesLegacyRosterDriftAndStaleAllocationPreviews()
    {
        await using var data = new MySqlTestData(Services);
        var account = await data.CreateAccountAsync();
        var organizerId = await data.CreateOrganizerAsync(account, OrganizerRole.RaceDirector);
        var eventId = await data.CreateEventAsync(organizerId);
        using var manager = await CheckInClient(account);
        using var second = await CheckInClient(account);
        var raceId = await SeedRegistrationRace(manager, eventId);
        var path = $"/api/v1/events/{eventId}/registrations";
        var bulk = path + "/bibs";
        var timing = $"/api/v1/events/{eventId}/timing";
        using var scope = Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<RaceTimingDbContext>();
        var race = await db.Races.SingleAsync(x => x.Id == raceId);
        var item = await db.Events.SingleAsync(x => x.Id == eventId);
        var original = BulkRunner(eventId, organizerId, raceId, "Original", 1, RegistrationStatus.Confirmed, "0043");
        var candidate = BulkRunner(eventId, organizerId, raceId, "Candidate", 2, RegistrationStatus.Confirmed);
        var unregistered = new Runner { OrganizerId = organizerId, FirstName = "Unregistered", LastName = "Candidate" };
        item.Status = EventStatus.RegistrationOpen;
        db.AddRange(original, candidate, unregistered);
        await db.SaveChangesAsync();

        const string csv = "First Name,Last Name,Name on Bib,Email,Race,Bib Number\nCsv,Candidate,,frozen-csv@example.test,,0042\n";
        var preview = await PreviewRegistrationCsv(manager, path, raceId, csv);
        Assert.True(preview.GetProperty("valid").GetBoolean());
        var allocation = new { start = 42, end = 42, width = 4, raceId };
        var bulkPreview = await BulkPreview(manager, bulk, allocation);
        Assert.Equal("0042", bulkPreview.GetProperty("rows").EnumerateArray()
            .Single(x => x.GetProperty("registrationId").GetGuid() == candidate.Id).GetProperty("proposedBib").GetString());

        // Reproduce data possible before this guard: the registration desk and timing roster disagree.
        db.Add(new RaceTimingSetup
        {
            RaceId = raceId, EventId = eventId, CourseId = race.CourseId, TimeZoneId = item.TimeZoneId,
            WindowStartUtc = item.StartDate, WindowEndUtc = item.EndDate,
            ScheduledGunUtc = race.StartAtUtc, ArmedAtUtc = DateTime.UtcNow
        });
        db.Add(new TimingRosterEntry
        {
            EventId = eventId, RaceId = raceId, RegistrationId = original.Id, BibNumber = "0042"
        });
        await db.SaveChangesAsync();
        try
        {
            var before = await BulkState(db, eventId);
            using var form = ImportForm(raceId, csv, token: preview.GetProperty("token").GetString());
            var attempts = await Task.WhenAll(
                manager.PostAsync(path + "/import/confirm", form),
                ConfirmBulk(second, bulk, bulkPreview),
                manager.PutAsJsonAsync(path + $"/{candidate.Id}/bib", new { bibNumber = "0042", version = 1 }),
                second.PostAsJsonAsync(path, new { raceId, runnerId = unregistered.Id, bibNumber = "0042" }));
            foreach (var attempt in attempts)
            {
                using (attempt) Assert.Equal(HttpStatusCode.Conflict, attempt.StatusCode);
            }
            Assert.Equal(before, await BulkState(db, eventId));
            Assert.Empty(await db.Set<TimingObservation>().Where(x => x.EventId == eventId).ToListAsync());
            Assert.False((await PreviewRegistrationCsv(manager, path, raceId, csv)).GetProperty("valid").GetBoolean());

            item.Status = EventStatus.Live;
            // Simulate an already-issued duplicate on the old code to exercise amendment independently.
            candidate.BibNumber = "0042";
            await db.SaveChangesAsync();
            var amendmentPath = timing + $"/races/{raceId}/roster/{candidate.Id}";
            using var denied = await manager.PostAsJsonAsync(amendmentPath, new { reason = "Late entry" });
            Assert.Equal(HttpStatusCode.Conflict, denied.StatusCode);
            Assert.Equal(original.Id, (await db.Set<TimingRosterEntry>().SingleAsync(x => x.EventId == eventId)).RegistrationId);

            candidate.BibNumber = "0050";
            await db.SaveChangesAsync();
            var amendmentTask = manager.PostAsJsonAsync(amendmentPath, new { reason = "Late entry" });
            var bibTask = second.PutAsJsonAsync(path + $"/{candidate.Id}/bib", new { bibNumber = "0051", version = 1 });
            using var amendment = await amendmentTask;
            using var bibChange = await bibTask;
            Assert.Equal(HttpStatusCode.NoContent, amendment.StatusCode);
            Assert.Contains(bibChange.StatusCode, new[] { HttpStatusCode.NoContent, HttpStatusCode.Conflict });
            var reserved = await db.Set<TimingRosterEntry>().SingleAsync(x => x.EventId == eventId && x.RegistrationId == candidate.Id);
            var current = await db.Registrations.AsNoTracking().SingleAsync(x => x.Id == candidate.Id);
            Assert.Equal(current.BibNumber, reserved.BibNumber);
        }
        finally
        {
            await db.Set<TimingRosterEntry>().Where(x => x.EventId == eventId).ExecuteDeleteAsync();
            await db.Set<RaceTimingSetup>().Where(x => x.EventId == eventId).ExecuteDeleteAsync();
        }
    }

    [MySqlIntegrationFact]
    [Trait("Category", "MySqlIntegration")]
    public async Task TimingLookupAndCaptureRejectConflictingLiveBibOwnership()
    {
        await using var data = new MySqlTestData(Services);
        var director = await data.CreateAccountAsync();
        var operatorAccount = await data.CreateAccountAsync();
        var organizerId = await data.CreateOrganizerAsync(director, OrganizerRole.RaceDirector);
        var eventId = await data.CreateEventAsync(organizerId, EventStatus.RegistrationOpen);
        var otherEventId = await data.CreateEventAsync(organizerId, EventStatus.RegistrationOpen);
        using var manager = await CheckInClient(director);
        using var station = await CheckInClient(operatorAccount);
        var raceId = await SeedRegistrationRace(manager, eventId);
        var otherRaceId = await SeedRegistrationRace(manager, otherEventId);
        var path = $"/api/v1/events/{eventId}";
        using var scope = Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<RaceTimingDbContext>();
        var item = await db.Events.SingleAsync(x => x.Id == eventId);
        var race = await db.Races.Include(x => x.Course).ThenInclude(x => x.Checkpoints).SingleAsync(x => x.Id == raceId);
        var frozenRunner = new Runner { OrganizerId = organizerId, FirstName = "Frozen", LastName = "Owner" };
        var liveRunner = new Runner { OrganizerId = organizerId, FirstName = "Different", LastName = "Owner" };
        db.AddRange(frozenRunner, liveRunner);
        await db.SaveChangesAsync();

        var owner = await CreatedId(await manager.PostAsJsonAsync(path + "/registrations",
            new { raceId, runnerId = frozenRunner.Id, bibNumber = "0042", status = RegistrationStatus.Confirmed }));
        var otherRegistration = await CreatedId(await manager.PostAsJsonAsync(path + "/registrations",
            new { raceId, runnerId = liveRunner.Id, bibNumber = "0050", status = RegistrationStatus.Confirmed }));
        await CreatedId(await manager.PostAsJsonAsync($"/api/v1/events/{otherEventId}/registrations",
            new { raceId = otherRaceId, runnerId = liveRunner.Id, bibNumber = "0042", status = RegistrationStatus.Confirmed }));

        var timing = path + "/timing";
        try
        {
            var location = await CreatedId(await manager.PostAsJsonAsync(timing + "/checkpoints", new { name = "Gate", code = "G" }));
            foreach (var point in race.Course.Checkpoints)
            {
                using var mapping = await manager.PutAsJsonAsync(timing + $"/courses/{race.CourseId}/occurrences/{point.Id}/checkpoint",
                    new { checkpointId = location });
                Assert.Equal(HttpStatusCode.NoContent, mapping.StatusCode);
            }

            var now = DateTimeOffset.FromUnixTimeSeconds(DateTimeOffset.UtcNow.ToUnixTimeSeconds());
            item.StartDate = now.UtcDateTime.AddHours(-1);
            item.EndDate = now.UtcDateTime.AddHours(1);
            race.StartAtUtc = now.UtcDateTime.AddMinutes(-30);
            item.Status = EventStatus.Live;
            await db.SaveChangesAsync();
            using var arm = await manager.PostAsJsonAsync(timing + $"/races/{raceId}/arm", new { });
            Assert.Equal(HttpStatusCode.Created, arm.StatusCode);

            var stationPath = timing + $"/checkpoints/{location}";
            var generation = await Grant(manager, stationPath, operatorAccount.Id);
            var lookupPath = stationPath + "/registrations?bib=0042";
            await using (var writer = await db.Database.BeginTransactionAsync())
            {
                await db.Events.FromSqlInterpolated($"SELECT * FROM Events WHERE Id = {eventId} FOR UPDATE").ToListAsync();
                await db.Events.Where(e => e.Id == eventId)
                    .ExecuteUpdateAsync(update => update.SetProperty(e => e.Status, EventStatus.Completed));
                await db.Set<CheckpointAssignment>().Where(x =>
                        x.EventId == eventId && x.CheckpointId == location && x.UserId == operatorAccount.Id)
                    .ExecuteUpdateAsync(update => update.SetProperty(x => x.Active, false));
                using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(5));
                using var firstLookup = await station.GetAsync(lookupPath, deadline.Token);
                Assert.Equal(HttpStatusCode.OK, firstLookup.StatusCode);
                Assert.Equal(owner, (await firstLookup.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("registrationId").GetGuid());
                await writer.CommitAsync();
            }
            using var revokedLookup = await station.GetAsync(lookupPath);
            Assert.Equal(HttpStatusCode.Forbidden, revokedLookup.StatusCode);
            // Set up a pre-existing grant at completion to exercise the lifecycle gate independently.
            await db.Set<CheckpointAssignment>().Where(x =>
                    x.EventId == eventId && x.CheckpointId == location && x.UserId == operatorAccount.Id)
                .ExecuteUpdateAsync(update => update.SetProperty(x => x.Active, true));

            var input = new TimingController.ObservationInput(Guid.NewGuid(), owner, raceId, "0042",
                race.Course.Checkpoints.Single(x => x.IsStart).Id, now, Guid.NewGuid(), generation, TimingSource.Manual);
            var key = Guid.NewGuid();
            var closed = await Send(station, stationPath, key, input);
            Assert.Equal(HttpStatusCode.Conflict, closed.Status);
            Assert.Equal("capture_closed", closed.Body.GetProperty("code").GetString());
            using var closedPermit = await station.PostAsJsonAsync(stationPath + "/offline-permit", new { });
            Assert.Equal(HttpStatusCode.Conflict, closedPermit.StatusCode);
            await db.Events.Where(e => e.Id == eventId)
                .ExecuteUpdateAsync(update => update.SetProperty(e => e.Status, EventStatus.Live));

            // Reproduce legacy drift after the successful lookup. The public writes now prevent this state.
            var liveOwner = await db.Registrations.SingleAsync(x => x.Id == owner);
            var conflictingOwner = await db.Registrations.SingleAsync(x => x.Id == otherRegistration);
            liveOwner.BibNumber = null;
            await db.SaveChangesAsync();
            conflictingOwner.BibNumber = "0042";
            await db.SaveChangesAsync();

            using var conflictLookup = await station.GetAsync(lookupPath);
            Assert.Equal(HttpStatusCode.Conflict, conflictLookup.StatusCode);
            Assert.Equal("timing_bib_identity_conflict",
                (await conflictLookup.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("code").GetString());
            var conflict = await Send(station, stationPath, key, input);
            Assert.Equal(HttpStatusCode.Conflict, conflict.Status);
            var bibExceptions = await manager.GetFromJsonAsync<JsonElement>(timing + "/control/exceptions?kind=bib");
            Assert.Equal(1, bibExceptions.GetProperty("total").GetInt32());
            Assert.Equal(owner, bibExceptions.GetProperty("items")[0].GetProperty("registrationId").GetGuid());
            Assert.Equal("timing_bib_identity_conflict", conflict.Body.GetProperty("code").GetString());
            Assert.False(await db.Set<TimingObservation>().AnyAsync(x => x.EventId == eventId));
            Assert.False(await db.Set<TimingDecision>().AnyAsync(x => x.ObservationId == input.ObservationId));
            Assert.False(await db.Set<AcceptedTiming>().AnyAsync(x => x.EventId == eventId));

            conflictingOwner.BibNumber = "0050";
            await db.SaveChangesAsync();
            using var historicalLookup = await station.GetAsync(lookupPath);
            Assert.Equal(HttpStatusCode.OK, historicalLookup.StatusCode);
            Assert.Equal(owner, (await historicalLookup.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("registrationId").GetGuid());
            var accepted = await Send(station, stationPath, key, input);
            Assert.Equal(HttpStatusCode.Created, accepted.Status);
            Assert.Equal("Accepted", accepted.Body.GetProperty("outcome").GetString());
            Assert.Equal(owner, accepted.Body.GetProperty("registrationId").GetGuid());

            // A replay still returns the immutable receipt while new evidence fails closed.
            conflictingOwner.BibNumber = "0042";
            await db.SaveChangesAsync();
            var replay = await Send(station, stationPath, key, input);
            Assert.Equal(HttpStatusCode.OK, replay.Status);
            Assert.Equal(accepted.Body.GetProperty("receivedAtUtc").GetString(), replay.Body.GetProperty("receivedAtUtc").GetString());
            using var revoke = await manager.PutAsJsonAsync(stationPath + $"/assignments/{operatorAccount.Id}", new { active = false });
            Assert.Equal(HttpStatusCode.OK, revoke.StatusCode);
            Assert.Equal(HttpStatusCode.Forbidden, (await Send(station, stationPath, key, input)).Status);
        }
        finally
        {
            await db.Set<AcceptedTiming>().Where(x => x.EventId == eventId).ExecuteDeleteAsync();
            await db.Set<TimingDecision>().Where(x => db.Set<TimingObservation>().Any(o => o.EventId == eventId && o.Id == x.ObservationId)).ExecuteDeleteAsync();
            await db.Set<TimingObservation>().Where(x => x.EventId == eventId).ExecuteDeleteAsync();
            await db.Set<TimingRosterEntry>().Where(x => x.EventId == eventId).ExecuteDeleteAsync();
            await db.Set<TimingVisit>().Where(x => x.EventId == eventId).ExecuteDeleteAsync();
            await db.Set<RaceTimingSetup>().Where(x => x.EventId == eventId).ExecuteDeleteAsync();
            await db.Set<CheckpointAssignment>().Where(x => x.EventId == eventId).ExecuteDeleteAsync();
            await db.Set<CheckpointMapping>().Where(x => x.EventId == eventId).ExecuteDeleteAsync();
            await db.Set<PhysicalCheckpoint>().Where(x => x.EventId == eventId).ExecuteDeleteAsync();
        }
    }

    [MySqlIntegrationFact]
    [Trait("Category", "MySqlIntegration")]
    public async Task ConfiguredResultsIncludeEligibleRegistrationsBeforeArming()
    {
        await using var data = new MySqlTestData(Services);
        var director = await data.CreateAccountAsync();
        var organizer = await data.CreateOrganizerAsync(director, OrganizerRole.RaceDirector);
        var eventId = await data.CreateEventAsync(organizer);
        var other = await data.CreateEventAsync(organizer);
        using var manager = await CheckInClient(director);
        var first = await SeedRegistrationRace(manager, eventId);
        var foreign = await SeedRegistrationRace(manager, other);
        using var scope = Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<RaceTimingDbContext>();
        var item = await db.Events.SingleAsync(x => x.Id == eventId);
        var race = await db.Races.SingleAsync(x => x.Id == first);
        Race Additional(string name) => new()
        {
            Name = name, EventId = eventId, CourseId = race.CourseId, DistanceKm = race.DistanceKm,
            StartAtUtc = race.StartAtUtc
        };
        var second = Additional("Other distance");
        var empty = Additional("Empty");
        db.AddRange(second, empty);
        db.AddRange(BulkRunner(eventId, organizer, first, "First", 1, RegistrationStatus.Confirmed, "001"),
            BulkRunner(eventId, organizer, second.Id, "Second", 2, RegistrationStatus.Confirmed, "002"),
            BulkRunner(eventId, organizer, first, "Cancelled", 3, RegistrationStatus.Cancelled, "003"),
            BulkRunner(other, organizer, foreign, "Outside", 4, RegistrationStatus.Confirmed, "004"));
        item.Status = EventStatus.Ready;
        await db.SaveChangesAsync();
        var path = $"/api/v1/events/{eventId}/timing/control/runners";
        var all = await manager.GetFromJsonAsync<JsonElement>(path);
        Assert.Equal("Ready", all.GetProperty("status").GetString());
        Assert.Equal(3, all.GetProperty("races").GetArrayLength());
        Assert.Equal(2, all.GetProperty("total").GetInt32());
        foreach (var row in all.GetProperty("items").EnumerateArray())
        {
            Assert.True(row.GetProperty("awaitingRoster").GetBoolean());
            Assert.Equal("Pending", row.GetProperty("classification").GetString());
            Assert.Equal(JsonValueKind.Null, row.GetProperty("official").ValueKind);
            Assert.Equal(JsonValueKind.Null, row.GetProperty("overallRank").ValueKind);
        }
        using var wrongRace = await manager.GetAsync(path + $"?raceId={foreign}");
        Assert.Equal(HttpStatusCode.NotFound, wrongRace.StatusCode);
        item.Status = EventStatus.Completed;
        await db.SaveChangesAsync();
        var selected = await manager.GetFromJsonAsync<JsonElement>(path + $"?raceId={second.Id}");
        Assert.False(selected.GetProperty("validated").GetBoolean());
        Assert.Equal("002", Assert.Single(selected.GetProperty("items").EnumerateArray())
            .GetProperty("timing").GetProperty("bibNumber").GetString());
        var noRows = await manager.GetFromJsonAsync<JsonElement>(path + $"?raceId={empty.Id}");
        Assert.False(noRows.GetProperty("validated").GetBoolean());
        Assert.Equal(0, noRows.GetProperty("total").GetInt32());
    }

    [MySqlIntegrationFact]
    [Trait("Category", "MySqlIntegration")]
    public async Task TimingResultsUseScopedSnapshotsAndRecalculateFromCurrentEvidence()
    {
        await using var data = new MySqlTestData(Services);
        var director = await data.CreateAccountAsync();
        var operatorAccount = await data.CreateAccountAsync(systemAdministrator: true);
        var outside = await data.CreateAccountAsync();
        var organizer = await data.CreateOrganizerAsync(director, OrganizerRole.RaceDirector);
        await data.CreateOrganizerAsync(outside, OrganizerRole.RaceDirector);
        var eventId = await data.CreateEventAsync(organizer);
        var otherEventId = await data.CreateEventAsync(organizer);
        using var manager = await CheckInClient(director);
        using var station = await CheckInClient(operatorAccount);
        using var outsider = await CheckInClient(outside);
        var raceId = await SeedRegistrationRace(manager, eventId);
        var path = $"/api/v1/events/{eventId}/timing";
        using var scope = Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<RaceTimingDbContext>();
        var item = await db.Events.SingleAsync(x => x.Id == eventId);
        var race = await db.Races.Include(x => x.Course).ThenInclude(x => x.Checkpoints).SingleAsync(x => x.Id == raceId);
        var runner = BulkRunner(eventId, organizer, raceId, "Result", 1, RegistrationStatus.Confirmed, "0042");
        runner.BibDisplayName = "  Summit Fox  ";
        runner.Runner.PublicDisplayName = "Public alias";
        runner.Runner.FirstName = "PrivateGivenName";
        db.Add(runner);
        var finishAt = DateTimeOffset.FromUnixTimeSeconds(DateTimeOffset.UtcNow.ToUnixTimeSeconds());
        item.StartDate = finishAt.UtcDateTime.AddDays(-2);
        item.EndDate = finishAt.UtcDateTime.AddDays(1);
        item.Status = EventStatus.Live;
        race.StartAtUtc = finishAt.UtcDateTime.AddMinutes(-30);
        race.CutoffDurationSeconds = 300;
        await db.SaveChangesAsync();

        try
        {
            var stationId = await CreatedId(await manager.PostAsJsonAsync(path + "/checkpoints", new { name = "Gate", code = "G" }));
            foreach (var visit in race.Course.Checkpoints)
            {
                using var mapped = await manager.PutAsJsonAsync(path + $"/courses/{race.CourseId}/occurrences/{visit.Id}/checkpoint",
                    new { checkpointId = stationId });
                Assert.Equal(HttpStatusCode.NoContent, mapped.StatusCode);
            }

            using var armed = await manager.PostAsJsonAsync(path + $"/races/{raceId}/arm", new { });
            Assert.Equal(HttpStatusCode.Created, armed.StatusCode);
            var stationPath = path + $"/checkpoints/{stationId}";
            var generation = await Grant(manager, stationPath, operatorAccount.Id);
            var raceResults = path + $"/races/{raceId}/results";
            var individual = raceResults + $"/{runner.Id}";
            var control = path + $"/control/races/{raceId}/runners";
            using var foreignSummary = await outsider.GetAsync(path + "/operations");
            using var foreignProgress = await outsider.GetAsync(path + "/operations/runners");
            Assert.Equal(HttpStatusCode.Forbidden, foreignSummary.StatusCode);
            Assert.Equal(HttpStatusCode.Forbidden, foreignProgress.StatusCode);
            var classify = control + $"/{runner.Id}/classification";
            using var invalidFinish = await manager.PostAsJsonAsync(classify,
                new { classification = OfficialClassification.Finished, expectedRevision = 0, reason = "Finish not recorded" });
            Assert.Equal(HttpStatusCode.Conflict, invalidFinish.StatusCode);
            using var noReason = await manager.PostAsJsonAsync(classify,
                new { classification = OfficialClassification.Dnf, expectedRevision = 0, reason = "" });
            Assert.Equal(HttpStatusCode.BadRequest, noReason.StatusCode);
            using var operatorDenied = await station.GetAsync(path + "/control");
            Assert.Equal(HttpStatusCode.Forbidden, operatorDenied.StatusCode);
            using var outsideDenied = await outsider.GetAsync(path + "/control/exceptions");
            Assert.Equal(HttpStatusCode.Forbidden, outsideDenied.StatusCode);
            foreach (var deniedClient in new[] { station, outsider })
            {
                using var forbiddenGrid = await deniedClient.GetAsync(control + "?grid=true");
                Assert.Equal(HttpStatusCode.Forbidden, forbiddenGrid.StatusCode);
                using var forbiddenEdit = await deniedClient.PostAsJsonAsync(classify,
                    new { classification = OfficialClassification.Dnf, expectedRevision = 0, penaltySeconds = 60, reason = "Denied" });
                Assert.Equal(HttpStatusCode.Forbidden, forbiddenEdit.StatusCode);
            }
            using var foreignGrid = await manager.GetAsync($"/api/v1/events/{otherEventId}/timing/control/races/{raceId}/runners?grid=true");
            Assert.Equal(HttpStatusCode.NotFound, foreignGrid.StatusCode);
            using var foreignEdit = await manager.PostAsJsonAsync($"/api/v1/events/{otherEventId}/timing/control/races/{raceId}/runners/{runner.Id}/classification",
                new { classification = OfficialClassification.Dnf, expectedRevision = 0, penaltySeconds = 60, reason = "Wrong race" });
            Assert.Equal(HttpStatusCode.NotFound, foreignEdit.StatusCode);
            using var missingReason = await manager.PostAsJsonAsync(classify,
                new { classification = OfficialClassification.Pending, expectedRevision = 0, penaltySeconds = 60, reason = " " });
            Assert.Equal(HttpStatusCode.BadRequest, missingReason.StatusCode);
            using var wrongClassify = await manager.PostAsJsonAsync($"/api/v1/events/{otherEventId}/timing/control/races/{raceId}/runners/{runner.Id}/classification",
                new { classification = OfficialClassification.Dnf, expectedRevision = 0, reason = "Wrong event" });
            Assert.Equal(HttpStatusCode.NotFound, wrongClassify.StatusCode);

            using var deniedOperator = await station.GetAsync(individual);
            Assert.Equal(HttpStatusCode.Forbidden, deniedOperator.StatusCode);
            using var deniedOutsider = await outsider.GetAsync(raceResults);
            Assert.Equal(HttpStatusCode.Forbidden, deniedOutsider.StatusCode);
            using var wrongEvent = await manager.GetAsync($"/api/v1/events/{otherEventId}/timing/races/{raceId}/results");
            Assert.Equal(HttpStatusCode.NotFound, wrongEvent.StatusCode);
            using var badPage = await manager.GetAsync(raceResults + "?limit=101");
            Assert.Equal(HttpStatusCode.BadRequest, badPage.StatusCode);

            var finish = new TimingController.ObservationInput(Guid.NewGuid(), runner.Id, raceId, "0042",
                race.Course.Checkpoints.Single(x => x.IsFinish).Id, finishAt, Guid.NewGuid(), generation, TimingSource.Manual);
            var finishReceipt = await Send(station, stationPath, Guid.NewGuid(), finish);
            Assert.Equal(HttpStatusCode.Created, finishReceipt.Status);
            Assert.Equal("Accepted", finishReceipt.Body.GetProperty("outcome").GetString());
            async Task<JsonElement> ReadIndividual() =>
                (await manager.GetFromJsonAsync<JsonElement>(individual)).GetProperty("result");

            var initial = await ReadIndividual();
            Assert.True(initial.GetProperty("readiness").GetProperty("missingOfficialGun").GetBoolean());
            Assert.True(initial.GetProperty("readiness").GetProperty("missingIndividualStart").GetBoolean());
            Assert.Equal("unknown", initial.GetProperty("raceCutoff").GetProperty("status").GetString());
            Assert.Equal("missing_official_gun", initial.GetProperty("raceCutoff").GetProperty("unavailableReason").GetString());
            Assert.Equal("missing_individual_start",
                initial.GetProperty("provisionalFinish").GetProperty("netElapsedUnavailableReason").GetString());

            var gunPath = path + $"/races/{raceId}/gun-starts";
            var gun = await CreatedId(await manager.PostAsJsonAsync(gunPath,
                new { gunAtUtc = finishAt.AddSeconds(-300), reason = "Observed race gun" }));
            Assert.Equal("within_limit", (await ReadIndividual()).GetProperty("raceCutoff").GetProperty("status").GetString());

            var start = finish with
            {
                ObservationId = Guid.NewGuid(), OccurrenceId = race.Course.Checkpoints.Single(x => x.IsStart).Id,
                ObservedAtUtc = finishAt.AddSeconds(-120).AddTicks(10)
            };
            var lateWrite = Send(station, stationPath, Guid.NewGuid(), start);
            var reads = await Task.WhenAll(Enumerable.Range(0, 6).Select(_ => ReadIndividual()));
            Assert.Equal(HttpStatusCode.Created, (await lateWrite).Status);
            foreach (var read in reads)
                AssertTimingSnapshot(read, read.GetProperty("individualStartAtUtc").ValueKind == JsonValueKind.String);
            AssertTimingSnapshot(await ReadIndividual(), true);
            var commands = await Task.WhenAll(
                manager.PostAsJsonAsync(classify, new { classification = OfficialClassification.Finished, expectedRevision = 0, reason = "Finish reviewed" }),
                manager.PostAsJsonAsync(classify, new { classification = OfficialClassification.Finished, expectedRevision = 0, reason = "Concurrent review" }));
            try
            {
                Assert.Single(commands, x => x.StatusCode == HttpStatusCode.Created);
                Assert.Single(commands, x => x.StatusCode == HttpStatusCode.Conflict);
            }
            finally { foreach (var command in commands) command.Dispose(); }
            var classified = (await manager.GetFromJsonAsync<JsonElement>(control)).GetProperty("items")[0];
            Assert.Equal("Finished", classified.GetProperty("classification").GetString());
            var display = await manager.GetFromJsonAsync<JsonElement>(path + "/live-tv/snapshot");
            var tvRace = Assert.Single(display.GetProperty("races").EnumerateArray());
            Assert.Equal("Summit Fox", tvRace.GetProperty("latest")[0].GetProperty("name").GetString());
            Assert.DoesNotContain("PrivateGivenName", display.GetRawText());
            Assert.Equal(1, tvRace.GetProperty("official").GetInt32());
            Assert.True(Assert.Single(tvRace.GetProperty("latest").EnumerateArray()).GetProperty("official").GetBoolean());
            Assert.False(classified.GetProperty("needsReview").GetBoolean());
            var officials = await manager.GetFromJsonAsync<JsonElement>(path + "/operations");
            Assert.Equal(1, officials.GetProperty("counts").GetProperty("finishers").GetInt32());
            var finishers = await manager.GetFromJsonAsync<JsonElement>(path + "/operations/runners?status=Finished&search=0042");
            Assert.Equal(1, finishers.GetProperty("total").GetInt32());

            await CreatedId(await manager.PostAsJsonAsync(gunPath,
                new { gunAtUtc = finishAt.AddSeconds(-300).AddTicks(-10), expectedDeclarationId = gun, reason = "Corrected gun" }));
            var corrected = await ReadIndividual();
            Assert.Equal(300_000_001L, corrected.GetProperty("provisionalFinish").GetProperty("gunElapsedMicroseconds").GetInt64());
            Assert.Equal("over_limit", corrected.GetProperty("raceCutoff").GetProperty("status").GetString());
            var cutoffWarnings = (await manager.GetFromJsonAsync<JsonElement>(control)).GetProperty("items")[0];
            Assert.Contains(cutoffWarnings.GetProperty("warnings").EnumerateArray(), x => x.GetString() == "calculated_cutoff_exceeded");
            Assert.Equal("Finished", cutoffWarnings.GetProperty("classification").GetString());

            var invalidate = manager.PostAsJsonAsync(path + $"/observations/{start.ObservationId}/resolve",
                new { expectedRevision = 1, reason = "Invalid individual start" });
            var duringCorrection = await Task.WhenAll(Enumerable.Range(0, 6).Select(_ => ReadIndividual()));
            using var invalidated = await invalidate;
            Assert.Equal(HttpStatusCode.OK, invalidated.StatusCode);
            foreach (var read in duringCorrection)
                AssertTimingSnapshot(read, read.GetProperty("individualStartAtUtc").ValueKind == JsonValueKind.String);
            var page = await manager.GetFromJsonAsync<JsonElement>(raceResults + "?offset=0&limit=1");
            Assert.Equal(1, page.GetProperty("total").GetInt32());
            AssertTimingSnapshot(page.GetProperty("items")[0], false);

            var replacement = start with { ObservationId = Guid.NewGuid(), ObservedAtUtc = finishAt.AddSeconds(-119) };
            var replacementReceipt = await Send(station, stationPath, Guid.NewGuid(), replacement);
            Assert.Equal(HttpStatusCode.Created, replacementReceipt.Status);
            Assert.Equal("Accepted", replacementReceipt.Body.GetProperty("outcome").GetString());
            var afterReplacement = await ReadIndividual();
            Assert.Equal(replacement.ObservationId, afterReplacement.GetProperty("visits")[0].GetProperty("observationId").GetGuid());
            Assert.Equal(119_000_000L, afterReplacement.GetProperty("provisionalFinish").GetProperty("netElapsedMicroseconds").GetInt64());
            var history = await manager.GetFromJsonAsync<JsonElement>(path + $"/observations/{start.ObservationId}/history");
            Assert.Equal(2, history.GetProperty("decisions").GetArrayLength());
            var changed = (await manager.GetFromJsonAsync<JsonElement>(control)).GetProperty("items")[0];
            Assert.Equal("Finished", changed.GetProperty("classification").GetString());
            Assert.True(changed.GetProperty("needsReview").GetBoolean());
            // A corrected start must invalidate the official label on the next generation.
            // Poll through the shared cache TTL without changing application state.
            using (var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20)))
            {
                JsonElement refreshed;
                do
                {
                    await Task.Delay(500, timeout.Token);
                    refreshed = await manager.GetFromJsonAsync<JsonElement>(path + "/live-tv/snapshot", timeout.Token);
                } while (refreshed.GetProperty("generated").GetString() == display.GetProperty("generated").GetString());
                var refreshedRace = Assert.Single(refreshed.GetProperty("races").EnumerateArray());
                Assert.Equal(0, refreshedRace.GetProperty("official").GetInt32());
                var update = Assert.Single(refreshedRace.GetProperty("latest").EnumerateArray());
                Assert.Equal("Summit Fox", update.GetProperty("name").GetString());
                Assert.False(update.GetProperty("official").GetBoolean());
                Assert.Equal(tvRace.GetProperty("latest")[0].GetProperty("key").GetString(), update.GetProperty("key").GetString());
            }
            // Refresh the shared snapshot generation for each disclosure case.
            using var viewer = Factory.CreateClient();
            var tvUrl = path + "/live-tv";
            var settings = (await manager.GetFromJsonAsync<JsonElement>(tvUrl)).GetProperty("settings");
            long revision = 0;
            foreach (var (approved, expected) in new[] {
                ("Summit Fox", "Summit Fox"), (" ", "Public alias"), ("private@example.test", "")
            })
            {
                runner.BibDisplayName = approved;
                await db.SaveChangesAsync();
                (await manager.PutAsJsonAsync(tvUrl, new { revision, publicEnabled = true, settings })).EnsureSuccessStatusCode();
                revision++;
                var publicScreen = await viewer.GetFromJsonAsync<JsonElement>($"/api/v1/public/events/{eventId}/live-tv");
                var privateScreen = await manager.GetFromJsonAsync<JsonElement>(tvUrl + "/snapshot");
                foreach (var view in new[] { publicScreen, privateScreen })
                {
                    Assert.DoesNotContain("PrivateGivenName", view.GetRawText());
                    Assert.DoesNotContain("private@example.test", view.GetRawText());
                    var row = view.GetProperty("races")[0];
                    Assert.Equal(expected, row.GetProperty("latest")[0].GetProperty("name").GetString());
                    Assert.Equal(expected, row.GetProperty("updates")[0].GetProperty("finish").GetProperty("name").GetString());
                }
            }
            async Task<JsonElement> GridRunner() =>
                (await manager.GetFromJsonAsync<JsonElement>(control + "?grid=true")).GetProperty("items")[0];
            Assert.Equal(0, (await GridRunner()).GetProperty("penaltySeconds").GetInt32());
            using var reversed = await manager.PostAsJsonAsync(classify,
                new { classification = OfficialClassification.Pending, expectedRevision = 1, reason = "Reopen for review" });
            Assert.Equal(HttpStatusCode.Created, reversed.StatusCode);
            var auditPage = await manager.GetFromJsonAsync<JsonElement>(path + "/control/audit?limit=1");
            Assert.Equal(2, auditPage.GetProperty("total").GetInt32());
            var reversal = auditPage.GetProperty("items")[0];
            Assert.Equal("Finished", reversal.GetProperty("previousClassification").GetString());
            Assert.Equal("Pending", reversal.GetProperty("classification").GetString());
            foreach (var invalid in new object[] { -1, 0.2, "1", "bad", 2147483648L })
            {
                using var rejected = await manager.PostAsJsonAsync(classify,
                    new { classification = OfficialClassification.Dnf, expectedRevision = 2, reason = "Invalid", penaltySeconds = invalid });
                Assert.Equal(HttpStatusCode.BadRequest, rejected.StatusCode);
            }
            var original = await GridRunner();
            var resultRevision = 2;
            var previous = 0;
            foreach (var seconds in new int?[] { 90000, 75, null, 0 })
            {
                using var change = await manager.PostAsJsonAsync(classify,
                    new { classification = OfficialClassification.Dnf, expectedRevision = resultRevision++, reason = "Synthetic adjustment", penaltySeconds = seconds });
                Assert.Equal(HttpStatusCode.Created, change.StatusCode);
                var updated = await GridRunner();
                Assert.Equal(seconds ?? previous, updated.GetProperty("penaltySeconds").GetInt32());
                Assert.Equal("Dnf", updated.GetProperty("classification").GetString());
                Assert.Equal(JsonValueKind.Null, updated.GetProperty("overallRank").ValueKind);
                Assert.Equal(original.GetProperty("timing").GetRawText(), updated.GetProperty("timing").GetRawText());
                var log = (await manager.GetFromJsonAsync<JsonElement>(path + "/control/audit?limit=1")).GetProperty("items")[0];
                Assert.Equal(previous, log.GetProperty("previousPenaltySeconds").GetInt32());
                previous = seconds ?? previous;
                Assert.Equal(previous, log.GetProperty("penaltySeconds").GetInt32());
                Assert.Equal("Synthetic adjustment", log.GetProperty("reason").GetString());
                Assert.False(string.IsNullOrWhiteSpace(log.GetProperty("actorUserId").GetString()));
                Assert.True(log.TryGetProperty("decidedAtUtc", out _));
            }
        }
        finally
        {
            await db.Set<LiveTvProfile>().Where(x => x.EventId == eventId).ExecuteDeleteAsync();
            await db.Set<OfficialRunnerDecision>().Where(x => x.EventId == eventId).ExecuteDeleteAsync();
            await db.Set<AcceptedTiming>().Where(x => x.EventId == eventId).ExecuteDeleteAsync();
            await db.Set<TimingDecision>().Where(x => db.Set<TimingObservation>().Any(o => o.EventId == eventId && o.Id == x.ObservationId)).ExecuteDeleteAsync();
            await db.Set<TimingObservation>().Where(x => x.EventId == eventId).ExecuteDeleteAsync();
            await db.Set<OfficialGunDeclaration>().Where(x => x.RaceId == raceId && x.SupersedesId != null).ExecuteDeleteAsync();
            await db.Set<OfficialGunDeclaration>().Where(x => x.RaceId == raceId).ExecuteDeleteAsync();
            await db.Set<TimingRosterEntry>().Where(x => x.EventId == eventId).ExecuteDeleteAsync();
            await db.Set<TimingVisit>().Where(x => x.EventId == eventId).ExecuteDeleteAsync();
            await db.Set<RaceTimingSetup>().Where(x => x.EventId == eventId).ExecuteDeleteAsync();
            await db.Set<CheckpointAssignment>().Where(x => x.EventId == eventId).ExecuteDeleteAsync();
            await db.Set<CheckpointMapping>().Where(x => x.EventId == eventId).ExecuteDeleteAsync();
            await db.Set<PhysicalCheckpoint>().Where(x => x.EventId == eventId).ExecuteDeleteAsync();
        }
    }

    private static void AssertTimingSnapshot(JsonElement result, bool hasStart)
    {
        Assert.Equal(!hasStart, result.GetProperty("readiness").GetProperty("missingIndividualStart").GetBoolean());
        var visits = result.GetProperty("visits");
        Assert.Equal(hasStart, visits[0].GetProperty("crossingAtUtc").ValueKind == JsonValueKind.String);
        var segment = visits[1].GetProperty("segmentMicroseconds");
        var net = result.GetProperty("provisionalFinish").GetProperty("netElapsedMicroseconds");
        if (hasStart)
        {
            Assert.Equal(119_999_999L, net.GetInt64());
            Assert.Equal(net.GetInt64(), segment.GetInt64());
        }
        else
        {
            Assert.Equal(JsonValueKind.Null, net.ValueKind);
            Assert.Equal(JsonValueKind.Null, segment.ValueKind);
        }
    }

    private static async Task<Guid> Grant(HttpClient client, string path, string userId)
    {
        using var response = await client.PutAsJsonAsync(path + $"/assignments/{userId}", new { active = true });
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        return (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("generation").GetGuid();
    }

    private static async Task<(HttpStatusCode Status, JsonElement Body)> Send(
        HttpClient client, string path, Guid key, TimingController.ObservationInput input)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, path + "/observations") { Content = JsonContent.Create(input) };
        request.Headers.Add("Idempotency-Key", key.ToString());
        using var response = await client.SendAsync(request);
        var payload = await response.Content.ReadAsStringAsync();
        var body = string.IsNullOrWhiteSpace(payload) ? default : JsonSerializer.Deserialize<JsonElement>(payload);
        return (response.StatusCode, body);
    }
}
