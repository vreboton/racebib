# Aid station monitoring

Open an event from **Events**, then choose **Race Control → Aid Stations**. Use the race, physical checkpoint, and race occurrence filters to narrow the view. Select a station name in the table to see every occurrence at that station within the selected race scope. The occurrence control can narrow the detail to one visit. Its progress bar shows accepted unique crossings divided by the frozen eligible count when those values form a valid ratio.

## Architecture and counting rules

The workspace reuses the authorized Milestone 9.1 operations snapshot and Milestone 9.2 polling lifecycle. Only the mounted Race Control summary view polls. The default interval is 15 seconds. Event, race, and account changes cancel obsolete requests. Station and occurrence filters use the authorized response already in memory. When idle, a selection change refreshes the same scope. If a request is already in progress, its response serves the new local selection.

The existing endpoint adds the physical checkpoint name and the frozen visit's distance and cutoff duration. These fields do not change counting, authentication, timing adjudication, or database schema. An unconfigured cutoff or absent accepted timestamp is unavailable. The configured cutoff is a duration from the frozen rules, not a time-of-day closure decision.

| Display | Existing operations field |
| --- | --- |
| Eligible | Frozen race-roster denominator |
| Accepted unique crossings | Unique accepted runners at this occurrence |
| Inferred incoming / outstanding | `stillExpected`, the existing outstanding inference |
| Known withdrawals | `withdrawnBefore`, based on official DNF or qualifying registration status |
| Missing splits | Mandatory splits missing behind accepted downstream progress or an official finish |
| Unresolved observations | Latest unresolved decisions tied to this occurrence |
| Latest accepted crossing | Latest source observed timestamp, formatted in the event time zone |

Incoming and outstanding describe one API cohort. The predecessor count is a different population and is not used to calculate a competing metric. The server accounts for waves, missing evidence, latest decisions and terminal classifications, and suppresses inferred arrivals after completion. Repeated visits stay separate and a duplicate upload returns the original receipt. Accepted counts can include the same runner on different visits. A station-wide distinct-person count would require a new contract and owner approval.

Zero incoming cannot establish station clearance. Missing records, unresolved decisions, unsynchronized evidence and unknown runner locations can still matter. The dashboard provides no station connectivity or local queue telemetry.

## Verification

The production browser fixture is `frontend/race-timing-web/rehearsal/aid-stations.mjs`. Reuse the loopback Development API, signed checkpoint build and disposable MySQL steps from the [command center rehearsal](race-command-center.md). Set the API, web and checkpoint origins, disposable credentials and optional Chromium executable. The fixture creates synthetic data and writes screenshots and request measurements to `REHEARSAL_OUTPUT` or `m93-evidence`. It does not exercise physical-device acceptance.

Production Chromium ran both production bundles with the real API and disposable MySQL 8.4. The 100-runner event had 30K and 60K races, five occurrences per race and shared repeated visits at Ridge Aid. The fixture reconciled displayed counts with the authorized API through accepted crossings, idempotent replay, offline PWA synchronization, DNF and DQ, missing splits, adjudication, completion, transient connection failure, and a real authorization denial. Desktop, tablet and mobile viewports had no page overflow.

Automatic polling measured 15.01 seconds. Fourteen successful operations requests through the loopback browser and proxy had 29.0 ms median and 68.5 ms maximum response time. The browser evidence is synthetic and does not close any Milestone 8 physical acceptance or deployment requirement.

[Desktop](evidence/milestone-9-3/desktop.png) · [Tablet](evidence/milestone-9-3/tablet.png) · [Mobile](evidence/milestone-9-3/mobile.png)
