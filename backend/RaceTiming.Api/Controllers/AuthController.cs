using System.IdentityModel.Tokens.Jwt;
using System.Security.Claims;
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
    public sealed record LoginRequest(string Email, string Password, string? NewPassword = null);
    public sealed record OrganizerMembershipInfo(Guid OrganizerId, string OrganizerName, OrganizerRole Role);
    public sealed record UserProfile(
        string Id, string? Email, string? DisplayName, IList<string> Roles,
        IReadOnlyList<OrganizerMembershipInfo> OrganizerMemberships);
    public sealed record LoginResponse(string AccessToken, DateTime ExpiresAtUtc, UserProfile User);
    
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

        var key = configuration["Jwt:SigningKey"];
        if (string.IsNullOrWhiteSpace(key) || Encoding.UTF8.GetByteCount(key) < 32)
            return StatusCode(500, new ProblemDetails { Status = 500, Title = "JWT signing key is not configured securely." });

        var now = DateTime.UtcNow;
        var expires = now.AddMinutes(configuration.GetValue<int>("Jwt:AccessTokenMinutes", 15));
        var profile = await BuildUserProfile(user, ct);
        var claims = new List<Claim>
        {
            new(JwtRegisteredClaimNames.Sub, user.Id),
            new(JwtRegisteredClaimNames.Email, user.Email ?? string.Empty),
            new(JwtRegisteredClaimNames.Jti, Guid.NewGuid().ToString("N")),
            new(ClaimTypes.NameIdentifier, user.Id),
            new(ClaimTypes.Name, user.DisplayName ?? user.Email ?? user.UserName ?? user.Id)
        };
        if (session is not null) claims.Add(new Claim(PasswordSessions.Claim, session.Value!));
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
            profile));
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
