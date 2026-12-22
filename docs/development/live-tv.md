# Live TV review and operations

Working copy on `feature/live-tv`, based on `f6ad6554436ebcc20635e80f3853dc5a829c1bf2`. The baseline SHA does not identify the uncommitted candidate. No merge, commit, push, migration of an existing database, or deployment has been authorized. The eventual target is only `racebib-external-test`. Milestone 9.6 remains on HOLD.

## Snapshot authorization and lifecycle changes

The authenticated, viewing-grant and public routes check access before using the shared timing cache. A generated or cached payload is only a candidate. The generation transaction and cache gate are released before publication. A waiter discards its old read view and starts authorization again.

Publication uses a fresh MySQL repeatable-read transaction. Its first statement takes a current `FOR SHARE` lock on the same Events primary key that lifecycle and configuration writes lock `FOR UPDATE`. The first consistent read after that lock is the authorization linearization point for a successful response. The lock serializes the event and profile checks with lifecycle writes. Organizer activation, membership, user state and session revocation are read from that new view as applicable. A grant must also remain present, unexpired and bound to the same event version. A changed configuration causes a fresh read. Public opt-out or event closure rejects the candidate before serialization.

The shared lock covers only the short publication check. It is released before sending bytes. A transition that commits first denies the stale candidate. A response authorized first can still arrive after the transition. Already transmitted information cannot be recalled. Offline displays discover revocation on reconnect. Unknown denials use a generic unavailable screen, and only private responses with an explicit event-status code identify a non-Live event.

The MySQL integration test `LiveTvRechecksAccessAtPublication` uses activity barriers for cold generation, warm publication and waiting readers. To measure interference inside the disposable MySQL test fixture, set `RACEBIB_TV_PROBE=1` and run `TimingPreservesRepeatedVisitsAndRebuildsAcceptedSlotsUnderConcurrentSubmissions` with detailed console logging. This short synthetic probe measures persisted observation submissions, including repeated visits, and does not qualify race capacity.

### Deferred acceptance and technical debt

- F-04 remains separate work to configure standalone frontend linting. Use existing type checks and production builds in the meantime.
- Confirm name readability at physical TV viewing distance and complete the 48-hour endurance test separately.

## Venue operation

An active Event Administrator or Race Director opens the event's **Live TV** tab. Save the configuration, preview the saved rotation and open the organizer display in a dedicated tab. Use F for full screen, Space for pause or resume and arrow keys for manual navigation. The five modes default to enabled, all active races, 20-second rotation, 15-second polling, dark theme, automatic rotation, highlights and priority notices. Editable intervals are 5–300 and 15–300 seconds respectively. Changing order or race selection takes effect on the next successful refresh.

Public viewing is off by default. Review names and all organizer-authored text before publishing. Public screens show approved display-name fields, bibs, division, category, event branding, results and notices. Contact checks reject some phone numbers and email addresses. They do not detect every form of personal information. RaceBib does not independently verify an organizer's approval of each public name.

Use the event's local time for a scheduled announcement. Leave start blank for immediate publication. Select No expiry intentionally or resolve a valid expiry after the start. Select an offset for ambiguous local times. An emergency always overrides rotation. The priority switch governs Important notices. An offline screen can expire a known deadline using its last synchronized clock. It cannot discover a new emergency, cancellation or revocation before reconnecting. A stale screen is labeled. Close the screen to remove visible data immediately.

### Access and session lifetime

- Organizer page `/tv/:id`. Opening it from the panel creates a blank same-origin tab, clears inherited session storage and removes the opener. The organizer authorizes a grant through a normal authenticated POST. Only the random grant is transferred to the new tab. A copied URL first requires sign-in. The inline preview continues to use the organizer's ordinary authenticated session.
- Public page `/public/events/:id/live-tv`. Anonymous GET `/api/v1/public/events/{eventId}/live-tv` requires explicit enablement, an eligible event and an active, unsuspended organizer. No credential is in either URL. The public projection never falls back to private runner names.
- Private API base `/api/v1/events/{eventId}/timing/live-tv`. GET and PUT manage settings. POST `/announcements` and PUT or DELETE `/announcements/{id}` manage audited notices. GET `/snapshot` requires management credentials.
- POST `/session` requires that same event authorization. A 256-bit random capability in per-tab session storage is accepted only as a TV authorization header by GET `/session/snapshot`. It never establishes a general API identity. Serve over HTTPS outside loopback. Treat the tab as sensitive. Same-origin scripts can access session storage.
- The grant lives in process memory with a fixed 12-hour deadline. No JWT lifetime extension, refresh token, database row, external service or PWA permit changes. Each request checks event, organizer, active account, active eligible membership, password-session version and issuing JWT revocation. Denied grants are discarded on failed state checks. Disablement or removal is observed on the next server check. The session cannot learn of disconnected changes immediately. Expiry, process restart or cache eviction requires a fresh authorized launch. Multiple API replicas would need affinity or a separately reviewed session design.
- Data responses use no-store. The timing cache is isolated by organizer, event, profile revision, event status and update time. Access rules and announcements are evaluated for every request. A cold-cache loser exits its repeatable-read transaction before waiting, then authenticates and reads anew. Timing can lag by up to the 10-second cache lifetime plus polling and transport delay.

## Source review

| Finding | Remediation and evidence |
|---|---|
| F-01 | `TvRanking.cs:6–17`, `TimingController.LiveTvSnapshot.cs:229–251` reuse OperationsProgress and TimingCalculator. Missing mandatory evidence, missing basis starts, invalid elapsed/chronology and excluded classifications cannot take provisional places. Current fingerprints control official labels. No classification, penalty or observation is rewritten. |
| F-02 | `ScheduleInput.vue:14–18,49–52` adds an optional resolution event. `LiveTvPanel.vue:73–84,115` separates no expiry from unresolved input. `TimingController.LiveTv.cs:77–82` validates ordering. Tests cover a DST gap, ambiguous time, offset selection, partial input, omission, reversed times, offline expiry and unpublishing. |
| F-03 | `TimingController.LiveTvSnapshot.cs:20–62`, `LiveTvPanel.vue:130`, `router/index.ts:39`, `services/liveTv.ts:44`. Grant scope, denial, logout, account disablement, password version, membership and organizer revocation tested. |
| F-04 | `useLiveTv.ts:93–157`, `services/liveTv.ts:106`. Startup delay 0–2.5 seconds, nominal 15-second polling after completion and retries distributed over 12–15, 24–30 and 48–60 seconds. One outstanding request per screen. The 20-second rotation clock runs separately. |
| F-05 | `TimingController.LiveTvSnapshot.cs:192–212,240–251`, `useLiveTv.ts:23`, `services/liveTv.ts:83`. At most 60 current finish decisions across selected races feed a decision-time cursor independently of each race's 20 newest crossings. Earlier acceptance evidence identifies replacements. The queue keeps the newest 30 keys, drops withdrawn entries and uses current values. During outages or excess bursts some spotlights are intentionally skipped. Reconnection, restart and race changes take a fresh baseline. Recorded results remain intact. |
| F-06 | `rehearsal/live-tv.mjs:243` and `rehearsal/live-tv-meter/` measure synthetic writes, polling waves, resource use and concurrent operations reads. See measurements below. |
| F-07 | `TimingController.LiveTvSnapshot.cs:64–87,105–126`. Striped gates coordinate cache fills, with no open transaction during blocking waits. Integration coverage exercises simultaneous event reads and warm-cache public revocation. |
| F-08 | `LiveTvPanel.vue:31,73`, `TimingController.LiveTv.cs:73`, `TimingController.LiveTvSnapshot.cs:131–145`. Privacy reminders, restricted projections, plain Vue text interpolation and contact checks. |
| F-09 | `live-tv.mjs:175`, `live-tv.css:56–65`. Canvas and individual content checks, long runner names, a 90-character title and a 360-character emergency message at 1280×720, 1920×1080 and 3840×2160. Physical viewing distance remains unverified. |
| F-10 | `services/liveTv.ts:83–104` retains 256 recent keys plus a monotone decision watermark. Notice keys are pruned to active revisions (up to 50). Teardown cancels timers, listeners and requests. Tests simulate 50,000 updates, corrections, withdrawal and queue bounds. |

Result order is provisional even when individual finish evidence is official. No on-course placement, penalty calculation, age-group ranking or GPS tracking is inferred. Branding uses existing names. Snapshot limits are 100 races, 500 visits, 500 starts, six board entries per division and four arrivals per visit.

## Regression inventory

| Suite | Before Live TV | Initial TV | Remediated |
|---|---:|---:|---:|
| Backend unit and non-MySQL | 128 | 128 | 136 |
| Disposable MySQL | 43 | 44 | 44 |
| Web | 91 | 98 | 105 |
| Checkpoint PWA | 49 | 49 | 49 |

Release build, EF model consistency, clean disposable migrations, web and PWA production builds and type checks, lint, browser smoke, offline restart, receipt replay and synchronization passed. Existing assertions remain in place. CI requires all 44 MySQL tests. The new checks include a corrected official result after cache refresh, cross-event/tenant isolation and session invalidation. A real Chromium run logged 64 successful TV responses over 962.931 seconds including reload after the 15-minute administrator JWT returned 401. A separate one-minute JWT run covered the popup and copied link for 103.228 seconds. The timing rehearsal independently verified a new acceptance with a crossing older than all 20 listed results. PWA interruption and replay were exercised separately.

## Schema and rollback

Migration `20261218021703_AddLiveTv` adds only LiveTvProfile and LiveTvAnnouncement. No remediation migration is required. The event key guarantees one profile. Both entities use optimistic revisions. Restrictive event and optional race foreign keys protect references. The API checks event/race consistency. Announcement indexes cover race and event/retirement/activity. Prior isolated restore and upgrade verified 33 to 35 tables with unchanged checksums on all 32 pre-existing business tables. Only migration history changed.

Before any approved external-test upgrade take and verify a fresh backup of that specific database and retain its exact images, Compose inputs, volumes, keys and configuration. Check schema compatibility before reverting images. Downgrading to AddOfflineStationPermitPolicy drops both TV tables. Export TV content and rehearse on a disposable restore before any authorized downgrade. No change to regular DevX, AWS, Cloudflare, checkpoint signing or browser storage is part of this update.

## Measurement protocol

Use only fresh, isolated, loopback-only stacks. Build the diagnostic Meter.csproj in Release outside the production image and mount the output read-only at /meter on the synthetic API with DOTNET_STARTUP_HOOKS=/meter/Meter.dll. The meter collects MySqlConnector counters and process memory every 200 ms. It has no production reference. Supply the same disposable rehearsal origins, credentials and Chromium as the browser fixture. For each fresh database named smoke, set TV_API_CONTAINER and TV_DB_CONTAINER to full disposable IDs, TV_RUNNERS to 100, 500 or 1000, TV_CLIENTS to 0, 1, 5, 10 or 20, and TV_STAGGER to 0 or 1. Run `node rehearsal/live-tv.mjs` from the web project with its sibling PWA Playwright dependencies installed. Omit TV_CLIENTS for the browser smoke. TV_VISUAL=1 enables the long name, TV_EXTENDED=1 the 16-minute run, and TV_EXTENDED=short the one-minute JWT fixture.

Each case uses two active races, four fixed device IDs sharing one synthetic marshal, 20 initial starters and three accepted slots per remaining runner. Writes are paced over 33 seconds. Reported throughput is accepted observations divided by actual wall time, not saturated server capacity. Operations runs every three seconds. Synchronized or distributed starts (0–2.5 seconds) issue 15-second polling waves with additional warm probes four seconds later when in range. The first wave follows a revision bump, later waves follow cache expiry. A cold wave includes followers of a shared fill. Warm and cold timing samples are fewer than ingestion samples. A single staggered TV has no relative offset. Tests shared the DevX host with other activity. Do not interpret single-run differences as statistical proof.

Ingestion and applicable Operations p95 targets are below 500 ms. Only the Operations overview route was exercised by this matrix. The broader Milestone 9.6 acceptance workload, all other routes, formal repetitions, the 48-hour endurance test and owner venue checks remain outstanding.

## Final matrix and interpretation

All 41,580 attempted timing writes were accepted across 27 fresh cases, with no rejected observations or request errors. The largest ingestion p95 was 62.4 ms and the largest measured overview p95 was 76.1 ms. Both stayed under the 500 ms gate for the sampled workload. At 1,000 runners, timing throughput was 89.11/s without TVs, 89.10/s with 20 simultaneous TVs and 89.12/s with staggered starts. Throughput was paced, so compare latency as well. At 100 runners, synchronized 20-TV ingestion p95 increased from 49.7 to 62.4 ms. The corresponding staggered result was 53.9 ms.

In an earlier 1,000-runner synchronized run, cold-wave p95 reached 743.7 ms. Adding the leading event key alone still measured 704.2 ms. MySQL showed 1,303,898 rows examined over four calls of the correlated existence check and a maximum of 602.7 ms. Paging 60 current slots before one grouped history query brought the final synchronized cold wave to 69.4 ms p95. The equivalent staggered wave measured 11.7 ms. In-use MySqlConnector connections peaked at 24 synchronized versus six staggered and five without TVs. Peak pending requests include short acquisitions. They do not establish pool exhaustion.

At 1,000 runners, peak sampled process RSS was 1,042 MiB with no TVs, 1,043 MiB synchronized and 1,046 MiB staggered at 20 TVs. In a separate diagnostic on the pre-grouping candidate, an idle test-only forced collection reduced the managed heap from 448 to 18 MiB. RSS remained about 1,050 MiB and GC-committed memory was about 755 MiB afterward. Most managed allocations were reclaimable. RSS includes retained runtime capacity and native memory. Do not size a 1 GiB production container from this result or infer absence of leaks. No forced collection runs in application code.

Timings are milliseconds. Distributions are p50/p95/p99. Rates use unrounded elapsed time. DB time aggregates all statements in the synthetic schema, including timing writes. CPU is a percentage of one core. RSS is the sampled peak and final five-second median in MiB. Pool is the high-water count of checked-out connections since process start. JSON bytes are the largest sampled serialized TV payload. Spread denotes staggered startup.

|Runners|TVs|Pattern|Attempts/accepted|Errors/rejections|Run ms|Accepted/s|Ingestion|Cold wave|Warm|Operations p95|CPU %|RSS peak/steady|Pool|DB ms|Bytes|
|---:|---:|---|---:|---:|---:|---:|---|---|---|---:|---:|---:|---:|---:|---:|
|100|0|base|240/240|0/0|32516|7.38|31.3/49.7/58.6|—|—|40.1|28|530/522|5|4479|0|
|100|1|sync|240/240|0/0|32522|7.38|36.8/62.1/65.7|46.9/50.9/50.9|17.7/21.3/21.3|58.5|32|539/529|6|5725|32213|
|100|1|spread|240/240|0/0|32511|7.38|42.2/61/63.6|48.3/51.2/51.2|8.6/9.3/9.3|56.1|34|537/528|6|5852|32234|
|100|5|sync|240/240|0/0|32523|7.38|35.5/61.2/63.3|29.6/51.3/51.3|7.5/23.6/23.6|55.7|29|541/531|8|5376|32232|
|100|5|spread|240/240|0/0|32524|7.38|27.7/59.6/65.2|16.6/23.8/23.8|6.4/13.2/13.2|41.9|27|546/535|6|4393|32227|
|100|10|sync|240/240|0/0|32494|7.39|29.9/54.1/61.9|28.9/67.5/67.7|8.1/9.8/10.6|74.8|30|555/545|14|4591|32210|
|100|10|spread|240/240|0/0|32535|7.38|35.2/60.7/67.9|13/44.5/52.1|9.2/16.9/17.5|52.5|32|545/535|6|5330|32226|
|100|20|sync|240/240|0/0|32508|7.38|38.2/62.4/78.3|32.6/68.4/74.2|12/44/47.9|76.1|35|572/558|22|6263|32224|
|100|20|spread|240/240|0/0|32489|7.39|30.3/53.9/61.2|10.7/20.1/47.5|9.1/16.8/17.9|51.6|30|562/548|5|4665|32226|
|500|0|base|1440/1440|0/0|32966|43.68|33.5/52.2/57.6|—|—|53.2|74|963/961|5|28491|0|
|500|1|sync|1440/1440|0/0|32981|43.66|33.7/53.3/57.4|42.9/47/47|4.9/13.5/13.5|53.6|76|960/959|6|28579|32237|
|500|1|spread|1440/1440|0/0|32997|43.64|33.2/51.5/56.7|23.5/34.7/34.7|5.4/5.5/5.5|52.1|73|960/960|6|28049|32230|
|500|5|sync|1440/1440|0/0|32956|43.69|31.6/51.3/55|25.2/40.5/40.5|5/6.7/6.7|46.3|72|957/957|8|27267|32233|
|500|5|spread|1440/1440|0/0|32941|43.71|29.2/50.7/55.1|11.6/28.8/28.8|5.3/15.6/15.6|45.3|69|965/965|6|25848|32226|
|500|10|sync|1440/1440|0/0|32977|43.67|36.2/53.2/56.2|40/51.3/51.7|5.8/7.6/7.8|59.4|78|957/955|14|30056|32237|
|500|10|spread|1440/1440|0/0|32980|43.66|32.6/50.1/54.8|7.5/32.2/32.8|7.8/15.7/19.9|51.6|78|955/955|6|27722|32233|
|500|20|sync|1440/1440|0/0|32963|43.69|29.9/50.4/57.2|41.3/66.8/71.1|23.2/30.5/33.4|63.3|75|922/921|22|26578|32225|
|500|20|spread|1440/1440|0/0|32952|43.7|32.6/51.9/56.3|6.8/19.5/42.9|8.6/15.8/20.9|48.2|75|956/955|6|28078|32217|
|1000|0|base|2940/2940|0/0|32992|89.11|18.9/32.6/39|—|—|52.5|90|1042/1042|5|35014|0|
|1000|1|sync|2940/2940|0/0|32979|89.15|19.3/32.3/38.5|36.9/53.2/53.2|4.1/8.3/8.3|54.5|88|1043/1043|6|35463|32232|
|1000|1|spread|2940/2940|0/0|32999|89.09|20.2/35.9/43.5|47.3/48.7/48.7|4.7/7.5/7.5|56.9|92|1045/1044|6|37963|32244|
|1000|5|sync|2940/2940|0/0|32980|89.15|21.1/39.5/45.5|51.5/61.7/61.7|4.5/22.5/22.5|58.4|97|981/981|10|40287|32234|
|1000|5|spread|2940/2940|0/0|32985|89.13|19.7/35/41.1|4.5/54.8/54.8|4.3/8/8|60|88|993/993|6|36840|32235|
|1000|10|sync|2940/2940|0/0|32980|89.14|20.1/35.2/40.9|37.4/62/62.6|6.6/9.4/9.5|56.3|91|1046/1046|13|37704|32222|
|1000|10|spread|2940/2940|0/0|32986|89.13|21/38/44.1|5.5/50.9/63.3|4.6/7.7/8.9|73|95|1047/1047|6|39877|32236|
|1000|20|sync|2940/2940|0/0|32996|89.1|20.5/36/41|59.7/69.4/72.7|14.5/18/19.9|66.1|102|1043/1042|24|39447|32231|
|1000|20|spread|2940/2940|0/0|32988|89.12|21.1/35.7/39.9|5.2/11.7/48.7|4.6/8/11.9|53.5|94|1046/1046|6|39404|32237|

## Final review notes

The final browser rehearsal passed at all three sizes. One unchanged PWA rehearsal timed out selecting the older pending row at `race-day-pwa/rehearsal/online.mjs:267`. Two fresh final reruns passed without changing that test or PWA source. The underlying cause of this isolated timeout was not established. Monitor it during owner testing.

The source-level recheck covered display-only eligibility, current evidence, replacement detection, authorization before cache use, transaction lifetime, retry scheduling, bounds, expiry and text rendering. No existing tests were removed or disabled. Trail still flags older changes to RaceConfigurationPanel.vue, RaceConfigurationPanel.test.ts and race-day-pwa/test/operator.test.js. All three are unchanged against this feature's base. The feature does not edit routes shared with retired categories or change the PWA's online authorization checks.

Proposed commit scope covers the Live TV API and UI, domain and EF changes, timing projection eligibility, session and scheduling integration, regression and browser tests, MySQL CI count, diagnostic-only meter, this report and the new Trail learning about bounded finish lookups. Keep unrelated roadmap edits, other learnings, historical workspaces, dumps, secrets and generated evidence outside the commit.

**PASS — Ready for owner-approved Live TV commit and Cloudflare-connected external-test Docker update.** The external hostname, actual deployed access revocation, private data exposure checks, existing-data smoke test and rollback readiness must be verified with the owner-approved update. Milestone 9.6 remains on HOLD.
