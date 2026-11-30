# Live Race Command Center

Open an event, select **Race Control**, and open **Overview**. The dashboard uses the existing Race Control permission boundary. Timing Setup, Timing Exceptions, Runner Results and Audit History are still available from the same workspace.

## What the dashboard shows

All races uses the event totals from Milestone 9.1. The race and distance selector uses the same endpoint with a race ID. The API exposes race-level totals, with no subdivision of those totals by registration category. Registered and confirmed values come from current registrations. Timing values are unavailable before a timing roster is armed. Started and inferred on-course counts use accepted progress. Official finishers, DNS, DNF and DQ come from Race Control decisions. The progress bar divides official finishers by eligible starters and is unavailable when the denominator is zero. It does not combine overlapping populations.

The exception panel uses the API counts and opens existing adjudication. Suspicious-clock and ambiguous-occurrence observations are included in unresolved observations. The freshness timestamp comes from the operations API and is displayed in the event time zone. It describes the server snapshot and gives no information about station connectivity or local device queues.

## Refresh and isolation

The first visible entry refreshes immediately. Each cycle requests one operation snapshot. Its additive eventStatus field and the timing counts come from the same authorized MySQL transaction. The default cycle starts every 15 seconds when healthy, with one cycle in flight. Manual refresh resets the cadence. After transient failures, retries back off to 30 and then 60 seconds at the default cadence. A transient failure retains the most recent authorized snapshot and marks it stale. A snapshot also becomes stale after two intervals without a successful update.

Hidden tabs abort in-flight reads and stop requesting data. Returning to a visible tab initiates a new request. Navigation away, race changes, and identity changes abort obsolete work. The response scope must match the current event and race before publish. Authorization failures and session changes clear protected snapshots. The dashboard uses in-memory state and performs no timing writes.

## Production-browser rehearsal

The included `frontend/race-timing-web/rehearsal/command-center.mjs` fixture requires a disposable MySQL schema, a local Development API with seeded rehearsal credentials, both production-built browser clients served locally, and Playwright installed under `race-day-pwa`. Configure the disposable API signing key and checkpoint build public pin as documented in [Offline station permits](checkpoint-offline-permits.md). The script uses loopback origins, creates synthetic event records, and writes screenshots and a JSON measurement report to `REHEARSAL_OUTPUT` or `m92-evidence`.

Start the local API and production previews, set `REHEARSAL_PASSWORD` and optionally `REHEARSAL_BROWSER`, then run from the repository root:

```sh
node frontend/race-timing-web/rehearsal/command-center.mjs
```

A browser viewport rehearsal does not satisfy physical mobile acceptance. Milestone 8 deployment and field acceptance remain open.

## Acceptance evidence

Production web and checkpoint bundles ran in Chromium against the real local API and disposable MySQL 8.4. The 100-runner fixture used 30K and 60K races with shared physical checkpoints. It reconciled displayed counts with the operations API after an accepted crossing, a signed-permit offline capture that synced on reconnect, and a Race Control adjudication. It also verified event and keyboard race selection, connection loss and recovery, completion, organizer suspension returning a real HTTP 403, and layouts at 1440, 768, and 390 CSS pixels.

The automatic interval measured 14.93 seconds. Across 15 successful browser requests, the operations endpoint measured 28.7 ms median and 138.1 ms maximum on loopback, including browser and proxy overhead. Scope changes and explicit manual refreshes were included in the latency samples. No production performance claim is implied.

[Desktop](evidence/milestone-9-2/desktop.png) · [Tablet](evidence/milestone-9-2/tablet.png) · [Mobile](evidence/milestone-9-2/mobile.png)
