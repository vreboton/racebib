import { computed, onMounted, onUnmounted, ref, shallowRef } from 'vue'
import { activeMessages, Highlights, latest, modes, readScreen, retryMs, type Mode, type Snapshot } from '../services/liveTv'

export function useLiveTv(eventId: string, publicView: boolean) {
  const snapshot = shallowRef<Snapshot>()
  const mode = ref<Mode>('overview')
  const visits = ref<Record<Mode, number>>({ overview: 0, finishers: 0, leaderboard: 0, checkpoints: 0, announcements: 0 })
  const now = ref(Date.now())
  const received = ref(0)
  const failed = ref(false)
  const denied = ref(false)
  const notLive = ref(false)
  const elapsedMs = ref(0)
  const manual = ref<boolean>()
  const settings = computed(() => snapshot.value?.settings)
  const paused = computed(() => manual.value ?? !settings.value?.automatic)
  const interval = computed(() => (settings.value?.rotationSeconds ?? 20) * 1000)
  const stale = computed(() => !snapshot.value || failed.value ||
    now.value - received.value > (settings.value!.refreshSeconds + 12) * 1000)
  // Preserve the list between clock ticks. Polls supply new objects even for unchanged notices.
  const active = computed<Snapshot['messages']>(previous => {
    const items = activeMessages(snapshot.value?.messages ?? [], now.value)
    return previous && items.length === previous.length && items.every((m, i) => m === previous[i])
      ? previous : items
  })
  const emergencies = computed(() => active.value.filter(m => m.priority === 'Emergency'))
  const ticker = computed(() => emergencies.value.length ? emergencies.value : active.value)
  const emergency = computed(() => emergencies.value[Math.floor(now.value / 15000) % emergencies.value.length])
  const recent = computed(() => latest(snapshot.value?.races ?? []))
  const arrivals = computed(() => {
    const races = snapshot.value?.races ?? []
    if (!races.some(r => r.updates)) return recent.value
    return races.flatMap(r => (r.updates ?? []).map(update => ({ ...update, race: r.name })))
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || a.finish.key.localeCompare(b.finish.key))
  })
  const highlights = new Highlights()
  const spotlightKey = ref('')
  const spotlight = computed(() => arrivals.value.find(r => r.finish.key === spotlightKey.value))
  const importantKey = ref('')
  const important = computed(() => active.value.find(m => m.id === importantKey.value))
  const seenNotices = new Set<string>()
  let nextInterrupt = 0
  let remaining = 0
  let last = Date.now()
  let clockOffset = 0
  let controller: AbortController | undefined
  let pollTimer: ReturnType<typeof setTimeout>
  let tickTimer: ReturnType<typeof setInterval>
  let failures = 0
  let stopped = false

  function change(next: Mode) {
    if (!settings.value || !modes(settings.value).includes(next)) return
    visits.value[mode.value]++
    mode.value = next
    elapsedMs.value = 0
  }
  function step(by: number) {
    if (!settings.value) return
    const list = modes(settings.value)
    change(list[(list.indexOf(mode.value) + by + list.length) % list.length]!)
  }
  function tick() {
    const time = Date.now()
    const delta = Math.min(Math.max(0, time - last), 1000)
    last = time
    now.value = time + clockOffset
    if (!settings.value || emergency.value) return
    if (stale.value) {
      spotlightKey.value = importantKey.value = ''
      highlights.keys = []
    }
    if (spotlight.value || important.value) {
      remaining -= delta
      if (remaining > 0) return
      spotlightKey.value = importantKey.value = ''
      nextInterrupt = time + Math.max(10000, interval.value)
    }
    if (!stale.value && time >= nextInterrupt) {
      if (highlights.keys.length) {
        spotlightKey.value = highlights.keys.shift()!
        remaining = 7000
        return
      }
      if (settings.value.priority) {
        const notice = active.value.find(m => m.priority === 'Important' && !seenNotices.has(m.id + ':' + m.revision))
        if (notice) {
          importantKey.value = notice.id
          seenNotices.add(notice.id + ':' + notice.revision)
          remaining = 10000
          return
        }
      }
    }
    if (!paused.value) {
      elapsedMs.value += delta
      if (elapsedMs.value >= interval.value) step(1)
    }
  }
  async function poll() {
    if (controller || stopped) return
    clearTimeout(pollTimer)
    controller = new AbortController()
    try {
      const { data } = await readScreen(eventId, publicView,
        publicView ? null : sessionStorage.getItem('racebib.accessToken'), controller.signal)
      if (stopped) return
      const recovering = stale.value
      const list = modes(data.settings)
      if (!snapshot.value || !list.includes(mode.value)) {
        mode.value = list[0]!
        elapsedMs.value = 0
      }
      if (settings.value?.automatic !== data.settings.automatic) manual.value = undefined
      const changedRaces = snapshot.value?.races.map(r => r.id).join() !== data.races.map(r => r.id).join()
      snapshot.value = data
      const revisions = new Set(data.messages.map(m => m.id + ':' + m.revision))
      for (const key of seenNotices) if (!revisions.has(key)) seenNotices.delete(key)
      const allow = !recovering && !changedRaces && data.settings.highlights && list.includes('finishers')
      highlights.update(arrivals.value, allow)
      if (!allow || !spotlight.value) spotlightKey.value = ''
      if (!data.settings.priority || !important.value) importantKey.value = ''
      failures = 0
      failed.value = denied.value = false
      clockOffset = Date.parse(data.serverUtc) - Date.now()
      now.value = received.value = Date.parse(data.serverUtc)
    } catch (err) {
      if (stopped) return
      failed.value = true
      failures++
      const response = (err as { response?: { status: number; data?: { code?: string } } }).response
      const status = response?.status ?? 0
      if ([401, 403, 404, 422].includes(status)) {
        if (status !== 422) {
          stopped = true
          clearInterval(tickTimer)
          if (!publicView) sessionStorage.removeItem('tv-view:' + eventId)
        }
        notLive.value = !publicView && response?.data?.code === 'event_not_live'
        denied.value = true
        snapshot.value = undefined
      }
    } finally {
      controller = undefined
      if (!stopped) pollTimer = setTimeout(poll, failures ? retryMs(failures) : (settings.value?.refreshSeconds ?? 15) * 1000)
    }
  }
  function offline() { failed.value = true }
  function scheduleStart() {
    if (controller || stopped) return
    clearTimeout(pollTimer)
    pollTimer = setTimeout(poll, Math.floor(Math.random() * 2500))
  }
  function reconnect() {
    if (document.visibilityState === 'visible' &&
      (stale.value || Date.now() + clockOffset - received.value >= 15000)) scheduleStart()
  }
  onMounted(() => {
    tickTimer = setInterval(tick, 250)
    window.addEventListener('offline', offline)
    window.addEventListener('online', reconnect)
    document.addEventListener('visibilitychange', reconnect)
    scheduleStart()
  })
  onUnmounted(() => {
    stopped = true
    controller?.abort()
    clearInterval(tickTimer)
    clearTimeout(pollTimer)
    window.removeEventListener('offline', offline)
    window.removeEventListener('online', reconnect)
    document.removeEventListener('visibilitychange', reconnect)
  })
  return { snapshot, mode, visits, paused, stale, denied, notLive, active, emergency, spotlight, important, recent, now,
    change, step, toggle: () => { manual.value = !paused.value }, ticker }
}
