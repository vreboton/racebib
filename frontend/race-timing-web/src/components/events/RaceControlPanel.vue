<template>
  <div class="mt-4">
    <div class="d-flex align-center justify-space-between flex-wrap ga-2">
      <h2 class="text-h6">Race Control</h2>
      <v-btn v-if="!summaryView" variant="outlined" prepend-icon="mdi-refresh" :disabled="loading" @click="refresh">Refresh</v-btn>
    </div>
    <v-tabs v-model="tab" aria-label="Race Control" class="d-none d-sm-flex">
      <v-tab v-for="view in views" :key="view.value" :value="view.value">{{ view.title }}</v-tab>
    </v-tabs>
    <v-select v-model="tab" :items="views" label="Race Control view" density="compact"
      variant="outlined" hide-details class="d-sm-none mt-3" />
    <RaceOperationsOverview v-if="tab === 'overview'" :event-id="eventId" :zone="zone"
      @review-exceptions="tab = 'exceptions'" />
    <AidStationMonitor v-else-if="tab === 'stations'" :event-id="eventId" :zone="zone" />
    <RunnerTracking v-else-if="tab === 'tracking'" :event-id="eventId" :zone="zone" />
    <TimingHealth v-else-if="tab === 'health'" :event-id="eventId" :zone="zone" @review-exceptions="openAdjudication" />
    <v-alert v-else-if="error" type="error" variant="tonal" class="mt-4" role="alert">{{ error }}</v-alert>
    <v-progress-linear v-else-if="loading && !(tab === 'runners' && runners.length)" indeterminate class="mt-4" aria-label="Loading Race Control" />
    <template v-else-if="overview || tab === 'runners'">
      <TimingSetupPanel v-if="tab === 'setup'" :key="eventId" :event-id="eventId" :zone="zone" />
      <section v-else-if="tab === 'runners' && available" ref="resultsSection" aria-label="Runner Results" class="result-section mt-4">
        <div class="d-flex align-center justify-space-between flex-wrap ga-2 mb-3">
          <h3 class="text-h6">Runner Results</h3>
          <v-btn variant="outlined" prepend-icon="mdi-download" :loading="downloading" :disabled="!editable || loading || !matches.length" @click="download">Download CSV</v-btn>
        </div>
        <v-alert v-if="downloadError" type="error" role="alert" density="compact">{{ downloadError }}</v-alert>
        <div class="filters mb-3">
          <v-text-field v-model="search" placeholder="Runner name or bib" aria-label="Runner name or bib" clearable
            density="compact" variant="outlined" hide-details prepend-inner-icon="mdi-magnify" />
          <v-select v-model="raceFilter" label="Race / distance" :items="raceOptions" density="compact" variant="outlined" hide-details />
          <v-select v-model="classFilter" label="Official classification" :items="filterOptions" density="compact" variant="outlined" hide-details />
        </div>
        <v-table fixed-header density="compact" class="results">
          <thead><tr>
            <th v-for="[title, key] in displayColumns" :key="key" :class="key" :aria-sort="sortKey !== key ? 'none' : descending ? 'descending' : 'ascending'">
              <button type="button" :aria-label="title" @click="sort(key)">{{ headings[key] ?? title }} {{ sortKey === key ? descending ? '↓' : '↑' : '' }}</button>
            </th>
            <th class="action">Action</th>
          </tr></thead>
          <tbody>
            <tr v-if="!matches.length"><td colspan="14">No matching runners.</td></tr>
            <template v-for="row in matches.slice(start, start + pageSize)" :key="row.timing.registrationId">
              <tr>
                <td v-for="[, key] in displayColumns" :key="key" :class="key">{{ cell(row, key) }}</td>
                <td class="action"><v-btn icon="mdi-dots-horizontal" size="small" variant="text" :disabled="!editable || loading || row.awaitingRoster"
                  :aria-label="'Change official classification for bib ' + row.timing.bibNumber + ' in ' + row.raceName"
                  @click="openClassification(row, $event)" /></td>
              </tr>
              <tr><td colspan="14">
                <details>
                  <summary v-if="row.awaitingRoster">Pending · Not on the armed timing roster</summary>
                  <summary v-else><span class="compact-only">Result details · </span>Ordered checkpoint splits {{ row.needsReview || row.bibConflict || warnings(row).length ? ' · Review warnings' : '' }}</summary>
                  <dl class="compact-only">
                    <template v-for="[title, key] in secondary" :key="key">
                      <dt><button type="button" @click="sort(key)" :aria-label="'Sort by ' + title">{{ title }} ↕</button></dt>
                      <dd>{{ cell(row, key) || '—' }}</dd>
                    </template>
                  </dl>
                  <template v-if="!row.awaitingRoster">
                    <p v-if="row.needsReview" class="text-warning">Supporting evidence changed. Review this classification.</p>
                    <p v-if="row.bibConflict" class="text-error">Reconcile the bib ownership before classifying as Finished.</p>
                    <p v-if="warnings(row).length">{{ warnings(row).join(' · ') }}</p>
                    <p>Race cutoff · {{ runnerCutoff(row.timing.raceCutoff?.limitSeconds, row.timing.cutoffBasis, row.timing, zone) }}</p>
                    <p>Provisional finish · Gun {{ elapsed(row.timing.provisionalFinish?.gunElapsedMicroseconds) }}
                      · Net {{ elapsed(row.timing.provisionalFinish?.netElapsedMicroseconds) }}</p>
                      <v-table density="compact">
                        <thead><tr><th>Visit</th><th>Crossing ({{ zone }})</th><th>Gun</th><th>Net</th><th>Segment</th><th>Evidence</th></tr></thead>
                        <tbody><tr v-for="visit in row.timing.visits" :key="visit.occurrenceId">
                          <td>{{ visit.sequence }} · {{ visit.name }}</td><td><time v-if="visit.crossingAtUtc" :datetime="visit.crossingAtUtc" :title="visit.crossingAtUtc">{{ formatEventTime(visit.crossingAtUtc, zone, 'second') }}</time><template v-else>Missing</template></td>
                          <td>{{ elapsed(visit.gunElapsedMicroseconds) }}</td><td>{{ elapsed(visit.netElapsedMicroseconds) }}</td>
                          <td>{{ elapsed(visit.segmentMicroseconds) }}</td>
                          <td>{{ visit.flags.map(label).join(', ') }} {{ visit.cutoff ? label(visit.cutoff.status) : '' }}
                            {{ runnerCutoff(visit.cutoff?.limitSeconds, row.timing.cutoffBasis, row.timing, zone) }}
                            <v-btn v-if="visit.observationId" size="small" variant="text" @click="openResolution(visit.observationId)">Review</v-btn>
                          </td>
                        </tr></tbody>
                      </v-table>
                  </template>
                </details>
              </td></tr>
            </template>
          </tbody>
        </v-table>
        <div class="d-flex align-center justify-space-between flex-wrap mt-2">
          <span aria-live="polite">{{ matches.length }} of {{ runners.length }} runners</span>
          <v-pagination v-model="page" :length="pages" :total-visible="5" density="compact" />
        </div>
      </section>
      <template v-else-if="tab !== 'runners'">
        <v-select v-if="tab === 'exceptions'" v-model="kind" :items="exceptionKinds" label="Exception view" class="mt-4" />
        <v-select v-if="tab === 'audit'" v-model="auditKind" :items="auditKinds" label="Decision type" class="mt-4" />
        <v-select v-if="showRunners" v-model="raceId" :items="overview?.races" item-title="name" item-value="raceId"
          label="Race" class="mt-4" />
        <p v-if="tab === 'exceptions' && kind === 'calculation'" class="mb-3">
          Warnings reflect the current evidence for this roster page and may clear as the race progresses.
        </p>
        <p v-if="!visibleCount" class="mt-3">{{ emptyMessage }}</p>
        <v-list v-else-if="!showRunners" density="comfortable">
          <v-list-item v-for="row in evidence" :key="`${row.observationId ?? row.registrationId}-${row.revision ?? 0}`">
            <v-list-item-title>Bib {{ row.bibNumber }} · {{ label(row.outcome ?? row.classification ?? 'Bib ownership conflict') }}</v-list-item-title>
            <v-list-item-subtitle v-if="row.decidedAtUtc || row.receivedAtUtc">{{ formatEventTime(row.decidedAtUtc ?? row.receivedAtUtc, zone, 'second') }}</v-list-item-subtitle>
            <p v-if="row.diagnostic" class="text-body-2">{{ describeDiagnostic(row.diagnostic) }}</p>
            <p v-if="row.reason" class="text-body-2">
              {{ row.previousClassification ? label(row.previousClassification) + ' → ' : '' }}{{ label(row.classification ?? '') }}
              · {{ row.actorUserId }} · {{ row.reason }}
            </p>
            <template v-if="row.observationId" #append>
              <v-btn variant="text" @click="openResolution(row.observationId)">Review</v-btn>
            </template>
          </v-list-item>
        </v-list>
        <v-card v-for="row in visibleRunners" :key="row.timing.registrationId" variant="outlined" class="mb-3">
          <v-card-title class="text-subtitle-1">Bib {{ row.timing.bibNumber }} · {{ label(row.classification) }}</v-card-title>
          <v-card-text>
            <p v-if="row.needsReview" class="text-warning">Supporting evidence changed. Review this classification.</p>
            <p v-if="row.bibConflict" class="text-error">Reconcile the bib ownership before classifying as Finished.</p>
            <p v-if="warnings(row).length">{{ warnings(row).join(' · ') }}</p>
            <p>Race cutoff · {{ runnerCutoff(row.timing.raceCutoff?.limitSeconds, row.timing.cutoffBasis, row.timing, zone) }}</p>
            <p>Provisional finish · Gun {{ elapsed(row.timing.provisionalFinish?.gunElapsedMicroseconds) }}
              · Net {{ elapsed(row.timing.provisionalFinish?.netElapsedMicroseconds) }}</p>
          </v-card-text>
        </v-card>
        <div v-if="total > pageSize" class="d-flex align-center ga-3 mt-3">
          <v-btn :disabled="offset === 0" variant="outlined" @click="offset -= pageSize">Previous</v-btn>
          <span>{{ offset + 1 }}–{{ Math.min(offset + pageSize, total) }} of {{ total }}{{ showRunners ? ' runners' : '' }}</span>
          <v-btn :disabled="offset + pageSize >= total" variant="outlined" @click="offset += pageSize">Next</v-btn>
        </div>
      </template>
    </template>

    <v-dialog v-model="dialog" @after-leave="restoreFocus" max-width="680" :persistent="saving">
      <v-card :class="{ classification: mode === 'classification' }">
        <v-card-title>{{ mode === 'evidence' ? 'Review timing evidence' : 'Change Official classification' }}</v-card-title>
        <v-card-text>
          <v-alert v-if="actionError" type="error" variant="tonal" class="mb-3">{{ actionError }}</v-alert>
          <v-progress-linear v-if="detailLoading" indeterminate aria-label="Loading evidence" />
          <template v-if="resolution">
            <p>Bib {{ resolution.bibNumber }} · Observed {{ formatEventTime(resolution.observedAtUtc, zone, 'second') }} ({{ resolution.observedAtUtc }})</p>
            <p>Server received {{ formatEventTime(resolution.receivedAtUtc, zone, 'second') }} ({{ resolution.receivedAtUtc }})</p>
            <v-alert v-if="resolution.diagnostic" type="warning" variant="tonal" class="mb-2">
              {{ describeDiagnostic(resolution.diagnostic) }}
            </v-alert>
            <p class="mb-2">{{ resolution.acceptedOccurrenceId ? 'Accepted slot · ' + (resolution.choices.find(visit => visit.occurrenceId === resolution?.acceptedOccurrenceId)?.name ?? resolution.acceptedOccurrenceId) : 'This observation has no accepted slot.' }}</p>
            <ul class="ps-5 mb-3"><li v-for="decision in resolution.decisions" :key="decision.revision">
              Revision {{ decision.revision }} · {{ label(decision.outcome) }} · {{ formatEventTime(decision.decidedAtUtc, zone, 'second') }}
              · {{ decision.actorUserId }} · {{ decision.reason }}
            </li></ul>
            <v-select v-model="proposedAction" :items="resolutionChoices" label="Proposed action" />
            <p class="mb-3">{{ effect }}</p>
            <p v-if="choice?.currentObservationId && choice.currentObservationId !== resolution.id" class="mb-3">
              The slot currently contains observation {{ choice.currentObservationId }}.
              <v-btn variant="text" size="small" @click="openResolution(choice.currentObservationId)">Review occupied slot</v-btn>
            </p>
          </template>
          <template v-if="selectedRunner">
            <p class="mb-3">Bib {{ selectedRunner.timing.bibNumber }} · Current {{ label(selectedRunner.classification) }}</p>
            <p>{{ selectedRunner.runnerName }} · {{ selectedRunner.raceName }}</p>
            <p>Recorded elapsed time · {{ measuredDuration(selectedRunner.recorded) || '—' }}</p>
            <fieldset class="border-0 my-3">
              <legend>Time penalty</legend>
              <div class="penalty-fields mt-2">
                <v-text-field v-for="(unit, index) in ['Hours', 'Minutes', 'Seconds']" :key="unit" v-model="parts[index]"
                  :label="unit" inputmode="numeric" density="compact" variant="outlined" hide-details :disabled="saving" />
              </div>
              <p v-if="seconds === null" role="alert" class="text-error">Enter whole hours and 0–59 minutes and seconds, up to 2147483647 seconds total.</p>
            </fieldset>
            <p class="mb-3" aria-live="polite">Official elapsed time · {{ preview || '—' }}</p>
            <v-select v-model="classification" :items="classificationOptions" label="Official classification" />
          </template>
          <v-textarea v-if="resolution || selectedRunner" v-model="reason" label="Decision reason"
            maxlength="300" counter rows="2" :disabled="saving" />
        </v-card-text>
        <v-card-actions>
          <v-btn variant="text" :disabled="saving" @click="dialog = false">Close</v-btn>
          <v-spacer />
          <v-btn v-if="stale" variant="outlined" :disabled="saving" @click="reloadDecision">Reload current decision</v-btn>
          <v-btn color="primary" variant="flat" :loading="saving" :disabled="!canSave" @click="save">Confirm decision</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
    <v-snackbar v-model="saved" color="success">Decision recorded.</v-snackbar>
  </div>
</template>

<script setup lang="ts">
import { measuredDuration, runnerCutoff } from '../../services/cutoff'
import { formatEventTime } from '../../services/eventTime'
import type { CaptureDiagnostic } from '../../services/raceControl'
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { isAxiosError } from 'axios'
import { getApiError } from '../../services/events'
import { raceControlApi } from '../../services/raceControl'
import TimingSetupPanel from './TimingSetupPanel.vue'
import RaceOperationsOverview from './RaceOperationsOverview.vue'
import AidStationMonitor from './AidStationMonitor.vue'
import TimingHealth from './TimingHealth.vue'
import RunnerTracking from './RunnerTracking.vue'
import type { EvidenceRow, Overview, Resolution, RunnerRow } from '../../services/raceControl'

import type { EventStatus } from '../../services/events'
import { resultsVisible, cell, columns, matching, duration, penalty, resultsCsv, filename, type ResultKey } from '../../services/runnerResults'

// CSV keeps its stable schema regardless of the screen layout.
const headings: Partial<Record<ResultKey, string>> = {
  bib: 'Bib', runnerName: 'Runner', classification: 'Status', overallRank: 'Overall',
  ageGroupRank: 'Age rank', raceName: 'Race', recorded: 'Recorded time', penaltySeconds: 'Penalty', official: 'Official time',
}
const primary = ['bib', 'runnerName', 'classification']
const secondary = columns.filter(([, key]) => !primary.includes(key))
const displayColumns = [...columns.filter(([, key]) => primary.includes(key)), ...secondary]
const props = withDefaults(defineProps<{ eventId: string; zone?: string; status?: EventStatus; slug?: string }>(), { zone: 'UTC' })
const tab = ref('overview')
const summaryView = computed(() => tab.value === 'overview' || tab.value === 'stations' || tab.value === 'tracking' || tab.value === 'health')
const available = computed(() => resultsVisible(props.eventId, props.status))
const editable = computed(() => available.value && (props.status === 'Live' || props.status === 'Completed'))
const views = computed(() => [
  { value: 'overview', title: 'Overview' }, { value: 'stations', title: 'Aid Stations' }, { value: 'tracking', title: 'Runner Tracking' }, { value: 'health', title: 'Timing Health' }, { value: 'setup', title: 'Timing Control' },
  { value: 'exceptions', title: 'Timing Exceptions' }, { value: 'runners', title: 'Runner Results' },
  { value: 'audit', title: 'Audit History' },
].filter(view => view.value !== 'runners' || available.value))
const kind = ref('evidence')
const auditKind = ref('classification')
const raceId = ref('')
const overview = ref<Overview>()
const loading = ref(false)
const error = ref('')
const evidence = ref<EvidenceRow[]>([])
const runners = ref<RunnerRow[]>([])
const total = ref(0)
const offset = ref(0)
const pageSize = 25
let request = 0

const search = ref('')
const raceFilter = ref('')
const classFilter = ref('')
const sortKey = ref<ResultKey>('overallRank')
const descending = ref(false)
const page = ref(1)
const resultsSection = ref<HTMLElement>()
const resultRaces = ref<{ raceId: string; name: string }[]>([])
const downloading = ref(false)
const downloadError = ref('')
let revealResults = false
watch(tab, view => {
  revealResults = view === 'runners'
  downloadError.value = ''
})
onBeforeUnmount(() => { request++ })
const raceOptions = computed(() => [{ title: 'All races', value: '' },
  ...resultRaces.value.map(r => ({ title: r.name, value: r.raceId }))])
const matches = computed(() => matching(runners.value, search.value ?? '', raceFilter.value, classFilter.value, sortKey.value, descending.value))
const pages = computed(() => Math.max(1, Math.ceil(matches.value.length / pageSize)))
const start = computed(() => (page.value - 1) * pageSize)
watch([search, raceFilter, classFilter], () => { page.value = 1 })
function sort(key: ResultKey) {
  descending.value = key === sortKey.value && !descending.value
  sortKey.value = key
  page.value = 1
}

async function snapshot(eventId: string, race = '') {
  const { data } = await raceControlApi.results(eventId, race || undefined)
  const names = new Map(data.races.map(r => [r.raceId, r.name]))
  if (data.eventId !== eventId || (data.raceId ?? '') !== race || data.total !== data.items.length ||
      (race && (names.size !== 1 || !names.has(race))) || data.items.some(row => !names.has(row.raceId)))
    throw new Error('Incomplete results snapshot')
  for (const row of data.items) row.raceName = names.get(row.raceId)!
  return data
}

async function download() {
  if (!editable.value || loading.value || downloading.value) return
  const id = request
  const event = props.eventId
  const race = raceFilter.value
  const args = [search.value ?? '', race, classFilter.value, sortKey.value, descending.value] as const
  downloading.value = true
  downloadError.value = ''
  try {
    const data = await snapshot(event, race)
    if (id !== request || event !== props.eventId || tab.value !== 'runners') return
    if (data.status !== 'Live' && data.status !== 'Completed') throw new Error('Export unavailable')
    const rows = matching(data.items, ...args)
    if (!rows.length) throw new Error('No matching results')
    const link = document.createElement('a')
    link.download = filename(props.slug || event, race ? data.races[0].name : 'All Races', data.status, data.validated === true)
    link.href = URL.createObjectURL(new Blob([resultsCsv(rows)], { type: 'text/csv;charset=utf-8' }))
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 1000)
  } catch {
    if (id === request) downloadError.value = 'Unable to download current results. Refresh and try again.'
  } finally { downloading.value = false }
}

const exceptionKinds = [
  { title: 'Actionable timing evidence', value: 'evidence' }, { title: 'Bib ownership conflicts', value: 'bib' },
  { title: 'Calculation warnings', value: 'calculation' },
]
function openAdjudication() {
  kind.value = 'evidence'
  tab.value = 'exceptions'
}
const auditKinds = [{ title: 'Official classifications', value: 'classification' }, { title: 'Observation decisions', value: 'evidence' }]
const showRunners = computed(() => tab.value === 'runners' || tab.value === 'exceptions' && kind.value === 'calculation')
const visibleRunners = computed(() => tab.value === 'exceptions' ? runners.value.filter(row => warnings(row).length) : runners.value)
const visibleCount = computed(() => showRunners.value ? visibleRunners.value.length : evidence.value.length)
const emptyMessage = computed(() => showRunners.value
  ? (tab.value === 'exceptions' ? 'No calculation warnings on this roster page.' : 'No frozen registrations on this page.')
  : (tab.value === 'audit' ? 'No decisions on this page.' : 'No exceptions on this page.'))

watch([tab, kind, auditKind, raceId], () => { offset.value = 0 })
watch([tab, kind, auditKind, raceId, offset], () => {
  if (tab.value === 'runners' && !available.value) { tab.value = 'overview'; return }
  if (tab.value === 'exceptions' && kind.value === 'calculation' && !raceId.value && overview.value?.races.length) {
    raceId.value = overview.value.races[0].raceId
    return
  }
  if (summaryView.value) {
    request += 1
    loading.value = false
  } else if (overview.value) void loadPage()
  else if (!loading.value) void refresh()
})
watch(() => props.status, () => {
  if (tab.value !== 'runners') return
  dialog.value = false
  if (!available.value) tab.value = 'overview'
  else void refresh()
})
watch(() => props.eventId, () => {
  dialog.value = false
  selectedRunner.value = undefined
  runners.value = []
  search.value = raceFilter.value = classFilter.value = ''
  if (!available.value && tab.value === 'runners') tab.value = 'overview'
  overview.value = undefined
  if (!summaryView.value) void refresh()
})

function failure(cause: unknown, fallback: string) {
  if (isAxiosError(cause) && cause.response?.status === 403) return 'You do not have permission to access Race Control.'
  return getApiError(cause, fallback)
}

async function refresh() {
  if (tab.value === 'runners' && available.value) return loadPage()
  const id = ++request
  loading.value = true
  error.value = ''
  try {
    const { data } = await raceControlApi.overview(props.eventId)
    if (id !== request) return
    overview.value = data
    if (!data.races.some(race => race.raceId === raceId.value)) raceId.value = data.races[0]?.raceId ?? ''
    await loadPage()
  } catch (cause) {
    if (id === request) error.value = failure(cause, 'Unable to load Race Control.')
  } finally {
    if (id === request) loading.value = false
  }
}

async function loadPage() {
  const id = ++request
  loading.value = true
  error.value = ''
  evidence.value = []
  if (tab.value !== 'runners') runners.value = []
  total.value = 0
  try {
    if (tab.value === 'runners' && available.value) {
      downloadError.value = ''
      const data = await snapshot(props.eventId)
      if (id !== request) return
      if (data.status !== props.status) throw new Error('Event status changed. Reload this event.')
      resultRaces.value = data.races
      runners.value = data.items
      page.value = Math.min(page.value, pages.value)
      if (revealResults) {
        revealResults = false
        await nextTick()
        if (id === request && window.matchMedia?.('(max-height: 500px) and (orientation: landscape)').matches)
          resultsSection.value?.scrollIntoView({ block: 'start', behavior: 'instant' })
      }
    } else if (showRunners.value && raceId.value) {
      const { data } = await raceControlApi.runners(props.eventId, raceId.value, offset.value, pageSize)
      if (id === request) { runners.value = data.items; total.value = data.total }
    } else if (tab.value === 'audit' || (tab.value === 'exceptions' && !showRunners.value)) {
      const { data } = tab.value === 'audit' ? await raceControlApi.audit(props.eventId, auditKind.value, offset.value, pageSize)
        : await raceControlApi.exceptions(props.eventId, kind.value, offset.value, pageSize)
      if (id === request) { evidence.value = data.items; total.value = data.total }
    }
  } catch (cause) {
    if (id === request) error.value = failure(cause, 'Unable to load this timing view.')
  } finally {
    if (id === request) loading.value = false
  }
}

function describeDiagnostic(diagnostic: CaptureDiagnostic) {
  const observed = formatEventTime(diagnostic.observedAtUtc, props.zone, 'second')
  const boundary = formatEventTime(diagnostic.boundaryAtUtc, props.zone, 'second')
  const context = `Observed ${observed}; boundary ${boundary} (${props.zone}).`
  switch (diagnostic.code) {
    case 'observed_before_timing_window':
      return 'Crossing is before the frozen timing window starts. Check the armed window and the device clock. ' + context
    case 'observed_after_timing_window':
      return 'Crossing is after the frozen timing window ends. Compare the frozen window with the current event schedule. ' + context
    case 'observed_ahead_of_server_clock':
      return 'Crossing is ahead of the server clock tolerance. Check automatic date and time on the device. ' + context
    default:
      return 'Timing evidence needs review. ' + context
  }
}

function label(value: string) {
  if (['Dns', 'Dnf', 'Dq'].includes(value)) return value.toUpperCase()
  return value.replaceAll('_', ' ').replace(/([a-z])([A-Z])/g, '$1 $2')
}

function elapsed(value?: number | null) {
  return measuredDuration(value) || 'Unavailable'
}

function warnings(row: RunnerRow) {
  if (row.awaitingRoster) return []
  const messages: Record<string, string> = {
    missing_official_gun: 'No official gun',
    missing_individual_start: 'No accepted individual start',
    missing_mandatory_evidence: `${row.timing.readiness.missingMandatoryOccurrences.length} mandatory visits without evidence`,
    calculated_cutoff_exceeded: 'Calculated cutoff exceeded',
  }
  return row.warnings.map(code => messages[code] ?? label(code))
}

const dialog = ref(false)
const mode = ref<'evidence' | 'classification'>('evidence')
const resolution = ref<Resolution>()
const selectedRunner = ref<RunnerRow>()
const proposedAction = ref<string | null>(null)
const occurrence = computed(() => proposedAction.value === 'invalidate' ? null : proposedAction.value)
let detailRequest = 0
const classification = ref(0)
const reason = ref('')
const actionError = ref('')
const stale = ref(false)
const saving = ref(false)
const detailLoading = ref(false)
const saved = ref(false)
const classificationOptions = ['Pending', 'Finished', 'DNS', 'DNF', 'DQ'].map((title, value) => ({ title, value }))
const filterOptions = [{ title: 'All classifications', value: '' },
  ...classificationOptions.map(({ title }) => ({ title, value: title }))]
const parts = ref(['0', '0', '0'])
const seconds = computed(() => penalty(parts.value))
const preview = computed(() => selectedRunner.value?.recorded == null || seconds.value == null
  ? '' : measuredDuration(selectedRunner.value.recorded + seconds.value * 1e6))
const resolutionChoices = computed(() => [
  { title: 'Invalidate observation', value: 'invalidate' },
  ...(resolution.value?.choices ?? []).map(choice => ({
    title: `${choice.sequence} · ${choice.name} · ${label(choice.effect)}`, value: choice.occurrenceId,
  })),
])
const choice = computed(() => resolution.value?.choices.find(x => x.occurrenceId === occurrence.value))
const effect = computed(() => !proposedAction.value ? 'Choose how to resolve this observation.' : occurrence.value
  ? (choice.value?.effect === 'Accepted' ? 'Accept this observation for the selected occurrence.' :
      `The selected slot cannot accept this observation: ${label(choice.value?.effect ?? '')}.`)
  : (resolution.value?.acceptedOccurrenceId ? 'Remove this observation from its accepted slot and recalculate the result.' :
      'Mark this observation invalid while preserving the original evidence.'))
const canSave = computed(() => !!reason.value.trim() && !stale.value && !saving.value &&
  (mode.value === 'classification' ? editable.value && !!selectedRunner.value && seconds.value !== null : !!resolution.value && !!proposedAction.value &&
    (occurrence.value === null || (!resolution.value.acceptedOccurrenceId && choice.value?.effect === 'Accepted'))))

async function openResolution(id: string) {
  mode.value = 'evidence'
  selectedRunner.value = undefined
  resolution.value = undefined
  proposedAction.value = null
  reason.value = ''
  actionError.value = ''
  stale.value = false
  dialog.value = true
  const idForRequest = ++detailRequest
  detailLoading.value = true
  try {
    const { data } = await raceControlApi.resolution(props.eventId, id)
    if (idForRequest === detailRequest) resolution.value = data
  }
  catch (cause) { if (idForRequest === detailRequest) actionError.value = failure(cause, 'Unable to load the observation.') }
  finally { if (idForRequest === detailRequest) detailLoading.value = false }
}

let opener: HTMLElement | undefined
function restoreFocus() {
  if (mode.value !== 'classification' || !opener) return
  if (opener.isConnected) opener.focus()
  else document.querySelector<HTMLElement>('.result-section input')?.focus()
}
function openClassification(row: RunnerRow, event: MouseEvent) {
  opener = event.currentTarget as HTMLElement
  detailRequest++
  detailLoading.value = false
  mode.value = 'classification'
  resolution.value = undefined
  parts.value = duration((row.penaltySeconds ?? 0) * 1e6).split(':')
  selectedRunner.value = row
  classification.value = Math.max(0, classificationOptions.findIndex(option => option.title.toLowerCase() === row.classification.toLowerCase()))
  reason.value = ''
  actionError.value = ''
  stale.value = false
  dialog.value = true
}

async function reloadDecision() {
  if (resolution.value) return openResolution(resolution.value.id)
  dialog.value = false
  await refresh()
}

async function save() {
  if (!canSave.value) return
  saving.value = true
  actionError.value = ''
  try {
    if (mode.value === 'evidence' && resolution.value)
      await raceControlApi.resolve(props.eventId, resolution.value.id, occurrence.value, resolution.value.decisions.at(-1)!.revision, reason.value.trim())
    else if (selectedRunner.value)
      await raceControlApi.classify(props.eventId, selectedRunner.value.raceId, selectedRunner.value.timing.registrationId, classification.value,
        selectedRunner.value.revision, reason.value.trim(),
        seconds.value === selectedRunner.value.penaltySeconds ? undefined : seconds.value ?? undefined)
    dialog.value = false
    saved.value = true
    await refresh()
  } catch (cause) {
    stale.value = isAxiosError(cause) && ['stale_decision', 'stale_classification', 'slot_conflict'].includes(cause.response?.data?.code)
    actionError.value = failure(cause, 'Unable to record the decision.')
  } finally { saving.value = false }
}
</script>

<style scoped>
.filters { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
.result-section { container-type: inline-size; }
.results { font-variant-numeric: tabular-nums; }
.results :deep(.v-table__wrapper) { max-height: max(55vh, 230px); }
.results :deep(table) { table-layout: fixed; }
.results :is(th, td) { padding: 4px 5px !important; font-size: .8125rem; overflow-wrap: anywhere; }
.results th button { overflow-wrap: normal; font-size: .75rem; line-height: 1.15; text-align: left; min-height: 40px; }
.results button:focus-visible, .results summary:focus-visible { outline: 2px solid currentColor; outline-offset: -2px; }
.results .bib, .results .gender { width: 6%; }
.results .runnerName { width: 12%; }
.results .action { width: 54px; text-align: center; }
.results :is(.overallRank, .genderRank, .ageGroupRank) { width: 6%; }
.results :is(.recorded, .official) { width: 9%; }
.results summary { cursor: pointer; font-size: .75rem; }
.results details :deep(table) { table-layout: auto; min-width: 590px; }
.results details :deep(th) { position: static !important; }
.compact-only { display: none; }
.penalty-fields { display: grid; gap: 8px; grid-template-columns: repeat(3, minmax(0, 1fr)); }
.classification fieldset { min-width: 0; }
.v-card.classification :deep(.v-card-title) { white-space: normal; }
.v-card.classification :deep(.v-card-actions) { flex-wrap: wrap; }
@container (max-width: 949px) {
  .results :is(th, td):is(.overallRank, .genderRank, .ageGroupRank, .raceName, .gender, .ageGroup, .team, .recorded, .penaltySeconds, .official) { display: none; }
  .results :deep(table) { table-layout: auto; }
  .results details { max-width: calc(100cqw - 16px); }
  .results .bib { width: 18%; }
  .results .classification button { overflow-wrap: anywhere; max-width: 100%; }
  .results .runnerName { width: 34%; }
  .results .classification { width: 30%; }
  .results .compact-only { display: inline; }
  .results dl.compact-only { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; margin: 10px 0; }
  .results dt { font-weight: 500; }
}
@container (max-width: 680px) {
  .filters { grid-template-columns: 1fr; gap: 8px; }
  .result-section h3 { font-size: 1rem !important; }
  .result-section .v-btn { letter-spacing: normal; font-size: .75rem; }
  .results :is(th, td) { padding: 3px !important; }
}
@media (max-height: 500px) and (orientation: landscape) {
  .result-section { scroll-margin-top: 68px; }
  .result-section .filters { grid-template-columns: repeat(3, minmax(0, 1fr)); }
}
@media (max-width: 480px) {
  .v-card.classification :deep(.v-card-text) { padding: 12px !important; }
  .v-card.classification :deep(.v-card-title) { font-size: 1rem; }
  .penalty-fields :deep(.v-field) { --v-field-padding-start: 5px; --v-field-padding-end: 4px; }
  .v-card.classification :deep(.v-btn) { font-size: .75rem; letter-spacing: normal; }
}
</style>
