---
title: Keep aid station monitoring scoped to frozen race occurrences
author: Vreboton
date: 2026-11-30
branch: feature/milestone-9-3-aid-stations
id: l-51fe7af0
scope: repo
status: active
src: agent
touches:
  - backend/RaceTiming.Api.Tests/MySqlApiIntegrationTests.Timing.cs
  - backend/RaceTiming.Api/Controllers/TimingController.Operations.cs
  - backend/RaceTiming.Application/RaceOperations.cs
  - docs/development/race-operations.md
  - frontend/race-timing-web/src/components/events/RaceControlPanel.vue
  - frontend/race-timing-web/src/components/events/RaceOperationsOverview.test.ts
  - frontend/race-timing-web/src/services/raceOperations.ts
---

## Decided
AidStationMonitor.vue uses each frozen race occurrence as its counting unit. A station selection shows all its occurrences in the current race scope. TimingController.Operations.cs exposes only additive station labels, distance and frozen cutoff metadata.

## Tried and ruled out
Summing accepted counts across repeated visits cannot produce a station-wide unique-runner total. The existing stillExpected field already represents inferred outstanding arrivals.

## Watch out
Zero inferred incoming is not clearance. Offline evidence, unresolved decisions and unknown runner positions remain outside that inference.
