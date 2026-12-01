# Race Operations read models

Milestone 9.1 adds read-only API endpoints for Race Directors and other roles already authorized to use Race Control. Both endpoints use the existing active-account, enabled-organizer, and event permission checks and run in a consistent MySQL snapshot. Responses are marked no-store and include a server-generated UTC calculation time.

## API

Base path: `/api/v1/events/{eventId}/timing`

| Endpoint | Query parameters | Response |
| --- | --- | --- |
| `GET /operations` | Optional `raceId` | Event status, totals for the selected scope, per-race totals and checkpoint occurrences, and timing exceptions |
| `GET /operations/runners` | Optional `raceId`, `waveId`, official `status`, and `search`. `offset` defaults to 0 and `limit` defaults to 25 (maximum 100) | Total after filters and a stable page ordered by race name, race ID, frozen bib, and registration ID |

The runner endpoint returns frozen bib and wave ID, operational display name, race, official classification and current registration status, latest accepted progress by route order, next expected occurrence, gun and individual start times, elapsed time at the latest accepted crossing using the configured gun/net basis, accepted finish time where available, missing occurrence IDs, and the count of unresolved observations. Search is a MySQL-collation substring match against bib or name, capped at 100 characters. A missing crossing or unavailable time is represented by null. A race outside the event returns 404. Private contact and payment fields are absent.

For the individual history endpoint and additive runner-list fields, see [Individual runner tracking](runner-tracking.md). For observation decisions and receipt activity, see [Timing Health](timing-health.md).

## Counting rules

- Registered and confirmed counts use current registration rows. Pending, waitlisted, cancelled, and historical status counts describe these same rows. Eligible starters use the arming-time frozen roster. Unarmed races can have registrations but have no frozen eligible starters or operational checkpoint occurrences.
- Started means the runner has an accepted crossing, including a downstream crossing when a start mat reading is missing. This establishes operational progress without inventing an individual start timestamp. Official finishers, DNS, DNF and DQ use the latest Race Control classification. A recorded finish and an official finish are separate counts. Active is an inference from accepted progress, pending official classification, no accepted finish and no known withdrawal or exclusion.
- Checkpoints are keyed by race and frozen occurrence. Shared physical stations and repeat visits keep distinct counters. Eligible runners are the frozen race roster. Accepted runners are unique per occurrence and come from the same validated evidence used for results. The latest time is the maximum accepted observation time.
- The preceding checkpoint count uses the immediately preceding accepted occurrence. At the first occurrence it uses the runner's applicable declared wave or race gun once that time has passed. Still expected restricts that cohort to runners without accepted evidence at or beyond the target, an official finish, or a recorded withdrawal or exclusion. A missing earlier split after later accepted progress does not show the runner as incoming to the earlier checkpoint. The runner's next expected occurrence follows the highest accepted route sequence. Active, incoming, and next-expected indicators apply only while the event is Live. Accepted crossings and classifications remain visible after completion.
- Official DNS, DNF and DQ, and cancellations or historical equivalent statuses when official classification is pending, keep runners out of the incoming count. Withdrawn counts use DNF and cancelled evidence for runners who did not reach the occurrence and have no accepted crossing beyond it. Excluded includes DNS and DQ as well. The read model does not infer DNS or DNF from missing evidence.
- Missing expected splits are missing mandatory occurrences behind accepted downstream progress or an official finish. Observation exceptions use only the latest decision. Invalidated is reported as rejected. Ambiguous, slot conflict, sequence conflict and suspicious clock are unresolved. Occurrence-level exception counts use identified occurrences. Ambiguous observations without a resolved occurrence remain visible at event, race and runner level.
- Corrections and late synchronization appear on the next read from the authoritative tables. Read models perform no writes. They make no predictive arrival, device connection or unsynchronized queue claims.

Each checkpoint entry also exposes its physical station name, frozen distance from the start, and nullable frozen cutoff duration. These fields are descriptive and do not change occurrence counting.

## Database design

Read models reuse the existing Race Control authorization and calculation pipeline, with set-based reads across races. Each summary uses a fixed set of event-scoped queries. Registration and exception counts are grouped in MySQL. The summary materializes frozen roster rows and accepted evidence, then tallies the calculated visits in time proportional to the number of frozen runner-occurrence pairs. Runner pages apply filters and the page limit in SQL before loading accepted evidence. Both use the existing accepted-slot, observation, decision and frozen-roster indexes. No migration is required. See the synthetic integration fixture for measured query-plan evidence.

## Performance verification

The repeatable MySQL integration benchmark uses two race distances and three occurrences per race, all sharing one physical checkpoint. Each stage warms both endpoints and times five sequential reads through ASP.NET TestServer against local MySQL 8.4. It captures the actual EF SQL and runs MySQL EXPLAIN ANALYZE for accepted evidence and exception queries.

| Frozen runners | Event summary median / max | 25-runner page median / max |
| ---: | ---: | ---: |
| 100 | 22.1 / 24.0 ms | 21.1 / 36.7 ms |
| 500 | 37.0 / 43.0 ms | 22.3 / 22.6 ms |
| 1,000 | 55.4 / 74.4 ms | 24.2 / 26.2 ms |

At 1,000 runners, the summary accepted-evidence query returned 1,999 rows in about 6.7 ms at the top join, using the existing event/race/occurrence index and primary-key lookups. The page returned 49 accepted slots in about 0.4 ms at the top join. The summary exception plan completed in about 13.2 ms. It used the observation index's event prefix and indexed latest-decision lookups, avoiding the global decision-table scan seen in the first plan. The page exception query scopes the observation lookup to the paged registrations. These timings are local synthetic measurements with a sequential client and a clean timing history in the benchmark. Replay, late capture and exceptions are exercised in separate integration scenarios.
