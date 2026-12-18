<template>
  <section class="tracking" aria-labelledby="tracking-title" :aria-busy="loading">
    <header class="heading">
      <h3 id="tracking-title">Runner tracking</h3>
      <v-btn variant="outlined" prepend-icon="mdi-refresh" :loading="loading" :disabled="blocked || loading" @click="refresh">Refresh</v-btn>
    </header>
    <div class="filters">
      <v-text-field v-model="bib" label="Exact bib" maxlength="32" density="compact" variant="outlined" hide-details />
      <v-text-field v-model="search" label="Runner name or bib" maxlength="100" density="compact" variant="outlined" hide-details />
      <v-select v-model="raceId" label="Race / distance" :items="raceOptions" density="compact" variant="outlined" hide-details />
      <v-select v-model="classification" label="Official classification" :items="classifications" density="compact" variant="outlined" hide-details />
    </div>
    <p v-if="snapshot || loading" role="status">
      <strong>{{ stale ? 'Stale data' : loading ? 'Refreshing' : 'Last updated' }}</strong>
      <template v-if="snapshot"> · <time :datetime="snapshot.page.calculatedAtUtc">{{ time(snapshot.page.calculatedAtUtc) }}</time> ({{ zone }}) · {{ snapshot.page.eventStatus }}</template>
    </p>
    <v-alert v-if="failure" :type="failure === 'transient' ? 'warning' : 'error'" variant="tonal" role="alert">{{ failureText }}</v-alert>
    <p v-if="snapshot" class="text-body-2">Accepted checkpoints describe recorded history. Inferred progress does not establish current location. Offline observations may still be pending.</p>
    <div v-if="snapshot" class="workspace">
      <section class="surface" aria-labelledby="runner-list-title">
        <h4 id="runner-list-title">Runners</h4>
        <p v-if="!snapshot.page.items.length">No frozen registrations match these filters.</p>
        <ul v-else class="runner-list">
          <li v-for="runner in snapshot.page.items" :key="runner.registrationId">
            <button type="button" class="runner-button" :aria-pressed="runner.registrationId === selected" :disabled="searchPending" @click="selected = runner.registrationId">
              <strong class="bib">{{ runner.bibNumber }}</strong>
              <span class="runner-info">
                <strong>{{ runner.name }}</strong>
                <span>{{ runner.raceName }} · {{ runner.waveName ?? 'No wave' }}</span>
                <span>Official {{ status(runner.classification) }} · {{ inferred(runner, snapshot.page.eventStatus) }}</span>
                <span>Last accepted {{ visit(runner.last) }} · {{ time(runner.last?.crossingAtUtc) }}</span>
                <span>Next expected {{ visit(runner.nextExpected) }} · Elapsed at last crossing {{ elapsed(runner.elapsedMicroseconds) }}</span>
                <span>Missing splits {{ runner.missingOccurrenceIds.length }} · Unresolved {{ runner.unresolvedObservations }}</span>
              </span>
            </button>
          </li>
        </ul>
        <div class="heading pager">
          <v-btn size="small" variant="outlined" :disabled="!offset || loading || searchPending" @click="offset -= limit">Previous</v-btn>
          <span v-if="snapshot.page.total">{{ snapshot.page.offset + 1 }}–{{ Math.min(snapshot.page.offset + limit, snapshot.page.total) }} of {{ snapshot.page.total }}</span>
          <v-btn size="small" variant="outlined" :disabled="offset + limit >= snapshot.page.total || loading || searchPending" @click="offset += limit">Next</v-btn>
        </div>
      </section>
      <section v-if="snapshot.detail" class="surface history" aria-labelledby="runner-detail-title">
        <div class="heading">
          <h4 id="runner-detail-title">Bib {{ snapshot.detail.runner.bibNumber }} · {{ snapshot.detail.runner.name }}</h4>
          <v-btn size="small" variant="text" @click="selected = ''">Close detail</v-btn>
        </div>
        <p class="text-caption">History updated <time :datetime="snapshot.detail.calculatedAtUtc">{{ time(snapshot.detail.calculatedAtUtc) }}</time></p>
        <p>{{ snapshot.detail.runner.raceName }} · {{ snapshot.detail.runner.waveName ?? 'No wave' }}</p>
        <dl class="detail-grid">
          <div><dt>Official classification</dt><dd>{{ status(snapshot.detail.runner.classification) }}</dd></div>
          <div><dt>Inferred progress</dt><dd>{{ inferred(snapshot.detail.runner, snapshot.detail.eventStatus) }}</dd></div>
          <div><dt>Official gun</dt><dd>{{ time(snapshot.detail.runner.officialGunAtUtc) }}</dd></div>
          <div><dt>Individual start</dt><dd>{{ time(snapshot.detail.runner.individualStartAtUtc) }}</dd></div>
          <div><dt>Last accepted crossing</dt><dd>{{ visit(snapshot.detail.runner.last) }} · {{ time(snapshot.detail.runner.last?.crossingAtUtc) }}</dd></div>
          <div><dt>Next expected occurrence</dt><dd>{{ visit(snapshot.detail.runner.nextExpected) }}</dd></div>
          <div><dt>Elapsed at last crossing ({{ snapshot.detail.runner.resultsBasis }})</dt><dd>{{ elapsed(snapshot.detail.runner.elapsedMicroseconds) }}</dd></div>
          <div><dt>Accepted finish crossing</dt><dd>{{ time(snapshot.detail.runner.finishAtUtc) }}</dd></div>
          <div><dt>Missing splits / unresolved observations</dt><dd>{{ snapshot.detail.runner.missingOccurrenceIds.length }} / {{ snapshot.detail.runner.unresolvedObservations }}</dd></div>
        </dl>
        <h5>Frozen checkpoint history</h5>
        <p v-if="snapshot.detail.unresolvedWithoutOccurrence">{{ snapshot.detail.unresolvedWithoutOccurrence }} unresolved observations have no assigned occurrence.</p>
        <ol class="visits">
          <li v-for="row in snapshot.detail.visits" :key="row.timing.occurrenceId">
            <strong>{{ row.timing.sequence }} · {{ row.timing.name }}</strong> <span>· {{ row.timing.distanceKm }} km</span>
            <p>{{ historyLabel(row.timing, snapshot.detail.runner, snapshot.detail.eventStatus) }}</p>
            <p>Elapsed {{ elapsed(snapshot.detail.runner.resultsBasis === 'Gun' ? row.timing.gunElapsedMicroseconds : row.timing.netElapsedMicroseconds) }}
              · Split {{ elapsed(row.timing.segmentMicroseconds) }}</p>
            <p>{{ runnerCutoff(row.timing.cutoff?.limitSeconds, snapshot.detail.cutoffBasis, snapshot.detail.runner, zone) }}
              <template v-if="row.timing.cutoff"> · {{ snapshot.detail.cutoffBasis }} cutoff</template>
              · Unresolved {{ row.unresolvedObservations }}</p>
            <details><summary>Occurrence ID</summary><span class="identifier">{{ row.timing.occurrenceId }}</span></details>
          </li>
        </ol>
      </section>
      <p v-else-if="selected" role="status">The selected registration is no longer available in the current results.</p>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onUnmounted, ref, shallowRef, watch } from 'vue'
import { isAxiosError } from 'axios'
import { useRaceSnapshot } from '../../composables/useRaceOperations'
import { runnerCutoff } from '../../services/cutoff'
import { formatEventTime } from '../../services/eventTime'
import { runnerOperationsApi, type RunnerProgress, type RunnerVisit, type RunnerPage } from '../../services/raceOperations'
import { useAuthStore } from '../../stores/auth'

const props = defineProps<{ eventId: string; zone: string }>()
const auth = useAuthStore()
const raceId = ref('')
const classification = ref('')
const bib = ref('')
const search = ref('')
const terms = shallowRef({ bib: '', search: '' })
const searchPending = computed(() => terms.value.bib !== bib.value.trim() || terms.value.search !== search.value.trim())
const selected = ref('')
const offset = ref(0)
const limit = 15
const races = shallowRef<RunnerPage['races']>([])
let debounce: ReturnType<typeof setTimeout> | undefined
const identity = computed(() => [props.eventId, auth.user?.id, auth.token])
watch(identity, () => {
  clearTimeout(debounce)
  races.value = []
  selected.value = ''
  offset.value = 0
  raceId.value = ''
  classification.value = ''
  bib.value = ''
  search.value = ''
  terms.value = { bib: '', search: '' }
}, { flush: 'sync' })
watch([bib, search], () => {
  clearTimeout(debounce)
  debounce = setTimeout(() => {
    const next = { bib: bib.value.trim(), search: search.value.trim() }
    if (next.bib !== terms.value.bib || next.search !== terms.value.search) terms.value = next
  }, 300)
})
watch([terms, classification, raceId], () => { offset.value = 0; selected.value = '' }, { flush: 'sync' })
watch(offset, () => { selected.value = '' }, { flush: 'sync' })
onUnmounted(() => clearTimeout(debounce))

const { snapshot, loading, stale, failure, refresh } = useRaceSnapshot(() => ({
  eventId: props.eventId, raceId: raceId.value, accountId: auth.user?.id ?? '', enabled: Boolean(auth.token), session: auth.token,
  filters: { raceId: raceId.value || undefined, status: classification.value || undefined,
    bib: terms.value.bib || undefined, search: terms.value.search || undefined, offset: offset.value, limit },
  registrationId: selected.value,
}), () => 15_000, async (scope, signal) => {
  const page = await runnerOperationsApi.list(scope.eventId, scope.filters, signal)
  if (signal.aborted || page.eventId !== scope.eventId || (page.raceId ?? '') !== scope.raceId ||
      page.offset !== scope.filters.offset || page.limit !== scope.filters.limit) return undefined
  const currentRunner = page.items.find(runner => runner.registrationId === scope.registrationId)
  if (!currentRunner) return { page, detail: undefined }
  try {
    const detail = await runnerOperationsApi.detail(scope.eventId, scope.registrationId, signal)
    if (detail.eventId !== scope.eventId || detail.registrationId !== scope.registrationId ||
      detail.runner.registrationId !== scope.registrationId || detail.runner.raceId !== currentRunner.raceId) return undefined
    return { page, detail: detail.eventStatus === page.eventStatus &&
      (!scope.filters.status || detail.runner.classification === scope.filters.status) ? detail : undefined }
  } catch (error) {
    if (isAxiosError(error) && error.response?.status === 404) return { page, detail: undefined }
    throw error
  }
})
watch(snapshot, value => { if (value) races.value = value.page.races })
const blocked = computed(() => failure.value === 'expired' || failure.value === 'denied')
watch(blocked, value => { if (value) races.value = [] })
const raceOptions = computed(() => [{ title: 'All races', value: '' }, ...races.value.map(r => ({ title: r.name, value: r.raceId }))])
const classifications = [{ title: 'All classifications', value: '' }, ...['Pending', 'Finished', 'Dns', 'Dnf', 'Dq'].map(value => ({ title: status(value), value }))]
const failureText = computed(() => failure.value === 'denied' ? 'You do not have permission to track runners.' :
  failure.value === 'expired' ? 'Your session expired. Sign in to view runners.' :
    failure.value === 'unavailable' ? 'This runner view is unavailable.' :
      'Connection interrupted. Any displayed records are from the last successful refresh.')

function status(value: string) { return ['Dns', 'Dnf', 'Dq'].includes(value) ? value.toUpperCase() : value }
function time(value?: string | null) { return value ? formatEventTime(value, props.zone, 'second') : 'Unavailable' }
function elapsed(value?: number | null) {
  if (value == null || value < 0) return 'Unavailable'
  const seconds = Math.floor(value / 1_000_000)
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map(x => String(x).padStart(2, '0')).join(':')
}
function visit(value?: RunnerVisit | null) { return value ? `Visit ${value.sequence} · ${value.name}` : 'Unavailable' }
function inferred(runner: RunnerProgress, eventStatus: string) {
  if (runner.active) return 'Inferred on course'
  if (runner.finishAtUtc) return 'Finish crossing recorded'
  if (eventStatus !== 'Live') return 'Live inference inactive'
  return runner.started ? 'Accepted progress recorded' : 'No accepted crossing'
}
function historyLabel(occurrence: RunnerVisit, runner: RunnerProgress, eventStatus: string) {
  if (occurrence.crossingAtUtc) return 'Accepted · ' + time(occurrence.crossingAtUtc)
  if (runner.missingOccurrenceIds.includes(occurrence.occurrenceId)) return 'Missing earlier split'
  if (eventStatus === 'Live' && runner.nextExpected && occurrence.sequence >= runner.nextExpected.sequence) return 'Ahead of recorded progress'
  return 'No accepted crossing'
}
</script>

<style scoped>
.tracking { display: grid; gap: 14px; margin-top: 20px; font-variant-numeric: tabular-nums; }
.heading { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px; }
.heading h3 { font-size: 1.45rem; }
.filters { display: grid; grid-template-columns: repeat(4,minmax(0,1fr)); gap: 10px; }
.workspace { display: grid; gap: 14px; align-items: start; grid-template-columns: repeat(2,minmax(0,1fr)); }
.surface { border: 1px solid rgba(var(--v-border-color),.18); background: rgb(var(--v-theme-surface)); padding: 16px; border-radius: 12px; min-width: 0; }
.surface h4 { font-size: 1.15rem; overflow-wrap: anywhere; }
.runner-list,.visits { list-style: none; }
.runner-button { width: 100%; text-align: left; display: flex; align-items: flex-start; gap: 12px; padding: 10px 6px; border-bottom: 1px solid rgba(var(--v-border-color),.15); }
.runner-button[aria-pressed='true'] { background: rgba(var(--v-theme-primary),.10); }
.bib { color: rgb(var(--v-theme-primary)); min-width: 42px; overflow-wrap: anywhere; }
.runner-info { display: grid; line-height: 1.4; font-size: .83rem; overflow-wrap: anywhere; }
.runner-info strong { font-size: .95rem; }
.detail-grid { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: 10px; margin: 12px 0; }
.detail-grid dt,.visits p,.visits details { font-size: .82rem; }
.detail-grid dd { font-weight: 600; }
.visits li { padding: 10px 0; border-bottom: 1px solid rgba(var(--v-border-color),.15); }
.identifier { overflow-wrap: anywhere; }
.pager { margin-top: 10px; }
@media (max-width: 1000px) {
  .workspace { grid-template-columns: 1fr; }
  .history { grid-row: 1; }
  .filters { grid-template-columns: repeat(2,minmax(0,1fr)); }
}
</style>
