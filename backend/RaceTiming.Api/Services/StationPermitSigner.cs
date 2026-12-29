using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.AspNetCore.WebUtilities;

namespace RaceTiming.Api.Services;

public sealed record StationPermitClaims(Guid Id, string OperatorId, Guid EventId, Guid CheckpointId,
    Guid Generation, Guid PolicyRevision, long IssuedAt, long ExpiresAt);

public sealed class StationPermitSigner
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    private readonly string? key;

    public StationPermitSigner(IConfiguration configuration)
    {
        var required = configuration.GetValue<bool>("OfflineStationPermits:Required");
        var path = configuration["OfflineStationPermits:SigningKeyFile"];
        var inline = configuration["OfflineStationPermits:SigningKeyPem"];
        var expectedFingerprint = configuration["OfflineStationPermits:ExpectedKeySha256"];
        var configuredFingerprint = !string.IsNullOrEmpty(expectedFingerprint);
        if (!string.IsNullOrWhiteSpace(path) && !string.IsNullOrWhiteSpace(inline))
            throw new InvalidOperationException("Configure only one offline permit signing key source.");

        if (!string.IsNullOrWhiteSpace(path))
        {
            try
            {
                key = File.ReadAllText(path);
            }
            catch (FileNotFoundException) when (!required && !configuredFingerprint)
            {
                return;
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException or ArgumentException)
            {
                throw new InvalidOperationException("Cannot read the offline permit signing key file.");
            }
        }
        else if (!string.IsNullOrWhiteSpace(inline))
        {
            key = inline;
        }
        else if (required || configuredFingerprint)
        {
            throw new InvalidOperationException("Offline permit signing requires a configured key.");
        }
        else
        {
            return;
        }

        // Validate the curve and presence of the private half before accepting traffic.
        using var signer = ECDsa.Create();
        try
        {
            signer.ImportFromPem(key);
            if (signer.ExportParameters(false).Curve.Oid.Value != ECCurve.NamedCurves.nistP256.Oid.Value)
                throw new CryptographicException();
            signer.SignData(Array.Empty<byte>(), HashAlgorithmName.SHA256);
        }
        catch (Exception error) when (error is CryptographicException or ArgumentException)
        {
            throw new InvalidOperationException("Offline permits require a valid P-256 private signing key.");
        }

        // Compare the actual loaded key with the canonical DER SPKI hash from the approved PWA release.
        if (required || !string.IsNullOrWhiteSpace(path) || configuredFingerprint)
        {
            if (expectedFingerprint is not { Length: 64 } ||
                expectedFingerprint.Any(character => character is not (>= '0' and <= '9' or >= 'a' and <= 'f')))
                throw new InvalidOperationException("Offline permit signing requires a valid approved public-key fingerprint.");

            var actualFingerprint = Convert.ToHexString(SHA256.HashData(signer.ExportSubjectPublicKeyInfo())).ToLowerInvariant();
            if (!string.Equals(actualFingerprint, expectedFingerprint, StringComparison.Ordinal))
                throw new InvalidOperationException("The offline permit signer does not match the approved PWA fingerprint.");
        }
    }

    public object? Sign(StationPermitClaims claims)
    {
        if (key is null) return null;

        using var signer = ECDsa.Create();
        signer.ImportFromPem(key);
        var payload = JsonSerializer.SerializeToUtf8Bytes(claims, Json);
        var signature = signer.SignData(payload, HashAlgorithmName.SHA256,
            DSASignatureFormat.IeeeP1363FixedFieldConcatenation);
        return new
        {
            payload = WebEncoders.Base64UrlEncode(payload),
            signature = WebEncoders.Base64UrlEncode(signature)
        };
    }
}
