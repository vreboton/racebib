<template>
  <section class="station-monitor" aria-labelledby="station-monitor-title" :aria-busy="loading">
    <header class="heading">
      <div>
        <h3 id="station-monitor-title">Aid station monitoring</h3>
        <p v-if="snapshot" class="text-body-2">{{ snapshot.eventStatus }}</p>
      </div>
      <v-btn variant="outlined" prepend-icon="mdi-refresh" :loading="loading"
        :disabled="loading || blocked" @click="refresh">Refresh</v-btn>
    </header>
    <div class="filters">
      <v-select v-model="raceId" label="Race / distance" :items="raceOptions" density="compact" variant="outlined" hide-details :disabled="!catalog.length" />
      <v-select v-model="stationId" label="Physical checkpoint" :items="stationOptions" density="compact" variant="outlined"
        hide-details :disabled="stationOptions.length <= 1" />
      <v-select v-model="occurrenceKey" label="Race occurrence" :items="occurrenceOptions" density="compact" variant="outlined"
        hide-details :disabled="occurrenceOptions.length <= 1" />
    </div>
    <p v-if="snapshot || loading" role="status" class="text-body-2">
      <strong>{{ stale ? 'Stale data' : loading ? 'Refreshing' : 'Last updated' }}</strong>
      <template v-if="snapshot"> · <time :datetime="snapshot.calculatedAtUtc">{{ crossingTime(snapshot.calculatedAtUtc) }}</time> ({{ zone }})</template>
    </p>
    <v-alert v-if="failure" :type="failure === 'transient' ? 'warning' : 'error'" variant="tonal" role="alert">
      {{ failureMessage }}
    </v-alert>
    <v-alert v-if="snapshot" type="info" variant="tonal" density="compact" class="closure-note">
      Incoming is inferred from confirmed timing records. <strong>Zero incoming does not clear a station for closure.</strong> Missing records,
      unresolved evidence, unsynced offline observations and unknown runner locations can still affect clearance.
    </v-alert>
    <p v-if="snapshot && !visible.length">No frozen checkpoint occurrences match this selection.</p>
    <section v-if="snapshot && (stationId || occurrenceKey) && visible.length" class="surface" aria-labelledby="station-detail-title">
      <h4 id="station-detail-title">{{ visible[0]?.stationName }}</h4>
      <p class="text-body-2 text-medium-emphasis mb-3">
        {{ visible.length }} {{ visible.length === 1 ? 'race occurrence' : 'race occurrences' }} · Counts are shown per visit.
      </p>
      <ul class="details">
        <li v-for="row in visible" :key="row.key">
          <h5>{{ row.raceName }} · Visit {{ row.timing.sequence }} · {{ row.timing.name }}</h5>
          <v-progress-linear v-if="progress(row) !== null" class="mb-3" :model-value="progress(row) ?? 0"
            color="primary" rounded height="5" :aria-label="`Accepted crossings of eligible runners for ${row.raceName} visit ${row.timing.sequence}`" />
          <dl>
            <div v-for="metric in metrics" :key="metric.label"><dt>{{ metric.label }}</dt><dd>{{ metric.value(row) }}</dd></div>
          </dl>
        </li>
      </ul>
    </section>
    <section v-if="snapshot && visible.length" class="surface" aria-labelledby="station-table-title">
      <h4 id="station-table-title" class="mb-3">Checkpoint occurrences</h4>
      <v-table class="station-table" density="compact">
        <thead><tr><th scope="col">Checkpoint / race visit</th><th v-for="metric in metrics" :key="metric.label" scope="col">{{ metric.label }}</th></tr></thead>
        <tbody>
          <tr v-for="row in visible" :key="row.key">
            <th scope="row">
              <button class="station-link" type="button" @click="focus(row)">{{ row.stationName }}</button>
              <div>{{ row.raceName }} · Visit {{ row.timing.sequence }} · {{ row.timing.name }}</div>
              <div class="text-caption">{{ row.timing.distanceKm == null ? 'Distance unavailable' : number(row.timing.distanceKm) + ' km' }}</div>
              <details class="text-caption"><summary>Occurrence ID</summary><span class="identifier">{{ row.timing.occurrenceId }}</span></details>
            </th>
            <td v-for="metric in metrics" :key="metric.label">
              <span class="narrow-label">{{ metric.label }}</span><span>{{ metric.value(row) }}</span>
            </td>
          </tr>
        </tbody>
      </v-table>
    </section>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue'
import { useRaceOperations } from '../../composables/useRaceOperations'
import { useAuthStore } from '../../stores/auth'
import { api } from '../../services/api'
import { stationCutoff, type TimingStarts } from '../../services/cutoff'
import { formatEventTime } from '../../services/eventTime'
import type { OperationsCheckpoint, OperationsRace } from '../../services/raceOperations'

const props = defineProps<{ eventId: string; zone: string }>()
const auth = useAuthStore()
const raceId = ref('')
const stationId = ref('')
const occurrenceKey = ref('')
const catalog = shallowRef<OperationsRace[]>([])
const identity = computed(() => [props.eventId, auth.user?.id, auth.token])
watch(identity, () => {
  catalog.value = []
  raceId.value = ''
  stationId.value = ''
  occurrenceKey.value = ''
}, { flush: 'sync' })

const { snapshot, stale, loading, failure, refresh } = useRaceOperations(() => ({
  eventId: props.eventId, raceId: raceId.value, accountId: auth.user?.id ?? '',
  enabled: Boolean(auth.token), session: auth.token,
}), () => 15_000)

const blocked = computed(() => failure.value === 'denied' || failure.value === 'expired')
watch(snapshot, value => { if (value && !value.raceId) catalog.value = value.races })
watch(blocked, value => {
  if (value) {
    catalog.value = []
    stationId.value = ''
    occurrenceKey.value = ''
  }
})
watch(raceId, () => { stationId.value = ''; occurrenceKey.value = '' }, { flush: 'sync' })
watch(stationId, () => { occurrenceKey.value = '' }, { flush: 'sync' })
watch([stationId, occurrenceKey], () => { if (snapshot.value && !blocked.value) void refresh() })

type Row = OperationsCheckpoint & { raceId: string; key: string; stationName: string; raceName: string }
function rows(races: OperationsRace[]): Row[] {
  return races.flatMap(race => race.checkpoints.map(checkpoint => ({
    ...checkpoint, raceId: race.raceId, key: race.raceId + ':' + checkpoint.timing.occurrenceId, raceName: race.name,
    stationName: checkpoint.physicalCheckpointName ?? checkpoint.timing.name,
  })))
}
const raceOptions = computed(() => [{ title: 'All races', value: '' },
  ...catalog.value.map(race => ({ title: race.name, value: race.raceId }))])
const available = computed(() => rows(snapshot.value?.races ??
  catalog.value.filter(race => !raceId.value || race.raceId === raceId.value)))
const stations = computed(() => new Map(available.value.map(row => [row.timing.checkpointId, row.stationName])))
const stationOptions = computed(() => [{ title: 'All checkpoints', value: '' }, ...Array.from(stations.value, ([value, name]) =>
  ({ title: Array.from(stations.value.values()).filter(x => x === name).length > 1 ? name + ' · ' + value.slice(0, 8) : name, value }))])
const occurrenceOptions = computed(() => [{ title: 'All occurrences', value: '' },
  ...available.value.filter(row => !stationId.value || row.timing.checkpointId === stationId.value).map(row => ({
    title: `${row.raceName} · Visit ${row.timing.sequence} · ${row.timing.name}`, value: row.key,
  }))])
const visible = computed(() => rows(snapshot.value?.races ?? []).filter(row =>
  (!stationId.value || row.timing.checkpointId === stationId.value) && (!occurrenceKey.value || row.key === occurrenceKey.value)))

function focus(row: Row) {
  stationId.value = row.timing.checkpointId
  occurrenceKey.value = ''
}

function progress(row: Row) {
  const { eligibleRunners, acceptedRunners } = row.timing
  return eligibleRunners != null && eligibleRunners > 0 && acceptedRunners != null &&
    acceptedRunners >= 0 && acceptedRunners <= eligibleRunners ? acceptedRunners * 100 / eligibleRunners : null
}

const formatter = new Intl.NumberFormat()
function number(value?: number | null) { return value == null ? 'Unavailable' : formatter.format(value) }
function crossingTime(value?: string | null) { return value ? formatEventTime(value, props.zone, 'second') : 'Unavailable' }
const starts = shallowRef<TimingStarts>()
watch(snapshot, async (value, _, onCleanup) => {
  starts.value = undefined
  if (!value?.races.some(r => r.checkpoints.some(c => c.timing.cutoffDurationSeconds))) return
  const request = new AbortController()
  onCleanup(() => request.abort())
  try {
    const { data } = await api.get<TimingStarts>('/events/' + value.eventId + '/timing/setup', { signal: request.signal })
    if (!request.signal.aborted) starts.value = { races: data.races, guns: data.guns, setups: data.setups }
  } catch {
    // Keep the duration visible without guessing or reusing a previous gun.
  }
})
const metrics: { label: string; value: (row: Row) => string }[] = [
  { label: 'Eligible', value: row => number(row.timing.eligibleRunners) },
  { label: 'Accepted unique crossings', value: row => number(row.timing.acceptedRunners) },
  { label: 'Inferred incoming / outstanding', value: row => number(row.timing.stillExpected) },
  { label: 'Known withdrawals', value: row => number(row.timing.withdrawnBefore) },
  { label: 'Missing splits', value: row => number(row.timing.missingSplits) },
  { label: 'Unresolved observations', value: row => number(row.unresolvedObservations) },
  { label: 'Latest accepted crossing', value: row => crossingTime(row.timing.latestCrossingAtUtc) },
  { label: 'Configured cutoff', value: row => stationCutoff(row.timing.cutoffDurationSeconds, row.raceId, starts.value, props.zone) },
]
const failureMessage = computed(() => failure.value === 'expired' ? 'Your session expired. Sign in to monitor checkpoints.' :
  failure.value === 'denied' ? 'You do not have permission to monitor checkpoints.' :
  failure.value === 'unavailable' ? 'This checkpoint view is unavailable. Select another race or refresh.' :
  snapshot.value ? 'Connection interrupted. Showing the last successful snapshot while retrying.' : 'Checkpoint data could not be loaded. Retrying automatically.')
</script>

<style scoped>
.station-monitor { display: grid; gap: 14px; margin-top: 20px; font-variant-numeric: tabular-nums; }
.heading { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px; }
.heading h3 { font-size: 1.45rem; }
.closure-note :deep(.v-alert__content) { color: rgb(var(--v-theme-on-surface)); }
.filters, .details dl { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
.surface { min-width: 0; padding: 16px; border: 1px solid rgba(var(--v-border-color), .18); background: rgb(var(--v-theme-surface)); border-radius: 12px; }
.surface h4 { font-size: 1.1rem; }
.details { list-style: none; display: grid; gap: 10px; grid-template-columns: repeat(2, minmax(0, 1fr)); }
.details li { padding: 12px; border-radius: 8px; background: rgba(var(--v-theme-on-surface), .04); }
.details h5 { font-size: .95rem; margin-bottom: 8px; }
.details dt { font-size: .78rem; }
.details dd { font-weight: 650; }
.station-table :deep(th), .station-table :deep(td) { padding: 6px 8px !important; font-size: .79rem; overflow-wrap: anywhere; }
.station-table :deep(th[scope='row']) { min-width: 145px; }
.station-table :deep(thead th:nth-child(2)) { white-space: nowrap; }
.station-link { color: rgb(var(--v-theme-primary)); text-decoration: underline; font-weight: 700; }
.identifier { overflow-wrap: anywhere; }
.narrow-label { display: none; }
@media (max-width: 1120px) {
  .station-table :deep(thead) { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  .station-table :deep(tbody) { display: grid; gap: 10px; }
  .station-table :deep(tr) { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); border: 1px solid rgba(var(--v-border-color), .16); border-radius: 8px; }
  .station-table :deep(th[scope='row']) { grid-column: 1 / -1; }
  .station-table :deep(td), .station-table :deep(th[scope='row']) { display: block; height: auto !important; }
  .narrow-label { display: block; font-weight: 650; }
}
@media (max-width: 600px) {
  .filters, .details { grid-template-columns: 1fr; }
  .details dl { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
</style>
