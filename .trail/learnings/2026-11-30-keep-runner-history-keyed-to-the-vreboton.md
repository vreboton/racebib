---
title: Keep runner history keyed to the authorized filtered registration
author: Vreboton
date: 2026-11-30
branch: feature/milestone-9-4-runner-tracking
id: l-9fd49e36
scope: repo
status: active
src: agent
touches:
  - backend/RaceTiming.Api.Tests/MySqlApiIntegrationTests.Operations.cs
  - backend/RaceTiming.Api.Tests/MySqlApiIntegrationTests.Timing.cs
  - backend/RaceTiming.Api/Controllers/TimingController.Operations.cs
  - docs/development/race-operations.md
  - frontend/race-timing-web/src/components/events/RaceControlPanel.vue
  - frontend/race-timing-web/src/composables/useRaceOperations.ts
  - frontend/race-timing-web/src/services/raceOperations.ts
---

## Decided
RunnerTracking.vue keys detail by registration and the filtered authorized page because a bib or name can identify multiple rows across race scopes. TimingController.Operations.cs reuses the existing timing calculator because a newer runner read should reflect accepted corrections without inventing timing evidence.

## Tried and ruled out
Retaining a detail for a runner who leaves an official filter contradicts the page. Combining data across an event completion would briefly present live inference for a completed event.

## Watch out
Abort on event, account or registration changes. A last accepted visit describes historical evidence, not the runner's current location.
