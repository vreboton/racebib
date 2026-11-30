---
title: Keep command center counts and lifecycle in the same authorized snapshot
author: Vreboton
date: 2026-11-30
branch: feature/milestone-9-2-command-center
id: l-6bf21bc6
scope: repo
status: active
src: agent
touches:
  - backend/RaceTiming.Api.Tests/MySqlApiIntegrationTests.Timing.cs
  - backend/RaceTiming.Api/Controllers/TimingController.Operations.cs
  - docs/development/race-operations.md
  - frontend/race-timing-web/src/components/events/RaceControlPanel.test.ts
  - frontend/race-timing-web/src/components/events/RaceControlPanel.vue
  - frontend/race-timing-web/src/layouts/AppLayout.vue
  - frontend/race-timing-web/src/pages/EventDetailsPage.vue
  - frontend/race-timing-web/src/services/api.ts
---

## Decided
TimingController.Operations.cs returns event status alongside the authorized operations counts in one snapshot. useRaceOperations.ts polls while visible with one request in flight and clears protected data on identity change and confirmed denial.

## Tried and ruled out
Reading event status separately can pair a Completed badge with older live counts and adds an extra request every cycle. Mobile tab strips hid labels at narrow widths, so use selectors for the two workspace levels there.

## Watch out
RaceOperationsOverview.vue only filters the existing race-level API. Registration-category aggregates would need an authorized API contract. Inferred on-course counts and official decisions have different denominators and must not be stacked.
