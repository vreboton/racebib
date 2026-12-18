using System.Security.Cryptography;
using Microsoft.AspNetCore.Identity;
using Microsoft.EntityFrameworkCore;
using RaceTiming.Infrastructure.Persistence;

namespace RaceTiming.Api.Services;

// Identity's existing user-token table stores a non-secret session version or a
// pending change deadline. No row means the account has never been reset.
internal static class PasswordSessions
{
    internal const string Claim = "password_version";
    private const string Provider = "RaceBib";
    private const string Name = "PasswordSession";

    internal static IQueryable<IdentityUserToken<string>> For(RaceTimingDbContext db, string id) =>
        db.UserTokens.Where(x => x.UserId == id && x.LoginProvider == Provider && x.Name == Name);

    internal static async Task RequireChange(RaceTimingDbContext db, string id, CancellationToken ct)
    {
        var state = await For(db, id).SingleOrDefaultAsync(ct);
        if (state is null)
        {
            state = new() { UserId = id, LoginProvider = Provider, Name = Name };
            db.UserTokens.Add(state);
        }
        state.Value = DateTimeOffset.UtcNow.AddHours(24).ToUnixTimeSeconds().ToString();
    }

    internal static string Generate()
    {
        const string alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%*-_";
        while (true)
        {
            var chars = RandomNumberGenerator.GetItems<char>(alphabet.AsSpan(), 24);
            if (chars.Any(char.IsUpper) && chars.Any(char.IsLower) && chars.Any(char.IsDigit) &&
                chars.Any(c => !char.IsLetterOrDigit(c))) return new string(chars);
        }
    }
}
