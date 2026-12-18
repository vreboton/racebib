// Diagnostic assembly mounted only in the disposable Live TV rehearsal.
// No application references, credentials, SQL text or participant data.
using System.Diagnostics.Metrics;
using System.Diagnostics;
using System.Text.Json;

public static class StartupHook
{
    private static readonly MeterListener Meter = new();
    private static long used, idle, peak, waiting, pending;
    private static Timer? timer;
    public static void Initialize()
    {
        Meter.InstrumentPublished = (instrument, listener) =>
        {
            if (instrument.Meter.Name == "MySqlConnector")
                listener.EnableMeasurementEvents(instrument);
        };
        Meter.SetMeasurementEventCallback<int>((i, v, tags, _) => Count(i, v, tags));
        Meter.SetMeasurementEventCallback<long>((i, v, tags, _) => Count(i, v, tags));
        Meter.Start();
        timer = new Timer(_ =>
        {
            Meter.RecordObservableInstruments();
            using var p = Process.GetCurrentProcess();
            File.AppendAllText("/tmp/tv-meter", JsonSerializer.Serialize(new {
                at = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), used, idle, peak, waiting,
                rss = p.WorkingSet64, heap = GC.GetTotalMemory(false), committed = GC.GetGCMemoryInfo().TotalCommittedBytes,
                cpu = p.TotalProcessorTime.TotalMilliseconds }) + "\n");
        }, null, 100, 200);
    }

    private static void Count(Instrument i, long value, ReadOnlySpan<KeyValuePair<string,object?>> tags)
    {
        if (i.Name == "db.client.connections.pending_requests")
            Max(ref waiting, Interlocked.Add(ref pending, value));
        if (i.Name != "db.client.connections.usage") return;
        foreach (var tag in tags)
        {
            if (tag.Value as string == "used") Max(ref peak, Interlocked.Add(ref used, value));
            if (tag.Value as string == "idle") Interlocked.Add(ref idle, value);
        }
    }

    private static void Max(ref long field, long value)
    {
        long old;
        while ((old = Interlocked.Read(ref field)) < value && Interlocked.CompareExchange(ref field, value, old) != old) { }
    }
}
