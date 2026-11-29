---
title: Fence both checkpoint capture paths after a definitive station denial
author: Vreboton
date: 2026-11-29
branch: feature/milestone-8-4-station-permits
id: l-1f7d2153
scope: repo
status: active
src: agent
touches:
  - backend/RaceTiming.Api.Tests/MySqlApiIntegrationTests.Timing.cs
  - backend/RaceTiming.Api/Controllers/TimingController.OfflinePermits.cs
  - docs/development/checkpoint-offline-permits.md
  - race-day-pwa/src/authorization-store.js
  - race-day-pwa/src/authorization-store.test.js
  - race-day-pwa/src/checkpoint-station.js
  - race-day-pwa/test/operator.test.js
---

## Decided
Check the active IndexedDB account, station generation, and denial fence in the same transaction that inserts a capture. A fresh, scoped server confirmation can reauthorize that generation. A general assignment refresh never clears a known denial.

## Tried and ruled out
The 45-second recent-online probe was sufficient to save a crossing after a closed-window response. A later successful assignment refresh could refresh the lease without checking that window.

## Watch out
Keep the scoped denial witness when queued rows are synchronized or a permit expires. A late denial for an older assignment generation must preserve the replacement grant. Web Locks are only for synchronization.
