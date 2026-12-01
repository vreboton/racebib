---
title: Keep timing receipts separate from device synchronization state
author: Vreboton
date: 2026-12-01
branch: feature/milestone-9-5-timing-health
id: l-51400271
scope: repo
status: active
src: agent
touches:
  - backend/RaceTiming.Api.Tests/MySqlApiIntegrationTests.Timing.cs
  - backend/RaceTiming.Api/Controllers/TimingController.RaceControl.cs
  - docs/development/race-operations.md
  - frontend/race-timing-web/src/components/events/RaceControlPanel.vue
---

## Decided
TimingController.TimingHealth.cs reads current timing decisions, accepted slots and authoritative server receipts in one authorized snapshot. Occurrence filters include the race because frozen course occurrences can be shared by races.

## Tried and ruled out
Receipt activity cannot substitute for device synchronization telemetry. Idempotent replay returns the original receipt and does not add a distinct received observation.

## Watch out
The reported device ID comes from the latest observation at a physical station in the current scope. It says nothing about current connectivity or local queue contents.
