using System.Security.Cryptography;
using System.Text.Json;
using RaceTiming.Domain.Entities;

namespace RaceTiming.Application;

public static class OfficialTimingPolicy
{
    public static long? OfficialElapsed(long? recorded, int penaltySeconds)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(penaltySeconds);
        return recorded is >= 0 ? checked(recorded.Value + penaltySeconds * 1_000_000L) : null;
    }

    // Call once per race, before filtering or paging. Equal elapsed times share a place.
    public static Dictionary<Guid, int> Places(IEnumerable<(Guid Id, long Time, string? Division)> entries)
    {
        var places = new Dictionary<Guid, int>();
        foreach (var division in entries.Where(x => !string.IsNullOrWhiteSpace(x.Division))
                     .GroupBy(x => x.Division!.Trim(), StringComparer.OrdinalIgnoreCase))
        {
            var position = 1;
            foreach (var tie in division.OrderBy(x => x.Time).GroupBy(x => x.Time))
            {
                foreach (var runner in tie) places.Add(runner.Id, position);
                position += tie.Count();
            }
        }
        return places;
    }

    public static bool CanClassify(OfficialClassification classification, RegistrationTiming timing, bool bibConflict) =>
        classification != OfficialClassification.Finished || timing.ProvisionalFinish is not null && !bibConflict;

    public static string Fingerprint(RegistrationTiming timing, bool bibConflict)
    {
        // Version the canonical evidence input independently of the result DTO serialization.
        var evidence = new
        {
            version = 1, bibConflict, timing.GunDeclarationId,
            visits = timing.Visits.OrderBy(x => x.Sequence).Select(x => new
            {
                x.OccurrenceId, x.ObservationId, x.DecisionRevision, crossing = x.CrossingAtUtc?.UtcTicks
            })
        };
        return Convert.ToHexString(SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(evidence)));
    }
}
