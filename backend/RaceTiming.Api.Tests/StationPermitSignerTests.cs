using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Extensions.Configuration;
using RaceTiming.Api.Services;
using Xunit;

namespace RaceTiming.Api.Tests;

public sealed class StationPermitSignerTests
{
    private static readonly StationPermitClaims Claims = new(
        Guid.NewGuid(), "synthetic", Guid.NewGuid(), Guid.NewGuid(), Guid.NewGuid(), Guid.NewGuid(), 1, 3601);

    [Fact]
    public void ProtectedFileSignsWithMatchingP256PublicKey()
    {
        using var key = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        using var other = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        var path = Path.GetTempFileName();
        try
        {
            File.WriteAllText(path, key.ExportPkcs8PrivateKeyPem());
            var signer = new StationPermitSigner(Config(true, path));
            var permit = JsonSerializer.SerializeToElement(signer.Sign(Claims));
            var payload = WebEncoders.Base64UrlDecode(permit.GetProperty("payload").GetString()!);
            var signature = WebEncoders.Base64UrlDecode(permit.GetProperty("signature").GetString()!);
            var pin = WebEncoders.Base64UrlEncode(key.ExportSubjectPublicKeyInfo());
            using var verifier = ECDsa.Create();
            verifier.ImportSubjectPublicKeyInfo(WebEncoders.Base64UrlDecode(pin), out _);
            const DSASignatureFormat format = DSASignatureFormat.IeeeP1363FixedFieldConcatenation;
            Assert.True(verifier.VerifyData(payload, signature, HashAlgorithmName.SHA256, format));
            Assert.False(other.VerifyData(payload, signature, HashAlgorithmName.SHA256, format));
            payload[0] ^= 1;
            Assert.False(verifier.VerifyData(payload, signature, HashAlgorithmName.SHA256, format));
        }
        finally
        {
            File.Delete(path);
        }
    }

    [Fact]
    public void MissingKeyFailsWhenRequiredAndOtherwiseIssuesNoPermit()
    {
        var missing = Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString("N"));
        Assert.Null(new StationPermitSigner(Config(false, missing)).Sign(Claims));
        Assert.Throws<InvalidOperationException>(() => new StationPermitSigner(Config(true, missing)));
        Assert.Throws<InvalidOperationException>(() => new StationPermitSigner(Config(true)));
    }

    [Fact]
    public void InvalidAndPublicOnlyKeysFailWithoutEchoingMaterial()
    {
        using var wrongCurve = ECDsa.Create(ECCurve.NamedCurves.nistP384);
        using var supported = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        foreach (var pem in new[] { "invalid-private-material", wrongCurve.ExportPkcs8PrivateKeyPem(),
                     supported.ExportSubjectPublicKeyInfoPem() })
        {
            var error = Assert.Throws<InvalidOperationException>(() => new StationPermitSigner(Config(false, pem: pem)));
            Assert.Equal("Offline permits require a valid P-256 private signing key.", error.Message);
        }
    }

    private static IConfiguration Config(bool required, string? path = null, string? pem = null) =>
        new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["OfflineStationPermits:Required"] = required.ToString(),
            ["OfflineStationPermits:SigningKeyFile"] = path,
            ["OfflineStationPermits:SigningKeyPem"] = pem
        }).Build();
}
