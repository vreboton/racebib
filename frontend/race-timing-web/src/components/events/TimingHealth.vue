<template>
  <section class="mt-4" aria-label="Timing Health">
    <div class="d-flex justify-space-between align-center flex-wrap ga-2 mb-4">
      <p v-if="snapshot" role="status">Server snapshot {{ time(snapshot.calculatedAtUtc) }}<span v-if="stale"> · Stale</span></p>
      <v-btn variant="outlined" prepend-icon="mdi-refresh" :loading="loading" @click="refresh">Refresh</v-btn>
    </div>
    <div class="health-filters">
      <v-select v-model="race" :items="raceOptions" label="Race" density="compact" variant="outlined" />
      <v-select v-model="station" :items="stationOptions" label="Physical checkpoint" density="compact" variant="outlined" />
      <v-select v-model="occurrence" :items="visitOptions" label="Frozen occurrence" :disabled="!race" density="compact" variant="outlined" />
    </div>
    <v-alert v-if="failure" :type="stale ? 'warning' : 'error'" variant="tonal" class="mb-4" role="alert">{{ failureText }}</v-alert>
    <v-alert v-else-if="stale" type="warning" variant="tonal" class="mb-4">The last server snapshot is stale.</v-alert>
    <template v-if="snapshot">
      <dl class="health-filters mb-4">
        <div v-for="metric in metrics" :key="metric.title" class="pa-3 border rounded">
          <dt>{{ metric.title }}</dt><dd class="text-h6">{{ metric.value }}</dd>
        </div>
      </dl>
      <p class="text-body-2 mb-4">Decision counts use the latest revision and can overlap with resolution counts. Missing expected splits are tracked in Aid Stations and Runner Tracking.</p>

      <h3 class="text-h6 mb-2">Server receipt activity</h3>
      <p class="text-body-2 mb-2">A receipt confirms server intake of an observation. Device connectivity, pending uploads and sync failures are unknown to the server. Receipt delay can include offline time, transit and device clock error.</p>
      <v-table density="compact" class="mb-6">
        <caption class="health-sr-only">Server receipt activity</caption>
        <thead><tr><th scope="col">Checkpoint</th><th scope="col">Races</th><th scope="col">Received observations</th>
          <th scope="col">Accepted slots</th><th scope="col">Unresolved</th><th scope="col">Latest receipt</th>
          <th scope="col">Latest recorded crossing</th><th scope="col">Latest receipt delay</th><th scope="col">Device on latest receipt</th></tr></thead>
        <tbody>
          <tr v-for="row in snapshot.activity" :key="row.checkpointId">
            <th scope="row">{{ row.name }}</th><td>{{ row.raceIds.map(raceName).join(', ') || 'Unavailable' }}</td>
            <td>{{ row.received }}</td><td>{{ row.acceptedSlots }}</td><td>{{ row.unresolved }}</td>
            <td>{{ time(row.latestReceiptUtc) }}</td><td>{{ time(row.latestCrossingUtc) }}</td>
            <td>{{ row.receiptDelaySeconds == null ? 'Unavailable' : row.receiptDelaySeconds.toLocaleString(undefined, { maximumFractionDigits: 1 }) + ' s' }}</td>
            <td class="health-device">{{ row.lastKnownDeviceId ?? 'Unavailable' }}</td>
          </tr>
          <tr v-if="!snapshot.activity.length"><td colspan="9">No checkpoints in this scope.</td></tr>
        </tbody>
      </v-table>

      <div class="d-flex justify-space-between align-center flex-wrap ga-2 mb-3">
        <h3 class="text-h6">Observation exceptions</h3>
        <v-btn variant="text" @click="$emit('reviewExceptions')">Open adjudication</v-btn>
      </div>
      <div class="health-filters">
        <v-select v-model="outcome" :items="decisionOptions" label="Current decision" density="compact" variant="outlined" />
        <v-select v-model="resolution" :items="resolutionOptions" label="Resolution status" density="compact" variant="outlined" />
      </div>
      <v-table density="compact">
        <caption class="health-sr-only">Observation exceptions</caption>
        <thead><tr><th scope="col">Bib / runner</th><th scope="col">Race</th><th scope="col">Checkpoint / occurrence</th>
          <th scope="col">Observed</th><th scope="col">Received</th><th scope="col">Current decision</th>
          <th scope="col">Reason</th><th scope="col">Resolution</th></tr></thead>
        <tbody>
          <tr v-for="row in snapshot.items" :key="row.observationId">
            <th scope="row">{{ row.bibNumber }}<span v-if="row.name"> · {{ row.name }}</span></th>
            <td>{{ raceName(row.raceId) }}</td><td>{{ stationName(row.checkpointId) }} · {{ visitName(row.raceId, row.occurrenceId) }}</td>
            <td>{{ time(row.observedAtUtc) }}</td><td>{{ time(row.receivedAtUtc) }}</td>
            <td>{{ decisionName(row.outcome) }}</td><td>{{ row.reason || 'Unavailable' }}</td>
            <td>{{ row.resolved ? 'Resolved' : 'Unresolved' }}</td>
          </tr>
          <tr v-if="!snapshot.items.length"><td colspan="8">No exceptions on this page.</td></tr>
        </tbody>
      </v-table>
      <div class="d-flex align-center flex-wrap ga-2 mt-3">
        <v-btn variant="text" :disabled="offset === 0" @click="offset -= limit">Previous</v-btn>
        <span>{{ snapshot.total }} matching observations</span>
        <v-btn variant="text" :disabled="offset + limit >= snapshot.total" @click="offset += limit">Next</v-btn>
      </div>
    </template>
    <!-- Filters remain usable while the next authorized snapshot loads. -->
    <div v-else-if="filters && !failure" class="health-filters">
      <v-select v-model="outcome" :items="decisionOptions" label="Current decision" density="compact" variant="outlined" />
      <v-select v-model="resolution" :items="resolutionOptions" label="Resolution status" density="compact" variant="outlined" />
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue'
import { useRaceSnapshot } from '../../composables/useRaceOperations'
import { formatEventTime } from '../../services/eventTime'
import { getTimingHealth, type TimingHealthSnapshot } from '../../services/timingHealth'
import { useAuthStore } from '../../stores/auth'

const props = defineProps<{ eventId: string; zone: string }>()
defineEmits<{ reviewExceptions: [] }>()
const auth = useAuthStore()
const race = ref('')
const station = ref('')
const occurrence = ref('')
const outcome = ref('')
const resolution = ref('')
const offset = ref(0)
const limit = 25
const filters = shallowRef<Pick<TimingHealthSnapshot, 'races' | 'stations' | 'visits'>>()

watch(() => [props.eventId, auth.user?.id, auth.token], () => {
  filters.value = undefined
  race.value = station.value = occurrence.value = outcome.value = resolution.value = ''
  offset.value = 0
}, { flush: 'sync' })
watch([race, station], () => { occurrence.value = '' }, { flush: 'sync' })
watch([race, station, occurrence, outcome, resolution], () => { offset.value = 0 }, { flush: 'sync' })

const { snapshot, loading, stale, failure, refresh } = useRaceSnapshot(() => ({
  eventId: props.eventId, raceId: race.value, accountId: auth.user?.id ?? '', enabled: Boolean(auth.token), session: auth.token,
  params: { raceId: race.value || undefined, checkpointId: station.value || undefined, occurrenceId: occurrence.value || undefined,
    outcome: outcome.value || undefined, resolved: resolution.value ? resolution.value === 'resolved' : undefined, offset: offset.value, limit },
}), () => 15_000, async (scope, signal) => {
  const data = await getTimingHealth(scope.eventId, scope.params, signal)
  return data.eventId === scope.eventId && (data.raceId ?? undefined) === scope.params.raceId &&
    (data.checkpointId ?? undefined) === scope.params.checkpointId &&
    (data.occurrenceId ?? undefined) === scope.params.occurrenceId && data.offset === scope.params.offset ? data : undefined
})

watch(snapshot, value => {
  if (value) filters.value = { races: value.races, stations: value.stations, visits: value.visits }
})
watch(failure, value => {
  if (value === 'denied' || value === 'expired') filters.value = undefined
})

const decisionLabels: Record<string, string> = {
  Accepted: 'Accepted', AmbiguousOccurrence: 'Ambiguous occurrence', SlotConflict: 'Slot conflict',
  SuspiciousClock: 'Suspicious clock', SequenceConflict: 'Sequence conflict', Invalidated: 'Invalidated',
}
const decisionOptions = [{ title: 'All decisions', value: '' },
  ...Object.entries(decisionLabels).map(([value, title]) => ({ title, value }))]
const resolutionOptions = [{ title: 'All resolutions', value: '' }, { title: 'Unresolved', value: 'unresolved' },
  { title: 'Resolved', value: 'resolved' }]
const raceOptions = computed(() => [{ title: 'All races', value: '' },
  ...(filters.value?.races ?? []).map(x => ({ title: x.name, value: x.raceId }))])
const stationOptions = computed(() => [{ title: 'All checkpoints', value: '' },
  ...(filters.value?.stations ?? []).map(x => ({ title: x.name, value: x.checkpointId }))])
const visitOptions = computed(() => [{ title: 'All occurrences', value: '' },
  ...(filters.value?.visits ?? []).filter(x => x.raceId === race.value && (!station.value || x.checkpointId === station.value))
    .map(x => ({ title: `${raceName(x.raceId)} · Visit ${x.sequence} · ${x.name}`, value: x.occurrenceId }))])
const metrics = computed(() => {
  const data = snapshot.value
  if (!data) return []
  return [
    { title: 'Received observations', value: data.received }, { title: 'Accepted observations', value: data.acceptedObservations },
    { title: 'Accepted unique slots', value: data.acceptedSlots }, { title: 'Unresolved exceptions', value: data.unresolved },
    { title: 'Resolved exceptions', value: data.resolved },
    ...Object.entries(decisionLabels).filter(([key]) => key !== 'Accepted')
      .map(([key, title]) => ({ title, value: data.decisions[key] ?? 0 })),
  ]
})
const failureText = computed(() => failure.value === 'denied' ? 'You do not have access to timing health.' :
  failure.value === 'expired' ? 'Sign in again to view timing health.' :
    failure.value === 'unavailable' ? 'The selected timing scope is unavailable.' : 'The connection was interrupted. Displayed records are from the last successful refresh.')

function raceName(id: string) { return filters.value?.races.find(x => x.raceId === id)?.name ?? 'Unavailable' }
function stationName(id: string) { return filters.value?.stations.find(x => x.checkpointId === id)?.name ?? 'Unavailable' }
function decisionName(value: string) { return decisionLabels[value] ?? value }
function visitName(raceId: string, id: string | null) {
  const visit = filters.value?.visits.find(x => x.raceId === raceId && x.occurrenceId === id)
  return visit ? `Visit ${visit.sequence} · ${visit.name}` : 'Unresolved occurrence'
}
function time(value: string | null) { return value ? formatEventTime(value, props.zone, 'second') : 'Unavailable' }
</script>

<style scoped>
.health-filters { display: grid; gap: .75rem; grid-template-columns: repeat(auto-fit, minmax(min(100%, 13rem), 1fr)); }
.health-sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
.health-device { overflow-wrap: anywhere; min-width: 9rem; }
</style>
