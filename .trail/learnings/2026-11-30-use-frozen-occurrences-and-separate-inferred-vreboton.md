---
title: Use frozen occurrences and separate inferred race progress from official results
author: Vreboton
date: 2026-11-30
branch: feature/milestone-9-1-race-operations
id: l-68c0be87
scope: repo
status: active
src: agent
touches:
  - ".github/workflows/build.yml"
  - backend/RaceTiming.Api.Tests/MySqlApiIntegrationTests.Timing.cs
  - backend/RaceTiming.Api/Controllers/TimingController.Results.cs
---

## Decided
Use frozen occurrence IDs by race and verified accepted timing slots for progress. Keep official classifications separate from inferred progress. Calculate missing mandatory splits behind later evidence and incoming from the immediately preceding occurrence only.

## Tried and ruled out
MySQL chose a global TimingDecisions scan for the first latest-exception join. Looking up the newest decision by each event-scoped observation lets MySQL use the decision primary key and leaves the page query scoped to its registrations.

## Watch out
Benchmark the SQL emitted by EF, not just equivalent SQL. Late arrivals and adjudication can move inferred progress without changing the latest official classification. Completed events retain historical crossings with active and incoming indicators zero.
