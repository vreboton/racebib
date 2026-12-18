using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using RaceTiming.Domain.Entities;
using RaceTiming.Infrastructure.Persistence;
using Xunit;

namespace RaceTiming.Api.Tests;

public sealed partial class MySqlApiIntegrationTests
{
    [MySqlIntegrationFact]
    [Trait("Category", "MySqlIntegration")]
    public async Task AdminResetInvalidatesSessionsAndRequiresReplacementBeforeIssuingJwt()
    {
        await using var data = new MySqlTestData(Services);
        var admin = await data.CreateAccountAsync(systemAdministrator: true);
        var account = await data.CreateAccountAsync();
        var organizerId = await data.CreateOrganizerAsync(account);
        var eventId = await data.CreateEventAsync(organizerId);
        using var scope = Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<RaceTimingDbContext>();
        var point = new PhysicalCheckpoint { EventId = eventId, Name = "Aid", Code = "A" };
        var generation = Guid.NewGuid();
        var revision = Guid.NewGuid();
        db.AddRange(point, new CheckpointAssignment { UserId = account.Id, CheckpointId = point.Id,
            EventId = eventId, Generation = generation, OfflinePolicyRevision = revision, Active = true });
        await db.SaveChangesAsync();
        try
        {
            using var client = Factory.CreateClient();
            using var system = await CheckInClient(admin);
            using var first = await CheckInClient(account);
            using var second = await CheckInClient(account);
            var endpoint = $"/api/v1/platform/users/{account.Id}/reset-password";
            var generate = new { generate = true };
            const string me = "/api/v1/auth/me";
            Task<HttpResponseMessage> Login(string password, string? newPassword = null) =>
                client.PostAsJsonAsync("/api/v1/auth/login", new { account.Email, password, newPassword });

            Assert.Equal(HttpStatusCode.Unauthorized, (await client.PostAsJsonAsync(endpoint, generate)).StatusCode);
            Assert.Equal(HttpStatusCode.Forbidden, (await first.PostAsJsonAsync(endpoint, generate)).StatusCode);
            Assert.Equal(HttpStatusCode.BadRequest, (await system.PostAsJsonAsync(endpoint, new { temporaryPassword = "weak" })).StatusCode);
            Assert.Equal(HttpStatusCode.OK, (await first.GetAsync(me)).StatusCode);
            using var reset = await system.PostAsJsonAsync(endpoint, generate);
            reset.EnsureSuccessStatusCode();
            Assert.True(reset.Headers.CacheControl?.NoStore);
            var temporary = (await reset.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("temporaryPassword").GetString()!;
            Assert.Equal(24, temporary.Length);
            Assert.Equal(HttpStatusCode.Unauthorized, (await first.GetAsync(me)).StatusCode);
            Assert.Equal(HttpStatusCode.Unauthorized, (await second.GetAsync(me)).StatusCode);
            Assert.Equal(HttpStatusCode.Unauthorized, (await Login(account.Password)).StatusCode);
            using var challenge = await Login(temporary);
            Assert.Equal(HttpStatusCode.Forbidden, challenge.StatusCode);
            var body = await challenge.Content.ReadFromJsonAsync<JsonElement>();
            Assert.Equal("password_change_required", body.GetProperty("code").GetString());
            Assert.False(body.TryGetProperty("accessToken", out _));
            Assert.Equal(HttpStatusCode.BadRequest, (await Login(temporary, temporary)).StatusCode);
            Assert.Equal(HttpStatusCode.BadRequest, (await Login(temporary, "weak")).StatusCode);
            var permanent = $"Final-{Guid.NewGuid():N}!1a";
            Assert.Equal(HttpStatusCode.OK, (await Login(temporary, permanent)).StatusCode);
            Assert.Equal(HttpStatusCode.Unauthorized, (await Login(temporary)).StatusCode);
            using var current = await CheckInClient(account with { Password = permanent });
            Assert.Equal(HttpStatusCode.OK, (await current.GetAsync(me)).StatusCode);
            var grant = await db.Set<CheckpointAssignment>().AsNoTracking().SingleAsync(x => x.EventId == eventId);
            Assert.True(grant.Active);
            Assert.Equal(generation, grant.Generation);
            Assert.NotEqual(revision, grant.OfflinePolicyRevision);
            var manual = $"Manual-{Guid.NewGuid():N}!2a";
            using var next = await system.PostAsJsonAsync(endpoint, new { temporaryPassword = manual });
            next.EnsureSuccessStatusCode();
            Assert.DoesNotContain(manual, await next.Content.ReadAsStringAsync());
            Assert.Equal(HttpStatusCode.Unauthorized, (await current.GetAsync(me)).StatusCode);
            Assert.Equal(HttpStatusCode.Forbidden, (await Login(manual)).StatusCode);
            var pending = await db.UserTokens.SingleAsync(x => x.UserId == account.Id &&
                x.LoginProvider == "RaceBib" && x.Name == "PasswordSession");
            pending.Value = DateTimeOffset.UtcNow.AddMinutes(-1).ToUnixTimeSeconds().ToString();
            await db.SaveChangesAsync();
            using var expired = await Login(manual, permanent);
            Assert.Equal(HttpStatusCode.Forbidden, expired.StatusCode);
            Assert.Equal("temporary_password_expired",
                (await expired.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("code").GetString());
            Assert.True(await db.OrganizerMemberships.AnyAsync(x => x.UserId == account.Id &&
                x.OrganizerId == organizerId && x.IsActive));
            var records = await db.AuditRecords.Where(x => x.TargetEntityId == account.Id).ToListAsync();
            Assert.Equal(2, records.Count(x => x.ActorUserId == admin.Id && x.Action == "Platform.PasswordReset"));
            Assert.Contains(records, x => x.Action == "Authentication.PasswordChanged" && x.ActorUserId == account.Id);
            foreach (var secret in new[] { temporary, manual, permanent })
                Assert.DoesNotContain(secret, JsonSerializer.Serialize(records));
            using var otherAdmin = await CheckInClient(await data.CreateAccountAsync(systemAdministrator: true));
            using var revoke = await otherAdmin.PutAsJsonAsync($"/api/v1/platform/users/{admin.Id}/platform-admin", new { isAdministrator = false });
            revoke.EnsureSuccessStatusCode();
            Assert.Equal(HttpStatusCode.Forbidden, (await system.PostAsJsonAsync(endpoint, generate)).StatusCode);
        }
        finally
        {
            await db.Set<CheckpointAssignment>().Where(x => x.EventId == eventId).ExecuteDeleteAsync();
            await db.Set<PhysicalCheckpoint>().Where(x => x.EventId == eventId).ExecuteDeleteAsync();
        }
    }
}
