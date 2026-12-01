# Timing Health

Select an event and open **Race Control → Timing Health**. Use the race and physical checkpoint selectors to scope the snapshot. Select a race before narrowing to a frozen occurrence. The exception list has separate decision and resolution filters, with server-side paging. Open adjudication to use the existing Race Control workflow.

## Sources and counting

The read-only endpoint `GET /api/v1/events/{eventId}/timing/operations/timing-health` uses the existing Race Control authorization and repeatable-read transaction. The response is not cacheable. Optional parameters are `raceId`, `checkpointId`, `occurrenceId` (requires race), `outcome`, `resolved`, `offset` (default 0) and `limit` (default 25, maximum 100). Decision and resolution filters apply to the exception page only. The response includes a server calculation time, filter options, scoped totals, physical-station activity and the matching exception page.

- Received counts persisted observations. Idempotent replay returns an existing receipt. A separate conflicting observation can contribute to both received and unresolved counts.
- Accepted observations have a latest Accepted decision. Accepted unique slots come from the current accepted timing projection. Neither metric counts distinct runners across occurrences.
- Current decisions use the highest revision. Ambiguous occurrence, slot conflict, sequence conflict and suspicious clock use the existing adjudication predicate. An invalidation or a previously actionable observation with a terminal current decision is counted as resolved. Accepted resolutions therefore contribute to both accepted observations and resolved exceptions.
- A resolved current occurrence takes precedence over a proposed occurrence. Ambiguous occurrences stay visible in race and checkpoint totals and do not enter a specific visit. Physical-station totals count observation records across selected races or occurrences. The same runner on repeat visits can contribute multiple records.
- Missing expected splits use the existing Race Operations inference from accepted evidence and remain separate from observation exceptions.

## Receipt and device limitations

The newest receipt identifies the stored observation, the server receipt timestamp and the client-supplied device ID. The device ID is last known from that receipt. It does not attest to hardware identity or connectivity. Latest recorded crossing uses recorded observation time including exceptions. Receipt delay subtracts the recorded timestamp from the corresponding receipt time and is unavailable for negative delays. A positive delay can include clock error, time in an offline queue and transport.

Checkpoint assignments and signed permits govern capture authorization. Neither records whether devices are currently online or whether the IndexedDB queue is empty. The server has no reported sync completion, queue snapshot, or client sync failure telemetry. The workspace makes no claims about those fields. There are no PWA protocol changes, new telemetry endpoints or schema migrations.

The workspace uses the same 15-second visible-page polling and bounded retry behavior as Race Control. Scope and account changes clear protected data and cancel obsolete requests. Transient same-scope failures retain the last authorized snapshot and mark it stale. Definitive access denial clears it.

## Local verification

Production Chromium used a real Development API and disposable MySQL. The synthetic event had 100 runners, two races and five frozen occurrences per race, including a shared repeated station. The rehearsal exercised offline checkpoint upload and receipt replay before opening Timing Health, reconciled station table counts to the API, retained the snapshot during connection loss, refreshed on recovery, and cleared it after an actual authorization denial. Desktop, tablet and mobile viewports fit the page width. These are viewport checks rather than physical-device acceptance.

The healthy poll interval measured 15.01 seconds. Three successful browser requests took 54.6–225.7 ms to first response byte, with a median of 79.1 ms on loopback. This small synthetic sample is not a production performance benchmark.

Local verification passed 167 backend tests with disposable MySQL, 77 web tests, 31 checkpoint PWA tests, 77 Linux deployment-safety tests and 84 Windows mock assertions. The API Release and both production frontend builds passed. The optional LiveDocker test was outside the run.

[Desktop](evidence/milestone-9-5/desktop.png) · [Tablet](evidence/milestone-9-5/tablet.png) · [Mobile](evidence/milestone-9-5/mobile.png)
