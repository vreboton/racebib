<template>
  <main ref="root" class="screen" :class="{ light: data?.settings.theme === 'light' }" @pointermove="wake" @click="wake">
    <section class="canvas" :class="{ operating: controls }">
      <header>
        <div class="crest" aria-hidden="true"><svg viewBox="0 0 64 64"><path d="M3 50 25 12l9 16 7-12 20 34H45l-5-8-5 8H19l9-15-3-5-12 20Z" fill="currentColor"/></svg></div>
        <div class="event">
          <small v-if="data?.settings.branding && data.organizer">{{ data.organizer }}</small>
          <h1 v-fit>{{ data?.name || 'Live TV' }}</h1>
        </div>
        <time v-if="!denied" class="clock">{{ raceElapsed }}</time>
        <div class="connection">
          <div class="status" :class="{ stale }"><i></i>{{ denied ? 'Unavailable' : stale ? (data ? 'Stale data' : 'Offline') : 'Connected' }}</div>
          <time v-if="data">Updated {{ clock(data.generated) }}</time>
        </div>
      </header>
      <nav v-if="controls" @focusin="holdControls" @focusout="wake" @click.stop @pointermove.stop="wake" aria-label="Display controls">
        <button v-if="preview" @click="$emit('close')">Close preview</button>
        <button @click="fullscreen">Fullscreen</button>
        <template v-if="data">
          <button @click="step(-1)">Previous</button>
          <button @click="toggle">{{ paused ? 'Resume' : 'Pause' }}</button>
          <button @click="step(1)">Next</button>
          <select aria-label="Display mode" :value="mode" @change="change(($event.target as HTMLSelectElement).value as Mode)">
            <option v-for="m in modes(data.settings)" :key="m" :value="m">{{ labels[m] }}</option>
          </select>
        </template>
      </nav>
      <div v-if="!data" class="empty">
        <h2>{{ denied ? 'Live display unavailable' : 'Waiting for race data' }}</h2>
        <p v-if="notLive">This event is not live. Live race updates are currently unavailable.</p>
        <p v-else>{{ denied ? 'Check access with the organizer and reopen the display.' : 'Connecting to RaceBib…' }}</p>
      </div>
      <template v-else>
        <div class="heading">
          <h2>{{ heading }}</h2>
          <span>{{ context }}</span>
        </div>
        <Transition name="fade" mode="out-in">
          <section v-if="notice" :key="notice.id" class="hero" :class="notice.priority.toLowerCase()">
            <small>{{ notice.priority === 'Normal' ? 'Event notice' : notice.priority }} · {{ raceName(notice.raceId) }}</small>
            <h3 :class="{ compact: notice.title.length > 42 }">{{ notice.title }}</h3>
            <p :class="{ compact: notice.message.length > 140 }">{{ notice.message }}</p>
          </section>
          <section v-else-if="spotlight" :key="spotlight.finish.key" class="hero highlight">
            <small v-fit>{{ spotlight.race }} · {{ spotlight.finish.category || 'Open' }} · Bib {{ spotlight.finish.bib }}</small>
            <h3 v-fit dir="auto">{{ runnerName(spotlight.finish) }}</h3>
            <div class="finish-time">
              <strong>{{ elapsed(spotlight.finish.elapsed) }}</strong>
              <span>{{ result(spotlight.finish) }} · {{ clock(spotlight.finish.finish) }}</span>
            </div>
          </section>
          <section v-else-if="mode === 'overview'" key="overview" class="overview">
            <div class="stats">
              <div v-for="stat in stats" :key="stat[0]"><small>{{ stat[0] }}</small><strong>{{ stat[1] }}</strong></div>
            </div>
            <div class="completion">
              <div><small>Accepted finishes / starters</small><strong>{{ percentage }}%</strong></div>
              <div class="track"><i :style="{ width: percentage + '%' }"></i></div>
              <p>{{ counts.official }} officially finished · Other counts provisional</p>
            </div>
            <div class="race-strip" v-if="focus">
              <div><small>Race</small><b>{{ focus.race.name }}</b></div>
              <div><small>Registered</small><b>{{ focus.race.registered }}</b></div>
              <div><small>Started</small><b>{{ focus.race.started }}</b></div>
              <div><small>On course</small><b>{{ focus.race.onCourse }}</b></div>
              <div><small>Finishers</small><b>{{ focus.race.finished }}</b></div>
              <div><small>{{ focus.start?.name || 'Gun' }} · elapsed</small><b>{{ since(focus.start?.at) }}</b></div>
            </div>
            <div v-else class="empty">No active races</div>
          </section>
          <section v-else-if="mode === 'finishers'" key="finishers" class="results finishers">
            <div class="line legend">
              <span>Bib Number</span><span>Runner Name</span><span>Race Category</span><span>Elapsed Time</span>
            </div>
            <div class="line competitor" v-for="{ race, finish: f } in competitors" :key="f.key">
              <strong v-fit>{{ f.bib }}</strong>
              <b v-fit class="finisher-name" dir="auto">{{ runnerName(f) }}</b>
              <div class="race-category" v-fit>{{ race }} · {{ f.category || 'Open' }}</div>
              <div class="finish-result"><strong>{{ elapsed(f.elapsed) }}</strong><small>{{ result(f) }}</small></div>
            </div>
            <div v-if="!competitors.length" class="empty">Waiting for accepted finishes</div>
          </section>
          <section v-else-if="mode === 'leaderboard'" key="leaderboard" class="results">
            <div class="line legend">
              <span>Bib</span><span>Runner</span><span>Rank / division</span>
              <span>Checkpoint</span><span>Elapsed</span><span>Status</span>
            </div>
            <div class="line competitor" v-for="f in leaders" :key="f.key">
              <strong>{{ f.bib }}</strong>
              <div class="identity"><b>{{ runnerName(f) }}</b></div>
              <span>{{ '#' + f.rank }}{{ f.division ? ' · ' + f.division : '' }}</span>
              <span v-fit>{{ 'checkpoint' in f ? f.checkpoint : 'Finish' }}</span>
              <strong>{{ elapsed(f.elapsed) }}</strong><span>{{ result(f) }}</span>
            </div>
            <div v-if="!leaders.length" class="empty">Waiting for accepted crossings</div>
          </section>
          <section v-else-if="mode === 'checkpoints' && station" key="checkpoint" class="checkpoint">
            <div class="point">
              <small>Checkpoint {{ station.point.sequence }} · {{ station.point.distanceKm }} km</small>
              <h3>{{ station.point.name }}</h3>
              <strong>{{ station.point.passed }}</strong><small>Runners through</small>
              <p>Latest crossing · {{ clock(station.point.latest) }}</p>
              <p>Cutoff · {{ cutoff }}</p>
            </div>
            <div class="arrivals">
              <small>Recent accepted crossings</small>
              <div v-for="row in station.point.arrivals" :key="row.bib + row.at">
                <strong>{{ row.bib }}</strong><b>{{ row.name || 'Runner' }}</b><time>{{ clock(row.at) }}</time>
              </div>
              <p v-if="!station.point.arrivals.length">Waiting for arrivals</p>
              <p>Recorded crossings · Offline uploads can arrive later</p>
            </div>
          </section>
          <section v-else :key="mode" class="empty">{{ mode === 'checkpoints' ? 'Waiting for armed checkpoints' : 'No active announcements' }}</section>
        </Transition>
      </template>
      <LiveTvTicker v-if="data" :messages="tickerItems" />
    </section>
  </main>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, type ObjectDirective } from 'vue'
import LiveTvTicker from './LiveTvTicker.vue'
import { useLiveTv } from '../../composables/useLiveTv'
import { elapsed, labels, modes, totals, type Finish, type Mode, type TvRace } from '../../services/liveTv'
import { formatCutoff } from '../../services/cutoff'

const props = defineProps<{ eventId: string; publicView: boolean; preview?: boolean }>()
const emit = defineEmits<{ close: [] }>()
const { snapshot: data, mode, visits, paused, stale, denied, notLive, active, emergency, spotlight, important,
  recent, now, change, step, toggle, ticker } = useLiveTv(props.eventId, props.publicView)
function runnerName(finish: Pick<Finish, 'name' | 'bib'>) { return finish.name?.trim() || 'Bib ' + finish.bib }

// Fit the rendered glyphs rather than estimating width by character count.
const observers = new WeakMap<HTMLElement, ResizeObserver>()
function fitText(el: HTMLElement) {
  if (!el.clientWidth || !el.clientHeight) return
  el.style.removeProperty('font-size')
  const fits = () => el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth
  if (fits()) return
  let high = parseFloat(getComputedStyle(el).fontSize)
  // Keep names readable across the fixed 16:9 canvas. CSS wraps even unbroken names.
  const minimum = el.matches('.highlight h3') ? Math.max(32, high * 0.44)
    : el.matches('.finisher-name') ? Math.max(16, high * 0.56) : 12
  let low = Math.min(high, minimum)
  while (high - low > 0.25) {
    const mid = (high + low) / 2
    el.style.fontSize = mid + 'px'
    if (fits()) low = mid
    else high = mid
  }
  el.style.fontSize = low + 'px'
}
const vFit: ObjectDirective<HTMLElement> = {
  mounted(el) {
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => fitText(el))
    observers.set(el, observer)
    observer.observe(el)
    fitText(el)
  },
  updated(el, _binding, vnode, previous) {
    if (vnode.children !== previous?.children) fitText(el)
  },
  unmounted(el) { observers.get(el)?.disconnect() },
}
const root = ref<HTMLElement>()
const controls = ref(false)
let hide: ReturnType<typeof setTimeout>
function holdControls() { clearTimeout(hide) }
function wake() {
  controls.value = true
  clearTimeout(hide)
  hide = setTimeout(() => {
    if (!root.value?.querySelector('nav:focus-within')) controls.value = false
  }, 3500)
}
async function fullscreen() {
  if (document.fullscreenElement) await document.exitFullscreen()
  else await root.value?.requestFullscreen?.()
}
function keys(e: KeyboardEvent) {
  if (e.key === 'Tab') wake()
  if (e.target instanceof HTMLSelectElement || e.target instanceof HTMLButtonElement || e.ctrlKey || e.altKey || e.metaKey) return
  if (e.code === 'Space') { e.preventDefault(); toggle() }
  else if (e.key === 'ArrowRight') step(1)
  else if (e.key === 'ArrowLeft') step(-1)
  else if (e.key === 'f') void fullscreen()
  else if (props.preview && e.key === 'Escape') emit('close')
  else return
  wake()
}
onMounted(() => {
  window.addEventListener('keydown', keys)
  if (props.preview) wake()
})
onUnmounted(() => { clearTimeout(hide); window.removeEventListener('keydown', keys) })
const formatter = computed(() => new Intl.DateTimeFormat('en-GB', {
  timeZone: data.value?.zone ?? 'UTC', hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit',
}))
function clock(at?: number | string | null) { return at ? formatter.value.format(new Date(at)) : '—' }
function since(at?: string) { return at ? elapsed((now.value - Date.parse(at)) * 1000) : '—' }
function result(f: Pick<Finish, 'official'>) { return f.official ? 'Official' : 'Provisional' }
const races = computed(() => data.value?.races ?? [])
const headerStart = computed(() => {
  const longest = races.value.reduce<TvRace | undefined>((best, race) =>
    !best || (race.distanceKm ?? 0) > (best.distanceKm ?? 0) ? race : best, undefined)
  // Snapshot starts are current official declarations, ordered by gun time.
  const gun = longest?.starts[0]?.at ?? longest?.scheduledGunUtc
  return gun ? Date.parse(gun) : NaN
})
const raceElapsed = computed(() => Number.isFinite(headerStart.value)
  ? elapsed(Math.max(0, now.value - headerStart.value) * 1000) : '00:00:00')
function raceName(id: string | null) {
  if (id == null) return 'All races'
  return races.value.find(r => r.id === id)?.name.trim() || 'Race unavailable'
}
const tickerItems = computed(() => ticker.value.map(item => ({
  ...item, raceName: item.raceId == null ? null : raceName(item.raceId),
})))
function pick<T>(list: T[], index: number) { return list[index % list.length] }
const focus = computed(() => pick(races.value.flatMap(race => (race.starts.length ? race.starts : [undefined])
  .map(start => ({ race, start }))), visits.value.overview))
const board = computed(() => pick(races.value.flatMap(race => race.boards
  .filter(b => (b.standings ?? b.rows).length || b.division === 'Overall').map(b => ({ race, ...b }))), visits.value.leaderboard))
const station = computed(() => pick(races.value.flatMap(race => race.checkpoints.flatMap(point =>
  (point.cutoffDurationSeconds && race.cutoffBasis === 'Gun' && race.starts.length ? race.starts : [undefined])
    .map(start => ({ race, point, start })))), visits.value.checkpoints))
const cutoff = computed(() => formatCutoff(station.value?.point.cutoffDurationSeconds,
  station.value?.start?.at, data.value?.zone ?? 'UTC', station.value?.race.cutoffBasis === 'Net' ? 'Individual start' : 'Gun pending'))
const competitors = computed(() => recent.value.slice(0, 6))
const leaders = computed(() => board.value?.standings ??
  board.value?.rows.filter(f => f.elapsed != null && f.elapsed >= 0)
    .map((f, _, rows) => ({ ...f, rank: rows.findIndex(row => row.elapsed === f.elapsed) + 1 })) ?? [])
const counts = computed(() => totals(races.value))
const percentage = computed(() => counts.value.started ? Math.round(counts.value.finished * 100 / counts.value.started) : 0)
const stats = computed(() => {
  const c = counts.value
  return [['Registered', c.registered], ['Checked in', c.checkedIn], ['Started', c.started], ['On course', c.onCourse],
    ['Finishers', c.finished], ['DNS', c.dns], ['DNF', c.dnf], ['DQ', c.dq]]
})
const notice = computed(() => emergency.value ?? (spotlight.value ? undefined : important.value ??
  (mode.value === 'announcements' ? pick(active.value, visits.value.announcements) : undefined)))
const heading = computed(() => emergency.value ? 'Emergency' : spotlight.value ? 'Finish spotlight' : important.value ? 'Important' : labels[mode.value])
const context = computed(() => {
  if (notice.value || spotlight.value) return ''
  if (mode.value === 'leaderboard' && board.value) return [board.value.race.name, board.value.division,
    board.value.race.basis === 'Net' ? 'Net finish · Gun splits' : 'Gun times · Provisional order'].join(' / ')
  if (mode.value === 'checkpoints' && station.value) return [station.value.race.name, station.value.start?.name].filter(Boolean).join(' / ')
  return races.value.length + (races.value.length === 1 ? ' race' : ' races')
})
</script>
<style scoped src="./live-tv.css"></style>
