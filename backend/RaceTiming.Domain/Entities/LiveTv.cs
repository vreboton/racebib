namespace RaceTiming.Domain.Entities;

public sealed class LiveTvProfile
{
    public Guid EventId { get; set; }
    public long Revision { get; set; }
    public bool PublicEnabled { get; set; }
    public required string Settings { get; set; }
}

public sealed class LiveTvAnnouncement
{
    public Guid Id { get; set; } = Guid.NewGuid();
    public Guid EventId { get; set; }
    public Guid? RaceId { get; set; }
    public required string Title { get; set; }
    public required string Message { get; set; }
    public required string Priority { get; set; }
    public bool Active { get; set; }
    public DateTime? StartsUtc { get; set; }
    public DateTime? ExpiresUtc { get; set; }
    public DateTime? RetiredUtc { get; set; }
    public DateTime CreatedUtc { get; set; }
    public DateTime ModifiedUtc { get; set; }
    public required string CreatedBy { get; set; }
    public required string ModifiedBy { get; set; }
    public long Revision { get; set; }
}
