using System.IdentityModel.Tokens.Jwt;
using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Identity;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using Microsoft.IdentityModel.Tokens;
using RaceTiming.Domain.Enums;
using RaceTiming.Infrastructure.Identity;
using RaceTiming.Infrastructure.Persistence;
using RaceTiming.Api.Services;

namespace RaceTiming.Api.Controllers;

[ApiController]
[Route("api/v1/auth")]
public sealed class AuthController(
    UserManager<ApplicationUser> users,
    SignInManager<ApplicationUser> signInManager,
    RaceTimingDbContext db,
    IConfiguration configuration,
    IAuditLogger? audit = null) : ControllerBase
{
    public sealed record LoginRequest(string Email, string Password, string? NewPassword = null, bool RememberMe = false);
    public sealed record OrganizerMembershipInfo(Guid OrganizerId, string OrganizerName, OrganizerRole Role);
    public sealed record UserProfile(
        string Id, string? Email, string? DisplayName, IList<string> Roles,
        IReadOnlyList<OrganizerMembershipInfo> OrganizerMemberships);
    public sealed record LoginResponse(string AccessToken, DateTime ExpiresAtUtc, UserProfile User, string? RememberId = null);
    
    [HttpPost("login")]
    [AllowAnonymous]
    [ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
    public async Task<IActionResult> Login(LoginRequest request, CancellationToken ct)
    {
        var user = await users.FindByEmailAsync(request.Email);
        if (user is null || !user.IsActive)
            return Unauthorized(new ProblemDetails { Status = 401, Title = "Invalid email or password." });

        // Bind the credential and session state to the same Identity revision. A
        // concurrent reset must never pair an old password with a new JWT version.
        var session = await PasswordSessions.For(db, user.Id).SingleOrDefaultAsync(ct);
        if (!await db.Users.AnyAsync(x => x.Id == user.Id && x.ConcurrencyStamp == user.ConcurrencyStamp, ct))
            return Unauthorized();

        // CheckPasswordSignInAsync applies Identity lockout rules without issuing an
        // authentication cookie. JWT remains the API's only authentication scheme.
        var result = await signInManager.CheckPasswordSignInAsync(user, request.Password, lockoutOnFailure: true);
        if (result.IsLockedOut || await users.IsLockedOutAsync(user))
        {
            audit?.Record(User, "Authentication.AccountLockedOut", "User", user.Id);
            if (audit is not null) await db.SaveChangesAsync(ct);
            return StatusCode(StatusCodes.Status423Locked, new ProblemDetails
            {
                Status = StatusCodes.Status423Locked,
                Title = "This account is temporarily locked after too many failed sign-in attempts."
            });
        }
        if (!result.Succeeded)
            return Unauthorized(new ProblemDetails { Status = 401, Title = "Invalid email or password." });

        if (session is not null && !Guid.TryParseExact(session.Value, "N", out _))
        {
            if (!long.TryParse(session.Value, out var deadline) || DateTimeOffset.UtcNow.ToUnixTimeSeconds() >= deadline)
                return StatusCode(403, new { code = "temporary_password_expired", title = "Temporary password expired. Ask an administrator for a new reset." });
            if (request.NewPassword is null)
                return StatusCode(403, new { code = "password_change_required", title = "Change your temporary password in the RaceBib web app before signing in." });
            if (request.NewPassword == request.Password || request.NewPassword.Length > 256)
                return BadRequest(new ProblemDetails { Title = "Choose a different password of up to 256 characters." });
            await using var tx = await db.Database.BeginTransactionAsync(ct);
            var changed = await users.ChangePasswordAsync(user, request.Password, request.NewPassword);
            if (!changed.Succeeded)
                return BadRequest(new ProblemDetails { Title = "Choose a password that meets the password policy and retry." });
            session.Value = Guid.NewGuid().ToString("N");
            audit?.Record(new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, user.Id)])),
                "Authentication.PasswordChanged", "User", user.Id);
            await db.SaveChangesAsync(ct);
            await tx.CommitAsync(ct);
        }
        else if (request.NewPassword is not null)
            return BadRequest(new ProblemDetails { Title = "Sign in again with your current password." });

        if (request.RememberMe && BrowserApp() is null) return BadRequest();
        var app = BrowserApp();
        string? id = null;
        DateTime? until = null;
        if (app != null)
        {
            var name = CookieName(app);
            if (Request.Cookies.ContainsKey(name)) await ForgetCookie(app, null, ct);
            if (request.RememberMe)
            {
                id = Guid.NewGuid().ToString("N");
                until = DateTime.UtcNow.AddDays(30);
                var secret = Convert.ToHexString(RandomNumberGenerator.GetBytes(32));
                var row = await db.UserTokens.FindAsync([user.Id, Provider, app], ct);
                if (row is null)
                {
                    row = new IdentityUserToken<string> { UserId = user.Id, LoginProvider = Provider, Name = app };
                    db.UserTokens.Add(row);
                }
                row.Value = $"{until.Value.Ticks}:{Digest(user, id, secret)}";
                await db.SaveChangesAsync(ct);
                Response.Cookies.Append(name, $"{user.Id}.{id}.{secret}", Options(until));
            }
        }
        return await Issue(user, session?.Value, id, until, ct);
    }

    private const string Provider = "RaceBib.Remember";
    private static string CookieName(string app) => "__Host-racebib-" + app;
    private static CookieOptions Options(DateTime? until = null) => new()
    {
        Path = "/", Secure = true, HttpOnly = true, SameSite = SameSiteMode.Strict, Expires = until
    };

    private string? BrowserApp()
    {
        if (HttpContext is null || (Request.Headers.ContainsKey("Sec-Fetch-Site") &&
            Request.Headers["Sec-Fetch-Site"] != "same-origin")) return null;
        var app = Request.Headers["X-RaceBib-App"].ToString();
        return app is "organizer" or "checkpoint" ? app : null;
    }

    private static string Digest(ApplicationUser user, string id, string secret) =>
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes($"{user.SecurityStamp}:{id}:{secret}")));

    public sealed record RememberRequest(string Id);

    // Only the HttpOnly secret authorizes restoration. The public id prevents a
    // stale tab from restoring or forgetting another login in the same browser.
    private async Task<(ApplicationUser User, DateTime Until)?> ReadCookie(string app, string? expected, CancellationToken ct)
    {
        var parts = Request.Cookies[CookieName(app)]?.Split('.');
        if (parts is not [var uid, var id, var secret] || (expected != null && id != expected)) return null;
        var user = await db.Users.SingleOrDefaultAsync(u => u.Id == uid, ct);
        if (user is null) return null;
        var row = await db.UserTokens.FindAsync([uid, Provider, app], ct);
        var value = row?.Value?.Split(':');
        if (value is not [var ticks, var hash] || !long.TryParse(ticks, out var expiry) ||
            !CryptographicOperations.FixedTimeEquals(Encoding.UTF8.GetBytes(hash), Encoding.UTF8.GetBytes(Digest(user, id, secret))))
            return null;
        return (user, new DateTime(expiry, DateTimeKind.Utc));
    }

    private async Task ForgetCookie(string app, string? expected, CancellationToken ct)
    {
        var state = await ReadCookie(app, expected, ct);
        if (state != null)
        {
            var row = await db.UserTokens.FindAsync([state.Value.User.Id, Provider, app], ct);
            await db.UserTokens.Where(x => x.UserId == state.Value.User.Id && x.LoginProvider == Provider &&
                x.Name == app && x.Value == row!.Value).ExecuteDeleteAsync(ct);
            db.Entry(row!).State = EntityState.Detached;
        }
        if (expected == null || Request.Cookies[CookieName(app)]?.Split('.').ElementAtOrDefault(1) == expected)
            Response.Cookies.Delete(CookieName(app), Options());
    }

    [HttpPost("forget"), AllowAnonymous]
    public async Task<IActionResult> Forget(RememberRequest request, CancellationToken ct)
    {
        if (BrowserApp() is not { } app || !Guid.TryParseExact(request.Id, "N", out _)) return BadRequest();
        await ForgetCookie(app, request.Id, ct);
        return NoContent();
    }

    [HttpPost("remember"), AllowAnonymous, ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
    public async Task<IActionResult> Remember(RememberRequest request, CancellationToken ct)
    {
        if (BrowserApp() is not { } app || !Guid.TryParseExact(request.Id, "N", out _) ||
            await ReadCookie(app, request.Id, ct) is not { } state || state.Until <= DateTime.UtcNow ||
            !state.User.IsActive || await users.IsLockedOutAsync(state.User)) return Unauthorized();
        var version = await PasswordSessions.For(db, state.User.Id).Select(x => x.Value).SingleOrDefaultAsync(ct);
        if (version != null && !Guid.TryParseExact(version, "N", out _)) return Unauthorized();
        if (!await db.Users.AnyAsync(x => x.Id == state.User.Id && x.IsActive &&
            x.SecurityStamp == state.User.SecurityStamp, ct)) return Unauthorized();
        return await Issue(state.User, version, request.Id, state.Until, ct);
    }

    private async Task<IActionResult> Issue(ApplicationUser user, string? version, string? id, DateTime? until, CancellationToken ct)
    {
        var key = configuration["Jwt:SigningKey"];
        if (string.IsNullOrWhiteSpace(key) || Encoding.UTF8.GetByteCount(key) < 32)
            return StatusCode(500, new ProblemDetails { Status = 500, Title = "JWT signing key is not configured securely." });

        var now = DateTime.UtcNow;
        var expires = now.AddMinutes(configuration.GetValue<int>("Jwt:AccessTokenMinutes", 15));
        if (until < expires) expires = until.Value;
        if (expires <= now) return Unauthorized();
        var profile = await BuildUserProfile(user, ct);
        var claims = new List<Claim>
        {
            new(JwtRegisteredClaimNames.Sub, user.Id),
            new(JwtRegisteredClaimNames.Email, user.Email ?? string.Empty),
            new(JwtRegisteredClaimNames.Jti, Guid.NewGuid().ToString("N")),
            new(ClaimTypes.NameIdentifier, user.Id),
            new(ClaimTypes.Name, user.DisplayName ?? user.Email ?? user.UserName ?? user.Id)
        };
        if (version is not null) claims.Add(new Claim(PasswordSessions.Claim, version));
        claims.AddRange(profile.Roles.Select(role => new Claim(ClaimTypes.Role, role)));

        var token = new JwtSecurityToken(
            issuer: configuration["Jwt:Issuer"],
            audience: configuration["Jwt:Audience"],
            claims: claims,
            notBefore: now,
            expires: expires,
            signingCredentials: new SigningCredentials(
                new SymmetricSecurityKey(Encoding.UTF8.GetBytes(key)),
                SecurityAlgorithms.HmacSha256));

        return Ok(new LoginResponse(
            new JwtSecurityTokenHandler().WriteToken(token), expires,
            profile, id));
    }

    [HttpGet("me")]
    [Authorize]
    public async Task<IActionResult> Me(CancellationToken ct)
    {
        var user = await users.GetUserAsync(User);
        if (user is null || !user.IsActive) return Unauthorized();
        return Ok(await BuildUserProfile(user, ct));
    }

    private async Task<UserProfile> BuildUserProfile(ApplicationUser user, CancellationToken ct)
    {
        var memberships = await db.OrganizerMemberships.AsNoTracking()
            .Where(x => x.UserId == user.Id && x.IsActive && x.Organizer.IsActive && !x.Organizer.IsSuspended)
            .OrderBy(x => x.Organizer.Name)
            .Select(x => new OrganizerMembershipInfo(x.OrganizerId, x.Organizer.Name, x.Role))
            .ToListAsync(ct);

        return new UserProfile(user.Id, user.Email, user.DisplayName,
            await users.GetRolesAsync(user), memberships);
    }

    [HttpPost("logout")]
    [Authorize]
    public async Task<IActionResult> Logout(CancellationToken ct)
    {
        var jwtId = User.FindFirstValue(JwtRegisteredClaimNames.Jti);
        var expiryClaim = User.FindFirstValue(JwtRegisteredClaimNames.Exp);
        if (string.IsNullOrWhiteSpace(jwtId) || !long.TryParse(expiryClaim, out var expiry))
            return BadRequest(new ProblemDetails { Status = 400, Title = "Token cannot be revoked." });

        var alreadyRevoked = await db.RevokedTokens.AnyAsync(x => x.JwtId == jwtId, ct);
        if (!alreadyRevoked)
        {
            db.RevokedTokens.Add(new RevokedToken
            {
                JwtId = jwtId,
                ExpiresAtUtc = DateTimeOffset.FromUnixTimeSeconds(expiry).UtcDateTime
            });
            audit?.Record(User, "Authentication.JwtRevoked", "Jwt", jwtId);
            await db.SaveChangesAsync(ct);
        }
        return NoContent();
    }
}
