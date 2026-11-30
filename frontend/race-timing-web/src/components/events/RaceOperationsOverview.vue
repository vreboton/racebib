<template>
  <section class="operations" aria-labelledby="operations-title" :aria-busy="loading">
    <header class="operations-header">
      <div class="operations-title">
        <h3 id="operations-title">Live overview</h3>
        <v-chip v-if="snapshot?.eventStatus" size="small" :color="snapshot.eventStatus === 'Live' ? 'success' : undefined" variant="tonal">
          {{ statusLabel(snapshot.eventStatus) }}
        </v-chip>
      </div>
      <div class="operations-controls">
        <v-select v-model="raceId" :items="raceOptions" label="Race / distance" density="compact"
          variant="outlined" hide-details :disabled="!catalog.length" />
        <v-btn variant="outlined" prepend-icon="mdi-refresh" :loading="loading" :disabled="!canRefresh" @click="refresh">Refresh</v-btn>
      </div>
    </header>

    <p class="freshness text-body-2" role="status">
      <template v-if="snapshot">
        <strong>{{ stale ? 'Stale data' : loading ? 'Refreshing' : 'Last updated' }}</strong>
        <span> · <time :datetime="snapshot.calculatedAtUtc">{{ formatEventTime(snapshot.calculatedAtUtc, zone, 'second') }}</time> ({{ zone }})</span>
      </template>
      <template v-else-if="loading">Loading race operations…</template>
    </p>

    <v-alert v-if="failure" :type="failure === 'transient' ? 'warning' : 'error'" variant="tonal" role="alert">
      {{ failureText }}
    </v-alert>
    <v-progress-linear v-if="loading && !snapshot" indeterminate color="primary" aria-label="Loading race operations" />

    <template v-if="snapshot">
      <v-alert v-if="!snapshot.races.length" type="info" variant="tonal">No races have been configured for this event.</v-alert>
      <template v-else>
        <div class="overview-grid">
          <section class="surface summary" aria-labelledby="summary-title">
            <h4 id="summary-title">Operational summary</h4>
            <dl class="metrics">
              <div v-for="metric in metrics" :key="metric.key">
                <dt>{{ metric.label }}</dt>
                <dd>{{ number(summaryValue(metric.key)) }}</dd>
              </div>
            </dl>
            <p class="text-body-2 text-medium-emphasis">On-course progress is inferred from accepted crossings and does not confirm a runner’s location.</p>
          </section>

          <section class="surface exceptions" aria-labelledby="exceptions-title">
            <div class="section-heading">
              <h4 id="exceptions-title">Timing exceptions</h4>
              <v-btn size="small" variant="text" color="primary" @click="emit('reviewExceptions')">Review event exceptions</v-btn>
            </div>
            <dl>
              <div v-for="exception in exceptionMetrics" :key="exception.key">
                <dt>{{ exception.label }}</dt>
                <dd>{{ number(snapshot.exceptions[exception.key]) }}</dd>
              </div>
            </dl>
            <p class="text-body-2 text-medium-emphasis">Suspicious clock and ambiguous occurrences are included in unresolved observations.</p>
          </section>
        </div>

        <section class="surface progress" aria-labelledby="progress-title">
          <div class="section-heading"><h4 id="progress-title">Race progress</h4></div>
          <ul class="race-list">
            <li v-for="race in snapshot.races" :key="race.raceId" class="race-row">
              <div class="section-heading">
                <h5>{{ race.name }} <span class="race-distance">· {{ number(race.distanceKm) }} km</span></h5>
                <strong v-if="completion(race) !== null">{{ completion(race) }}% finished</strong>
                <span v-else>{{ race.armed ? 'Completion unavailable' : 'Timing not armed' }}</span>
              </div>
              <v-progress-linear v-if="completion(race) !== null" :model-value="completion(race) ?? 0"
                height="8" color="primary" rounded :aria-label="`${race.name} official finish completion`" />
              <dl class="race-stats">
                <div><dt>Eligible starters</dt><dd>{{ number(race.armed ? race.counts.eligibleStarters : null) }}</dd></div>
                <div><dt>Started</dt><dd>{{ number(race.armed ? race.counts.started : null) }}</dd></div>
                <div><dt>Inferred on course</dt><dd>{{ number(race.armed ? race.counts.active : null) }}</dd></div>
                <div><dt>Official finishers</dt><dd>{{ number(race.armed ? race.counts.finishers : null) }}</dd></div>
                <div v-for="terminal in terminals" :key="terminal"><dt>Official {{ terminal.toUpperCase() }}</dt><dd>{{ number(race.armed ? race.counts[terminal] : null) }}</dd></div>
              </dl>
            </li>
          </ul>
          <p class="text-body-2 text-medium-emphasis">Progress bars show official finishers as a share of eligible starters.</p>
        </section>
      </template>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue'
import { useRaceOperations } from '../../composables/useRaceOperations'
import { useAuthStore } from '../../stores/auth'
import { formatEventTime } from '../../services/eventTime'
import type { EventStatus } from '../../services/events'
import type { OperationsCounts, OperationsExceptions, OperationsRace } from '../../services/raceOperations'

const props = withDefaults(defineProps<{ eventId: string; zone: string; intervalMs?: number }>(),
  { intervalMs: 15_000 })
const emit = defineEmits<{ reviewExceptions: [] }>()
const auth = useAuthStore()
const raceId = ref('')
const catalog = shallowRef<OperationsRace[]>([])
const identity = computed(() => [props.eventId, auth.user?.id, auth.token] as const)
watch(identity, () => {
  catalog.value = []
  raceId.value = ''
}, { flush: 'sync' })

const { snapshot, stale, loading, failure, refresh } = useRaceOperations(() => ({
  eventId: props.eventId,
  raceId: raceId.value,
  accountId: auth.user?.id ?? '',
  enabled: Boolean(auth.token),
  session: auth.token,
}), () => props.intervalMs)

watch(snapshot, value => {
  if (value && !value.raceId) catalog.value = value.races
})
watch(failure, value => {
  if (value === 'expired' || value === 'denied') catalog.value = []
})
const canRefresh = computed(() => !loading.value && failure.value !== 'expired' && failure.value !== 'denied')
const raceOptions = computed(() => [{ value: '', title: 'All races' }, ...catalog.value.map(race => ({
  value: race.raceId, title: `${race.name} · ${number(race.distanceKm)} km`,
}))])
const metrics: { key: keyof OperationsCounts; label: string }[] = [
  { key: 'registered', label: 'Registered' }, { key: 'confirmed', label: 'Confirmed' },
  { key: 'eligibleStarters', label: 'Eligible starters' }, { key: 'started', label: 'Started' },
  { key: 'active', label: 'Inferred on course' }, { key: 'finishers', label: 'Official finishers' },
  { key: 'dns', label: 'Official DNS' }, { key: 'dnf', label: 'Official DNF' }, { key: 'dq', label: 'Official DQ' },
]
const terminals = ['dns', 'dnf', 'dq'] as const
const exceptionMetrics: { key: keyof OperationsExceptions; label: string }[] = [
  { key: 'unresolved', label: 'Unresolved observations' }, { key: 'rejected', label: 'Rejected observations' },
  { key: 'suspiciousClock', label: 'Suspicious clock' }, { key: 'ambiguous', label: 'Ambiguous occurrences' },
  { key: 'missingExpectedSplits', label: 'Missing expected splits' },
]
const failureText = computed(() => {
  switch (failure.value) {
    case 'expired': return 'Your session expired. Sign in again to view race operations.'
    case 'denied': return 'You do not have permission to view race operations.'
    case 'unavailable': return 'This race view is unavailable. Select another race or refresh.'
    default: return snapshot.value ? 'Connection interrupted. Showing the last successful snapshot while retrying.' :
      'Race operations could not be loaded. Retrying automatically.'
  }
})
const formatter = new Intl.NumberFormat()
function number(value?: number | null) {
  return value == null ? 'Unavailable' : formatter.format(value)
}
function statusLabel(value?: EventStatus) {
  return value?.replace(/([a-z])([A-Z])/g, '$1 $2')
}
function summaryValue(key: keyof OperationsCounts) {
  return key === 'registered' || key === 'confirmed' || snapshot.value?.races.some(race => race.armed)
    ? snapshot.value?.counts[key] : null
}
function completion(race: OperationsRace) {
  const { eligibleStarters, finishers } = race.counts
  return race.armed && eligibleStarters > 0 && Number.isFinite(finishers) && finishers <= eligibleStarters
    ? Math.floor(finishers * 100 / eligibleStarters) : null
}
</script>

<style scoped>
.operations { display: grid; gap: 16px; margin-top: 20px; font-variant-numeric: tabular-nums; }
.operations-header, .operations-title, .operations-controls, .section-heading {
  display: flex; align-items: center; gap: 12px; flex-wrap: wrap;
}
.operations-header, .section-heading { justify-content: space-between; }
.operations-title h3 { font-size: 1.45rem; font-weight: 700; }
.operations-controls { flex: 0 1 440px; }
.operations-controls :deep(.v-select) { min-width: min(180px, 100%); }
.freshness:empty { display: none; }
.overview-grid { display: grid; grid-template-columns: minmax(0, 1.6fr) minmax(0, 1fr); gap: 16px; }
.surface { border: 1px solid rgba(var(--v-border-color), .18); border-radius: 12px; background: rgb(var(--v-theme-surface)); padding: 20px; min-width: 0; }
.surface h4 { font-size: 1.075rem; font-weight: 700; }
.metrics { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; margin: 12px 0; }
.metrics div { padding: 10px 12px; border-radius: 8px; background: rgba(var(--v-theme-on-surface), .035); }
.metrics dt, .race-stats dt { font-size: .82rem; overflow-wrap: anywhere; }
.metrics dd { font-weight: 750; font-size: clamp(1.05rem, 2.5vw, 1.7rem); overflow-wrap: anywhere; }
.exceptions dl { margin: 8px 0 10px; }
.exceptions dl div { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; padding: 8px 0; border-bottom: 1px solid rgba(var(--v-border-color), .13); }
.exceptions dd, .race-stats dd { font-weight: 700; }
.race-list { list-style: none; }
.race-row { display: grid; gap: 10px; padding: 14px 0; border-bottom: 1px solid rgba(var(--v-border-color), .15); }
.race-row:last-child { border-bottom: 0; }
.race-row h5 { font-size: 1rem; }
.race-distance { font-weight: 400; }
.race-stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(92px, 1fr)); gap: 8px; }
@media (max-width: 900px) {
  .overview-grid { grid-template-columns: 1fr; }
}
@media (max-width: 520px) {
  .surface { padding: 12px; }
  .operations-controls { flex-basis: 100%; }
  .metrics div { padding: 8px; }
}
</style>
