---
title: Retry transient Web Locks denial without bypassing capture locks
author: Vreboton
date: 2026-12-17
branch: feature/checkpoint-timing-ui
id: l-70b5e469
scope: repo
status: active
src: agent
touches:
  - race-day-pwa/src/checkpoint-station.js
  - race-day-pwa/rehearsal/browser-checks.mjs
  - race-day-pwa/test/operator.test.js
  - docs/development/checkpoint-offline.md
---

## Decided
After a Web Locks request fails, Sync now checks lock availability again. Uploads still require each observation's exclusive Web Lock and the latest IndexedDB revision.
## Tried and ruled out
Leaving the failure flag set blocked recovery for the lifetime of the tab. Allowing unlocked uploads would break cross-tab protection.
## Watch out
The Pixel 5 Chromium rehearsal injects one transient denial and verifies one acknowledged upload. It does not establish the cause of every Android report. When the browser has no Locks API at all, pending observations must stay local.
