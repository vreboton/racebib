# Individual runner tracking

Open an event from **Events**, then choose **Race Control → Runner Tracking**. The read-only workspace uses the existing Race Control permissions. Timing Setup, Aid Stations, Runner Results, adjudication, and the audit views retain their original workflows.

## API and timing compatibility

The paginated operations list remains the source for runner summaries. An additive exact `bib` query preserves leading zeros and uses the existing event/bib index where the optimizer chooses it. The existing `search` parameter searches names and bibs as a substring. Race and official classification filters are applied before pagination, and the response now includes race filter options, event status, and wave display names. The API does not support server-side filtering by inferred progress. The workspace leaves that filter out to avoid misleading partial-page results.

The additive `GET /api/v1/events/{eventId}/timing/operations/runners/{registrationId}` uses the same authorization, a no-store response and repeatable-read snapshot. It returns one frozen registration with the existing progress projection, ordered calculated visits, cutoff basis, and unresolved counts at known occurrences or without a resolved occurrence. The stable registration ID distinguishes runners across races and names. Contact, address, birthdate and emergency data are absent. There is no migration or change to timing, classification or adjudication policy.

Accepted crossings, elapsed values and segment durations come from the existing timing calculator. Elapsed is measured at the last recorded crossing on the configured gun/net basis. No timer runs in the browser. The accepted finish crossing is shown separately from official classification. Frozen visit identity preserves repeated checkpoints. Mandatory missing splits come from the existing progress projection, while an unrecorded future occurrence stays ahead of recorded progress. An accepted crossing does not locate a runner now. Offline evidence may still be waiting on a device.

## Refresh and isolation

The workspace uses the existing visible-page polling lifecycle, 15-second healthy cadence and bounded retries. One cycle reads a bounded list and, when the selected registration still belongs to the returned page, reads just that runner's detail. Search waits 300 ms. Changing filters, pages, events or accounts clears the selection as appropriate and aborts obsolete requests. Detail responses must match the event, race and registration. A lifecycle mismatch between list and detail, or a detail classification that no longer matches the active filter, suppresses detail until the next coherent read. The detail timestamp is shown separately. Transient failures retain the last authorized result with a stale warning. Definitive denial or account change clears protected state.

## MySQL performance

The existing disposable integration fixture captures and explains actual EF SQL. Each sample uses the authenticated endpoint through ASP.NET TestServer on local MySQL 8.4, with five calls per case. Times are median / maximum in milliseconds.

| Runners | 25-row list | Exact bib | Name substring | One runner detail |
| ---: | ---: | ---: | ---: | ---: |
| 100 | 18.2 / 25.7 | 11.9 / 17.6 | 13.2 / 21.4 | 10.7 / 13.9 |
| 500 | 17.4 / 17.7 | 12.3 / 14.2 | 16.2 / 17.6 | 10.5 / 11.2 |
| 1,000 | 20.0 / 28.3 | 12.1 / 13.0 | 20.0 / 30.7 | 10.6 / 11.1 |

The list filters and pages in SQL before expanding accepted evidence for the page. Name substring can scan the scoped roster. The detail issue query uses the observation event/registration index, then resolves the latest decision by observation and revision. The captured plans contain synthetic data only and are retained in the local rehearsal evidence. These are loopback measurements rather than production latency guarantees.

## Production browser fixture

Use the local API, disposable MySQL and two production-built previews described in the [command center rehearsal](race-command-center.md). Run `node frontend/race-timing-web/rehearsal/runner-tracking.mjs` with synthetic credentials. The fixture creates a 100-runner event with two distances, five occurrences per race, and repeated shared checkpoints. It writes desktop, tablet and mobile screenshots and local performance evidence to `REHEARSAL_OUTPUT` or `m94-evidence`. Viewport emulation does not close any Milestone 8 physical field acceptance or deployment requirement.

Production Chromium reconciled accepted, offline, duplicate and corrected crossings. It also verified DNF, DQ and DNS recording, missing and future visits, search and pagination, event completion, network recovery and a real 403. The automatic list poll measured 15.02 seconds. Successful loopback requests measured 26.6 ms median / 89.5 ms maximum for lists (18 samples) and 18.7 / 20.6 ms for detail (five samples).

[Desktop](evidence/milestone-9-4/desktop.png) · [Tablet](evidence/milestone-9-4/tablet.png) · [Mobile](evidence/milestone-9-4/mobile.png)
