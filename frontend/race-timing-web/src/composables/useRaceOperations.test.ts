import { flushPromises, mount } from '@vue/test-utils'
import { AxiosError, type AxiosResponse } from 'axios'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { nextTick, reactive } from 'vue'
import { useRaceOperations } from './useRaceOperations'
import { raceOperationsApi, type OperationsSummary } from '../services/raceOperations'

vi.mock('../services/raceOperations', () => ({ raceOperationsApi: { summary: vi.fn() } }))

const summary = (eventId: string, raceId = '') => ({
  eventId, raceId: raceId || null, eventStatus: 'Live', races: [], calculatedAtUtc: '2026-11-30T00:00:00Z',
} as unknown as OperationsSummary)

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(finish => { resolve = finish })
  return { promise, resolve }
}

function denied(status: number) {
  const error = new AxiosError()
  error.response = { status } as AxiosResponse
  return error
}

function dashboard() {
  const scope = reactive({ eventId: 'event-a', raceId: '', accountId: 'account-a', enabled: true })
  let state!: ReturnType<typeof useRaceOperations>
  const wrapper = mount({ setup() { state = useRaceOperations(() => ({ ...scope }), () => 15_000); return () => null } })
  mounted.push(wrapper)
  return { scope, state, wrapper }
}

let hidden: boolean
const mounted: { unmount: () => void }[] = []
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] })
  hidden = false
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden)
  vi.mocked(raceOperationsApi.summary).mockImplementation(async (eventId, raceId) => summary(eventId, raceId))
})
afterEach(() => {
  mounted.splice(0).forEach(wrapper => wrapper.unmount())
  vi.useRealTimers()
})

it('loads immediately, refreshes manually and schedules a 15-second poll with no overlapping requests', async () => {
  const pending = deferred<OperationsSummary>()
  vi.mocked(raceOperationsApi.summary).mockReturnValueOnce(pending.promise)
  const { state, wrapper } = dashboard()
  expect(state.loading.value).toBe(true)
  await state.refresh()
  await vi.advanceTimersByTimeAsync(10_000)
  expect(raceOperationsApi.summary).toHaveBeenCalledTimes(1)
  pending.resolve(summary('event-a'))
  await flushPromises()
  expect(state.snapshot.value?.eventStatus).toBe('Live')
  await state.refresh()
  await vi.advanceTimersByTimeAsync(14_999)
  expect(raceOperationsApi.summary).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(1)
  expect(raceOperationsApi.summary).toHaveBeenCalledTimes(3)
  wrapper.unmount()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(raceOperationsApi.summary).toHaveBeenCalledTimes(3)
})

it('aborts and fences an obsolete response after race, event and account changes', async () => {
  const pending = deferred<OperationsSummary>()
  vi.mocked(raceOperationsApi.summary).mockReturnValueOnce(pending.promise)
  const { scope, state } = dashboard()
  const signal = vi.mocked(raceOperationsApi.summary).mock.calls[0]![2]
  scope.raceId = 'race-b'
  await flushPromises()
  expect(signal.aborted).toBe(true)
  expect(state.snapshot.value?.raceId).toBe('race-b')
  pending.resolve(summary('event-a'))
  await flushPromises()
  expect(state.snapshot.value?.raceId).toBe('race-b')
  scope.eventId = 'event-b'
  scope.raceId = ''
  expect(state.snapshot.value).toBeUndefined()
  await flushPromises()
  expect(state.snapshot.value?.eventId).toBe('event-b')
  scope.accountId = 'account-b'
  scope.enabled = false
  expect(state.snapshot.value).toBeUndefined()
  await flushPromises()
  scope.enabled = true
  await flushPromises()
  expect(state.snapshot.value?.eventId).toBe('event-b')
})

it('retains a stale snapshot during transport failures and recovers after bounded backoff', async () => {
  const { state } = dashboard()
  await flushPromises()
  vi.mocked(raceOperationsApi.summary).mockRejectedValueOnce(new TypeError('network lost'))
  await vi.advanceTimersByTimeAsync(15_000)
  expect(state.snapshot.value?.eventId).toBe('event-a')
  expect(state.stale.value).toBe(true)
  expect(state.failure.value).toBe('transient')
  await vi.advanceTimersByTimeAsync(29_999)
  expect(raceOperationsApi.summary).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(1)
  expect(state.stale.value).toBe(false)
  expect(state.failure.value).toBeUndefined()
})

it.each([[401, 'expired'], [403, 'denied'], [404, 'unavailable']])('clears prior protected data for HTTP %s', async (status, failure) => {
  const { state } = dashboard()
  await flushPromises()
  vi.mocked(raceOperationsApi.summary).mockRejectedValueOnce(denied(status))
  await state.refresh()
  expect(state.snapshot.value).toBeUndefined()
  expect(state.failure.value).toBe(failure)
  await vi.advanceTimersByTimeAsync(90_000)
  expect(raceOperationsApi.summary).toHaveBeenCalledTimes(2)
})

it('suspends hidden-page polling and refreshes immediately on visibility recovery', async () => {
  const { state } = dashboard()
  await flushPromises()
  hidden = true
  document.dispatchEvent(new Event('visibilitychange'))
  await vi.advanceTimersByTimeAsync(45_000)
  expect(raceOperationsApi.summary).toHaveBeenCalledTimes(1)
  expect(state.stale.value).toBe(true)
  hidden = false
  document.dispatchEvent(new Event('visibilitychange'))
  await flushPromises()
  await nextTick()
  expect(raceOperationsApi.summary).toHaveBeenCalledTimes(2)
  expect(state.stale.value).toBe(false)
})
