using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using RaceTiming.Infrastructure.Persistence;
using Xunit;

namespace RaceTiming.Api.Tests;

public sealed partial class MySqlApiIntegrationTests
{
    [MySqlIntegrationFact, Trait("Category", "MySqlIntegration")]
    public async Task RememberedLoginIsBoundedAndInvalidatedByAccountChanges()
    {
        await using var data = new MySqlTestData(Services);
        var account = await data.CreateAccountAsync();
        var other = await data.CreateAccountAsync();
        using var system = await CheckInClient(await data.CreateAccountAsync(systemAdministrator: true));
        using var client = Factory.CreateClient(new() { HandleCookies = false });
        client.DefaultRequestHeaders.Add("X-RaceBib-App", "organizer");
        const string root = "/api/v1/auth/";
        async Task<string> Login(TestAccount user)
        {
            using var login = await client.PostAsJsonAsync(root + "login", new { user.Email, user.Password, rememberMe = true });
            login.EnsureSuccessStatusCode();
            var cookie = login.Headers.GetValues("Set-Cookie").Last();
            Assert.Contains("httponly", cookie.ToLowerInvariant());
            Assert.Contains("secure", cookie.ToLowerInvariant());
            Assert.Contains("samesite=strict", cookie.ToLowerInvariant());
            client.DefaultRequestHeaders.Remove("Cookie");
            client.DefaultRequestHeaders.Add("Cookie", cookie.Split(';')[0]);
            return (await login.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("rememberId").GetString()!;
        }
        async Task<HttpStatusCode> Restore(string id)
        {
            using var response = await client.PostAsJsonAsync(root + "remember", new { id });
            return response.StatusCode;
        }
        var first = await Login(account);
        Assert.Equal(HttpStatusCode.OK, await Restore(first));
        var second = await Login(other);
        await client.PostAsJsonAsync(root + "forget", new { id = first });
        Assert.Equal(HttpStatusCode.Unauthorized, await Restore(first));
        Assert.Equal(HttpStatusCode.OK, await Restore(second));
        await client.PostAsJsonAsync(root + "forget", new { id = second });
        Assert.Equal(HttpStatusCode.Unauthorized, await Restore(second));
        var id = await Login(account);
        using (var scope = Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<RaceTimingDbContext>();
            var row = await db.UserTokens.FindAsync(account.Id, "RaceBib.Remember", "organizer");
            var parts = row!.Value!.Split(':');
            Assert.InRange(new DateTime(long.Parse(parts[0])), DateTime.UtcNow.AddDays(29), DateTime.UtcNow.AddDays(30));
            row.Value = $"1:{parts[1]}";
            await db.SaveChangesAsync();
        }
        Assert.Equal(HttpStatusCode.Unauthorized, await Restore(id));
        id = await Login(account);
        var endpoint = $"/api/v1/platform/users/{account.Id}";
        foreach (var isActive in new[] { false, true })
        {
            (await system.PutAsJsonAsync(endpoint + "/status", new { isActive })).EnsureSuccessStatusCode();
            Assert.Equal(HttpStatusCode.Unauthorized, await Restore(id));
        }
        id = await Login(account);
        (await system.PostAsJsonAsync(endpoint + "/reset-password", new { generate = true })).EnsureSuccessStatusCode();
        Assert.Equal(HttpStatusCode.Unauthorized, await Restore(id));
    }
}
