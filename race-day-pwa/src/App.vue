<template>
  <v-app>
    <v-main>
      <div class="station-shell">
        <header><small>RACEBIB</small><h1>Checkpoint Timing</h1></header>
        <p id="shell-status" role="status"></p>
        <p id="notice" role="status" hidden></p>
        <form id="login">
          <label for="email">Account email</label><input id="email" type="email" autocomplete="username" required>
          <label for="password">Password</label><input id="password" type="password" autocomplete="current-password" required>
          <label><input id="remember" type="checkbox"> Remember me for 30 days</label>
          <button type="submit">Sign in</button>
        </form>
        <section id="station" hidden>
          <button id="settings" type="button" aria-label="Checkpoint setup" aria-haspopup="dialog" aria-controls="setup">
            <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
              <path d="M10 2h4l.6 2.7 2 .9 2.4-1.4 2.8 3-1.5 2.3.8 2 2 .5v3l-2.6.5-.9 1.6.9 2.2-2.9 2.2-2.2-1.5-1.5.5-.6 2h-3l-.7-2.3-1.8-.8-2.2 1.1L3 18l1.3-2.4-.8-1.8L1 13v-3l2.7-.7.9-1.9-1-2.2 2.8-2 2.1 1.4 1-.4Z"/>
              <circle cx="12" cy="12" r="3.5"/>
            </svg>
          </button>
          <dialog id="setup" aria-labelledby="setup-title">
            <div class="actions">
              <h2 id="setup-title">Checkpoint setup</h2>
              <button id="done" type="button">Done</button>
            </div>
            <p id="setup-notice" role="status" class="warning" hidden></p>
            <h3>Server connection</h3>
            <p id="server"></p>
            <p id="assignment-freshness"></p>
            <button type="button" id="refresh">Check connection and assignments</button>
            <h3>Station assignment</h3>
            <label for="assigned-event">Assigned Event</label><select id="assigned-event"></select>
            <label for="assigned-checkpoint">Assigned Checkpoint</label><select id="assigned-checkpoint" disabled></select>
            <p>Saved crossings stay with their original event and checkpoint.</p>
            <h3>Offline permit</h3>
            <p id="permit-status" role="status"></p>
            <button id="offline-permit" type="button">Get offline permit</button>
            <p id="storage-status" role="status"></p>
            <button type="button" id="logout">Sign out</button>
          </dialog>
          <p id="signin-required" hidden><button type="button" id="reauthenticate">Sign in to sync</button></p>
          <div class="station-info">
            <p id="event-name"></p>
            <h2 id="checkpoint-name"></h2>
            <div class="badges"><span id="connection"></span><span id="permit-badge"></span></div>
            <p id="station-time"></p>
            <p id="clock" role="status"></p>
            <p id="single-cutoff" hidden></p>
            <details id="cutoff-panel" hidden>
              <summary id="cutoff-summary"></summary>
              <div id="cutoff-list"></div>
            </details>
          </div>
          <p id="sync-compatibility" class="warning" role="status" hidden>
            Web Locks is unavailable. Captures can still be saved on this device.
            Pending observations cannot synchronize until Web Locks is available in this same browser profile.
            Restore support and try Sync now or reload. Keep this profile and its site data.
          </p>
          <div class="timing-grid">
            <form id="capture">
              <div class="entry">
                <div class="bib-label">
                  <label for="bib">Runner bib</label>
                  <button id="keyboard-mode" type="button" aria-controls="bib" @click="switchKeyboard">Use text keyboard</button>
                </div>
                <input id="bib" ref="bib" type="text" inputmode="numeric" enterkeyhint="done"
                  autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false"
                  maxlength="32" aria-describedby="bib-hint" @keydown.enter="ignoreRepeat">
                <p id="bib-hint">Press Enter or Done, or tap Record crossing.</p>
              </div>
              <button id="capture-button" class="record" type="submit" @mousedown.prevent>Record crossing</button>
            </form>
            <section class="summary" aria-label="Device captures">
              <h2>Latest capture</h2>
              <p id="latest" aria-live="polite"></p>
              <dl class="counts">
                <div><dt>Total</dt><dd id="total-count">0</dd></div>
                <div><dt>Synced</dt><dd id="synced-count">0</dd></div>
                <div><dt>Pending</dt><dd id="pending-count">0</dd></div>
              </dl>
              <button id="sync-now" type="button">Sync now</button>
              <p id="sync-status" role="status"></p>
              <p id="queue-summary" role="status"></p>
            </section>
          </div>
          <div class="history-heading">
            <h2>Device captures</h2>
            <button id="view-captures" type="button" aria-haspopup="dialog" aria-controls="history">View All Captures</button>
          </div>
          <p>Latest 20 · All stations for this account</p>
          <ul id="captures" class="capture-list" aria-live="polite"></ul>
          <dialog id="history" aria-labelledby="history-title">
            <div class="history-heading">
              <h2 id="history-title">All device captures</h2>
              <button id="close-history" type="button">Close</button>
            </div>
            <div class="history-filters">
              <label>Search captures
                <input id="history-search" type="search" autocomplete="off" placeholder="Bib, event or station" />
              </label>
              <label>Status
                <select id="history-status">
                  <option value="">All statuses</option>
                  <option value="pending">Pending</option>
                  <option value="synced">Synchronized</option>
                  <option value="attention">Needs attention</option>
                  <option>Retry needed</option>
                  <option>Choose visit</option>
                  <option>Rejected</option>
                </select>
              </label>
              <label>Sort by
                <select id="history-sort">
                  <option value="newest">Newest first</option>
                  <option value="oldest">Oldest first</option>
                  <option value="bib">Bib number</option>
                </select>
              </label>
            </div>
            <nav class="history-pages" aria-label="Capture pages">
              <button id="history-prev" type="button">Previous</button>
              <span id="history-range" role="status"></span>
              <button id="history-next" type="button">Next</button>
            </nav>
            <ul id="history-list" class="capture-list"></ul>
          </dialog>
        </section>
      </div>
    </v-main>
  </v-app>
</template>

<script setup lang="ts">
import { onMounted, onUnmounted, useTemplateRef } from 'vue'
import { startCheckpoint } from './checkpoint-station.js'

const bib = useTemplateRef<HTMLInputElement>('bib')
let stop: (() => void) | undefined
onMounted(() => { stop = startCheckpoint() })
onUnmounted(() => stop?.())

function switchKeyboard(event: MouseEvent) {
  const input = bib.value
  const button = event.currentTarget
  if (!input || !(button instanceof HTMLButtonElement)) return
  const numeric = input.inputMode !== 'numeric'
  const start = input.selectionStart
  const end = input.selectionEnd
  // Reopen the keyboard during the user gesture so the new layout takes effect.
  input.blur()
  input.inputMode = numeric ? 'numeric' : 'text'
  button.textContent = numeric ? 'Use text keyboard' : 'Use numeric keyboard'
  input.focus()
  input.setSelectionRange(start, end)
}

function ignoreRepeat(event: KeyboardEvent) {
  if (event.repeat && !event.isComposing) event.preventDefault()
}
</script>
