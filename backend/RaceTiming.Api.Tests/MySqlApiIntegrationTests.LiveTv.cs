using System.Net;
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
    public async Task LiveTvChecksPermissionsSchedulesAndRevocationBeforeUsingSharedTiming()
    {
        await using var data = new MySqlTestData(Services);
        var director = await data.CreateAccountAsync();
        var other = await data.CreateAccountAsync();
        var org = await data.CreateOrganizerAsync(director, OrganizerRole.RaceDirector);
        var id = await data.CreateEventAsync(org);
        var next = await data.CreateEventAsync(org);
        await data.CreateOrganizerAsync(other, OrganizerRole.EventAdministrator);
        using var editor = await CheckInClient(director);
        using var outsider = await CheckInClient(other);
        using var guest = Factory.CreateClient();
        var url = $"/api/v1/events/{id}/timing/live-tv";
        var display = $"/api/v1/public/events/{id}/live-tv";
        var notices = url + "/announcements";
        using var scope = Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<RaceTimingDbContext>();
        try
        {
            Assert.Equal(HttpStatusCode.Unauthorized, (await guest.GetAsync(url)).StatusCode);
            Assert.Equal(HttpStatusCode.Forbidden, (await outsider.GetAsync(url + "/snapshot")).StatusCode);
            Assert.Equal(HttpStatusCode.NotFound, (await guest.GetAsync(display)).StatusCode);
            var config = await editor.GetFromJsonAsync<JsonElement>(url);
            var settings = config.GetProperty("settings");
            Assert.Equal(5, settings.GetProperty("enabled").GetArrayLength());
            Assert.Equal(20, settings.GetProperty("rotationSeconds").GetInt32());
            Assert.Equal(15, settings.GetProperty("refreshSeconds").GetInt32());
            Assert.False(config.GetProperty("publicEnabled").GetBoolean());
            var update = new { revision = 0, publicEnabled = true, settings };
            Assert.Equal(HttpStatusCode.Forbidden, (await outsider.PutAsJsonAsync(url, update)).StatusCode);
            Assert.Equal("dark", settings.GetProperty("theme").GetString());
            Assert.Empty(settings.GetProperty("races").EnumerateArray());
            foreach (var name in new[] { "highlights", "priority", "automatic" }) Assert.True(settings.GetProperty(name).GetBoolean());
            var invalid = JsonSerializer.Deserialize<Dictionary<string, object>>(settings.GetRawText())!;
            invalid["enabled"] = Array.Empty<string>();
            Assert.Equal(HttpStatusCode.BadRequest, (await editor.PutAsJsonAsync(url, new { settings = invalid })).StatusCode);
            (await editor.PutAsJsonAsync(url, update)).EnsureSuccessStatusCode();
            Assert.Equal(HttpStatusCode.Conflict, (await editor.PutAsJsonAsync(url, update)).StatusCode);
            Assert.Equal(HttpStatusCode.NotFound, (await guest.GetAsync(display)).StatusCode);
            await db.Events.Where(x => x.Id == id).ExecuteUpdateAsync(x => x.SetProperty(e => e.Status, EventStatus.Published));
            var first = await guest.GetFromJsonAsync<JsonElement>(display);
            Assert.Empty(first.GetProperty("races").EnumerateArray());
            var message = new { revision = 0, title = "Safety", message = "Shelter at the aid station", priority = "Emergency", active = true };
            Assert.Equal(HttpStatusCode.Forbidden, (await outsider.PostAsJsonAsync(notices, message)).StatusCode);
            Assert.Equal(HttpStatusCode.BadRequest, (await editor.PostAsJsonAsync(notices, new {
                message.title, message.message, message.priority, active = true, expiresUtc = DateTimeOffset.UtcNow.AddHours(-1)
            })).StatusCode);
            var from = DateTimeOffset.UtcNow.AddHours(1);
            Assert.Equal(HttpStatusCode.BadRequest, (await editor.PostAsJsonAsync(notices, new {
                message.title, message.message, message.priority, active = true, startsUtc = from, expiresUtc = from
            })).StatusCode);
            var posted = await editor.PostAsJsonAsync(notices, message);
            posted.EnsureSuccessStatusCode();
            var noticeId = (await posted.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
            // Cold requests to independent events must not share announcement projections.
            var otherUrl = $"/api/v1/events/{next}/timing/live-tv";
            var burst = await Task.WhenAll(Enumerable.Range(0, 20).Select(i =>
                editor.GetFromJsonAsync<JsonElement>((i % 2 == 0 ? url : otherUrl) + "/snapshot")));
            for (int i = 0; i < burst.Length; i++)
                Assert.Equal(i % 2 == 0 ? 1 : 0, burst[i].GetProperty("messages").GetArrayLength());
            var link = notices + "/" + noticeId;
            var elsewhere = $"/api/v1/events/{next}/timing/live-tv/announcements/{noticeId}";
            Assert.Equal(HttpStatusCode.NotFound, (await editor.DeleteAsync(elsewhere + "?revision=1")).StatusCode);
            foreach (var when in new[] { -1, 1 })
                (await editor.PostAsJsonAsync(notices, new { title = "Scheduled", message = "Private", priority = "Important",
                    active = true, startsUtc = DateTimeOffset.UtcNow.AddHours(when), expiresUtc = DateTimeOffset.UtcNow.AddHours(when).AddMinutes(5) })).EnsureSuccessStatusCode();
            using var response = await guest.GetAsync(display);
            Assert.True(response.Headers.CacheControl?.NoStore);
            var snapshot = await response.Content.ReadFromJsonAsync<JsonElement>();
            Assert.Equal("Emergency", Assert.Single(snapshot.GetProperty("messages").EnumerateArray()).GetProperty("priority").GetString());
            Assert.DoesNotContain("createdBy", snapshot.GetRawText());
            Assert.DoesNotContain("Private", snapshot.GetRawText());
            (await editor.PutAsJsonAsync(link, new { revision = 1, title = "Safety", message = "All clear", priority = "Normal", active = false })).EnsureSuccessStatusCode();
            Assert.Empty((await guest.GetFromJsonAsync<JsonElement>(display)).GetProperty("messages").EnumerateArray());
            (await editor.DeleteAsync(link + "?revision=2")).EnsureSuccessStatusCode();
            (await editor.PutAsJsonAsync(url, new { revision = 1, publicEnabled = false, settings })).EnsureSuccessStatusCode();
            Assert.Equal(HttpStatusCode.NotFound, (await guest.GetAsync(display)).StatusCode);
            Assert.Equal(HttpStatusCode.Forbidden, (await outsider.PostAsync(url + "/session", null)).StatusCode);
            using var tv = Factory.CreateClient();
            var read = url + "/session/snapshot";
            Assert.Equal(HttpStatusCode.Unauthorized, (await tv.GetAsync(read)).StatusCode);
            async Task Open()
            {
                using var issued = await editor.PostAsync(url + "/session", null);
                issued.EnsureSuccessStatusCode();
                var grant = await issued.Content.ReadFromJsonAsync<JsonElement>();
                Assert.InRange(grant.GetProperty("expires").GetDateTimeOffset(), DateTimeOffset.UtcNow.AddHours(11), DateTimeOffset.UtcNow.AddHours(12));
                tv.DefaultRequestHeaders.Authorization = new("TV", grant.GetProperty("secret").GetString());
                (await tv.GetAsync(read)).EnsureSuccessStatusCode();
            }
            await Open();
            Assert.Equal(HttpStatusCode.Unauthorized, (await tv.GetAsync(otherUrl + "/session/snapshot")).StatusCode);
            Assert.Equal(HttpStatusCode.Unauthorized, (await tv.GetAsync(url)).StatusCode);
            Assert.Equal(HttpStatusCode.Unauthorized, (await tv.PutAsJsonAsync(url, update)).StatusCode);
            var memberships = db.OrganizerMemberships.Where(x => x.UserId == director.Id && x.OrganizerId == org);
            await memberships.ExecuteUpdateAsync(x => x.SetProperty(m => m.IsActive, false));
            Assert.Equal(HttpStatusCode.Unauthorized, (await tv.GetAsync(read)).StatusCode);
            await memberships.ExecuteUpdateAsync(x => x.SetProperty(m => m.IsActive, true));
            Assert.Equal(HttpStatusCode.Unauthorized, (await tv.GetAsync(read)).StatusCode);
            await Open();
            await db.Organizers.Where(x => x.Id == org).ExecuteUpdateAsync(x => x.SetProperty(m => m.IsSuspended, true));
            Assert.Equal(HttpStatusCode.Unauthorized, (await tv.GetAsync(read)).StatusCode);
            await db.Organizers.Where(x => x.Id == org).ExecuteUpdateAsync(x => x.SetProperty(m => m.IsSuspended, false));
            await Open();
            await db.Users.Where(x => x.Id == director.Id).ExecuteUpdateAsync(x => x.SetProperty(u => u.IsActive, false));
            Assert.Equal(HttpStatusCode.Unauthorized, (await tv.GetAsync(read)).StatusCode);
            await db.Users.Where(x => x.Id == director.Id).ExecuteUpdateAsync(x => x.SetProperty(u => u.IsActive, true));
            await Open();
            (await editor.PostAsync("/api/v1/auth/logout", null)).EnsureSuccessStatusCode();
            Assert.Equal(HttpStatusCode.Unauthorized, (await tv.GetAsync(read)).StatusCode);
            using var signedInAgain = await CheckInClient(director);
            editor.DefaultRequestHeaders.Authorization = signedInAgain.DefaultRequestHeaders.Authorization;
            await Open();
            db.UserTokens.Add(new() { UserId = director.Id, LoginProvider = "RaceBib", Name = "PasswordSession", Value = "changed" });
            await db.SaveChangesAsync();
            Assert.Equal(HttpStatusCode.Unauthorized, (await tv.GetAsync(read)).StatusCode);
        }
        finally
        {
            await db.Set<LiveTvAnnouncement>().Where(x => x.EventId == id).ExecuteDeleteAsync();
            await db.Set<LiveTvProfile>().Where(x => x.EventId == id).ExecuteDeleteAsync();
        }
    }
}
