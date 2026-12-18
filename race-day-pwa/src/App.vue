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
              <div class="keypad" aria-label="Numeric keypad">
                <button v-for="digit in digits" :key="digit" type="button" @click="editBib(digit)">{{ digit }}</button>
                <button type="button" @click="editBib('clear')">Clear</button>
                <button type="button" @click="editBib('0')">0</button>
                <button type="button" aria-label="Backspace" @click="editBib('backspace')">⌫</button>
              </div>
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
          <h2>Device captures</h2>
          <p>All stations for this account · Pending and the last 30 synchronized records</p>
          <ul id="captures" aria-live="polite"></ul>
        </section>
      </div>
    </v-main>
  </v-app>
</template>

<script setup lang="ts">
import { onMounted, onUnmounted, useTemplateRef } from 'vue'
import { startCheckpoint } from './checkpoint-station.js'

const digits = ['1', '2', '3', '4', '5', '6', '7', '8', '9']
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

function editBib(action: string) {
  const input = bib.value
  if (!input) return
  const start = input.selectionStart ?? input.value.length
  const end = input.selectionEnd ?? start
  if (action === 'clear') input.value = ''
  else if (action === 'backspace') {
    const from = start === end ? Math.max(0, start - 1) : start
    input.setRangeText('', from, end, 'end')
  } else if (input.value.length - (end - start) < input.maxLength) input.setRangeText(action, start, end, 'end')
  if (window.matchMedia('(pointer: fine)').matches) input.focus()
}
</script>
