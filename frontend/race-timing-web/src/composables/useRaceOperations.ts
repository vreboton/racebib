import { isAxiosError } from 'axios'
import { computed, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import { raceOperationsApi } from '../services/raceOperations'

type Failure = 'expired' | 'denied' | 'unavailable' | 'transient'

interface Scope { eventId: string; raceId: string; accountId: string; enabled: boolean }

export function useRaceOperations(scope: () => Scope, interval: () => number) {
  return useRaceSnapshot(scope, interval, async (current, signal) => {
    const data = await raceOperationsApi.summary(current.eventId, current.raceId, signal)
    return data.eventId === current.eventId && (data.raceId ?? '') === current.raceId ? data : undefined
  })
}

export function useRaceSnapshot<S extends Scope, T>(scope: () => S, interval: () => number,
  load: (scope: S, signal: AbortSignal) => Promise<T | undefined>) {
  const snapshot = shallowRef<T>()
  const snapshotAge = ref(0)
  const loading = ref(false)
  const failure = ref<Failure>()
  const stale = computed(() => Boolean(snapshot.value && (failure.value === 'transient' || snapshotAge.value >= interval() * 2)))
  let controller: AbortController | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let freshnessTimer: ReturnType<typeof setInterval> | undefined
  let lastSuccess = 0
  let failures = 0
  let mounted = false

  function stopTimer() {
    clearTimeout(timer)
    timer = undefined
  }

  function abort() {
    stopTimer()
    controller?.abort()
    controller = undefined
    loading.value = false
  }

  function reset() {
    abort()
    snapshot.value = undefined
    snapshotAge.value = 0
    failure.value = undefined
    failures = 0
  }

  function checkFreshness() {
    if (snapshot.value) snapshotAge.value = performance.now() - lastSuccess
  }

  async function refresh() {
    const current = scope()
    if (!mounted || !current.enabled || !current.accountId || document.hidden || controller) return
    stopTimer()
    const request = new AbortController()
    const started = performance.now()
    controller = request
    loading.value = true
    try {
      const data = await load(current, request.signal)
      if (request !== controller) return
      if (data === undefined) {
        reset()
        failure.value = 'unavailable'
        return
      }
      snapshot.value = data
      lastSuccess = performance.now()
      snapshotAge.value = 0
      failure.value = undefined
      failures = 0
    } catch (cause) {
      if (request !== controller) return
      const status = isAxiosError(cause) ? cause.response?.status : undefined
      if (status === 401 || status === 403 || (status && status < 500 && status !== 408 && status !== 429)) {
        reset()
        failure.value = status === 401 ? 'expired' : status === 403 ? 'denied' : 'unavailable'
      } else {
        failure.value = 'transient'
        failures += 1
      }
    } finally {
      if (request === controller) {
        controller = undefined
        loading.value = false
        if (!document.hidden) {
          const cadence = interval()
          const delay = failures ? Math.max(cadence, Math.min(60_000, cadence * 2 ** Math.min(failures, 4))) :
            Math.max(0, cadence - (performance.now() - started))
          timer = setTimeout(refresh, delay)
        }
      }
    }
  }

  function onVisibility() {
    if (document.hidden) abort()
    else {
      checkFreshness()
      if (failure.value !== 'expired' && failure.value !== 'denied') void refresh()
    }
  }

  watch(scope, () => { reset(); queueMicrotask(() => void refresh()) }, { flush: 'sync' })
  onMounted(() => {
    mounted = true
    document.addEventListener('visibilitychange', onVisibility)
    freshnessTimer = setInterval(checkFreshness, 1000)
    void refresh()
  })
  onUnmounted(() => {
    mounted = false
    document.removeEventListener('visibilitychange', onVisibility)
    clearInterval(freshnessTimer)
    abort()
  })

  return { snapshot, stale, loading, failure, refresh }
}
