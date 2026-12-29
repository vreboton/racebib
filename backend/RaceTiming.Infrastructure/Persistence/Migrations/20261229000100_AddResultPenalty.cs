using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;

namespace RaceTiming.Infrastructure.Persistence.Migrations;

[DbContext(typeof(RaceTimingDbContext))]
[Migration("20261229000100_AddResultPenalty")]
public sealed class AddResultPenalty : Migration
{
    protected override void Up(MigrationBuilder migrationBuilder) =>
        migrationBuilder.AddColumn<int>("PenaltySeconds", "OfficialRunnerDecisions", type: "int", nullable: false, defaultValue: 0);

    protected override void Down(MigrationBuilder migrationBuilder) =>
        migrationBuilder.DropColumn("PenaltySeconds", "OfficialRunnerDecisions");
}
