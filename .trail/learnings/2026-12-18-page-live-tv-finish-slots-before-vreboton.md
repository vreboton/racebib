---
title: Page Live TV finish slots before checking prior acceptances
author: Vreboton
date: 2026-12-18
branch: feature/live-tv
id: l-08997c33
scope: repo
status: active
src: agent
touches:
  - ".github/workflows/build.yml"
  - backend/RaceTiming.Api.Tests/MySqlApiIntegrationTests.Timing.cs
  - backend/RaceTiming.Api/Program.cs
  - backend/RaceTiming.Infrastructure/Persistence/Migrations/RaceTimingDbContextModelSnapshot.cs
  - backend/RaceTiming.Infrastructure/Persistence/RaceTimingDbContext.cs
  - docs/development-plan.md
  - frontend/race-timing-web/src/components/events/ScheduleInput.vue
  - frontend/race-timing-web/src/pages/EventDetailsPage.vue
  - frontend/race-timing-web/src/router/index.ts
---

## Decided
Page the latest Live TV accepted finish slots by decision time first. Only then calculate earliest acceptance by grouping the bounded registration and occurrence keys in the same read transaction. Keep crossing chronology independent.

## Tried and ruled out
In the 1,000-runner disposable MySQL fixture, projecting correlated EXISTS with Take(60) examined 1.3 million rows over four calls and peaked at 603 ms. Including the event predicate alone did not resolve the cold-wave delay.

## Watch out
Measure MySQL digest rows examined and latency alongside timing writes. A response limit alone does not bound query work. Cache waiters must dispose repeatable-read transactions before waiting and recheck permissions afterwards.
