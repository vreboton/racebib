import { flushPromises, shallowMount } from '@vue/test-utils'
import { AxiosError, type AxiosResponse } from 'axios'
import { createPinia } from 'pinia'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import RunnerTracking from './RunnerTracking.vue'
import { useAuthStore } from '../../stores/auth'
import { runnerOperationsApi, type RunnerHistory, type RunnerPage, type RunnerProgress } from '../../services/raceOperations'

vi.mock('../../services/raceOperations', () => ({ runnerOperationsApi: { list: vi.fn(), detail: vi.fn() } }))
const visit = (id: string, sequence: number, crossingAtUtc: string | null) => ({
  occurrenceId: id, sequence, name: 'Shared Ridge', crossingAtUtc, distanceKm: sequence * 5,
  gunElapsedMicroseconds: crossingAtUtc ? 20_000_000 : null,
  netElapsedMicroseconds: null, segmentMicroseconds: null, cutoff: null,
})
const timestamp = '2026-11-30T00:00:00Z'
const visits = [visit('earlier', 1, null), visit('accepted', 2, timestamp), visit('future', 3, null)]
const row = (id: string): RunnerProgress => ({
  registrationId: id, bibNumber: '0042', name: 'Duplicate Name', raceId: 'race', raceName: '60K',
  waveId: 'wave', waveName: 'Wave B', classification: 'Pending', registrationStatus: 'Confirmed',
  started: true, active: true, last: visits[1]!, nextExpected: visits[2]!, officialGunAtUtc: timestamp,
  individualStartAtUtc: null, elapsedMicroseconds: 20_000_000, resultsBasis: 'Gun', finishAtUtc: null,
  missingOccurrenceIds: ['earlier'], unresolvedObservations: 1,
})
const history = (id: string): RunnerHistory => ({
  eventId: 'event', registrationId: id, eventStatus: 'Live', calculatedAtUtc: timestamp, runner: row(id),
  cutoffBasis: 'Gun', unresolvedWithoutOccurrence: 1, visits: visits.map(timing => ({ timing, unresolvedObservations: 0 })),
})
const page = (eventId: string, raceId: string | undefined, offset: number, limit: number): RunnerPage => ({
  eventId, raceId: raceId ?? null, offset, limit, eventStatus: 'Live', calculatedAtUtc: timestamp,
  total: 30, races: [{ raceId: 'race', name: '60K' }], items: [row('first'), row('second')],
})
beforeEach(() => {
  vi.mocked(runnerOperationsApi.list).mockImplementation(async (id, filters) => page(id, filters.raceId, filters.offset, filters.limit))
  vi.mocked(runnerOperationsApi.detail).mockImplementation(async (_event, id) => history(id))
})
afterEach(() => vi.useRealTimers())
function mountTracking() {
  const pinia = createPinia()
  const auth = useAuthStore(pinia)
  auth.user = { id: 'account', email: null, displayName: null, roles: [], organizerMemberships: [] }
  auth.token = 'session'
  const wrapper = shallowMount(RunnerTracking, { props: { eventId: 'event', zone: 'UTC' }, global: {
    plugins: [pinia], stubs: {
      'v-btn': { template: '<button><slot /></button>' },
      'v-text-field': { name: 'TestField', props: ['label'], emits: ['update:modelValue'], template: '<div />' },
      'v-select': { name: 'TestSelect', props: ['label'], emits: ['update:modelValue'], template: '<div />' },
      'v-alert': { template: '<div><slot /></div>' },
    },
  } })
  const click = (text: string) => wrapper.findAll('button').find(button => button.text() === text)!.trigger('click')
  return { wrapper, auth, click }
}
it('uses server pagination, debounced exact bib and name fields, and official classification filtering', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  const { wrapper, click } = mountTracking()
  await flushPromises()
  expect(wrapper.text()).toContain('Inferred on course')
  await click('Next')
  await flushPromises()
  expect(runnerOperationsApi.list).toHaveBeenLastCalledWith('event', expect.objectContaining({ offset: 15 }), expect.any(AbortSignal))
  const fields = wrapper.findAllComponents({ name: 'TestField' })
  fields[0]!.vm.$emit('update:modelValue', '0042')
  fields[1]!.vm.$emit('update:modelValue', 'Duplicate')
  await flushPromises()
  await vi.advanceTimersByTimeAsync(299)
  expect(runnerOperationsApi.list).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(1)
  expect(runnerOperationsApi.list).toHaveBeenLastCalledWith('event',
    expect.objectContaining({ bib: '0042', search: 'Duplicate', offset: 0 }), expect.any(AbortSignal))
  const selects = wrapper.findAllComponents({ name: 'TestSelect' })
  selects[0]!.vm.$emit('update:modelValue', 'race')
  selects[1]!.vm.$emit('update:modelValue', 'Dq')
  await flushPromises()
  expect(runnerOperationsApi.list).toHaveBeenLastCalledWith('event',
    expect.objectContaining({ raceId: 'race', status: 'Dq' }), expect.any(AbortSignal))
  wrapper.unmount()
})

it('renders repeated history with missing earlier and future visits and clears it after access denial', async () => {
  const { wrapper, click } = mountTracking()
  await flushPromises()
  await wrapper.findAll('.runner-button')[1]!.trigger('click')
  await flushPromises()
  expect(runnerOperationsApi.detail).toHaveBeenLastCalledWith('event', 'second', expect.any(AbortSignal))
  expect(wrapper.findAll('.visits li')).toHaveLength(3)
  expect(wrapper.text()).toContain('Missing earlier split')
  expect(wrapper.text()).toContain('Ahead of recorded progress')
  const denial = new AxiosError()
  denial.response = { status: 403 } as AxiosResponse
  vi.mocked(runnerOperationsApi.detail).mockRejectedValueOnce(denial)
  await click('Refresh')
  await flushPromises()
  expect(wrapper.text()).toContain('do not have permission')
  expect(wrapper.find('.history').exists()).toBe(false)
  expect(wrapper.find('.runner-list').exists()).toBe(false)
  wrapper.unmount()
})

it('aborts pending detail on account and event switches and never displays the obsolete runner', async () => {
  let deliver!: (value: RunnerHistory) => void
  vi.mocked(runnerOperationsApi.detail).mockReturnValueOnce(new Promise(resolve => { deliver = resolve }))
  const { wrapper, auth } = mountTracking()
  await flushPromises()
  await wrapper.findAll('.runner-button')[0]!.trigger('click')
  await flushPromises()
  const signal = vi.mocked(runnerOperationsApi.detail).mock.calls[0]![2]
  auth.user = { ...auth.user!, id: 'replacement' }
  await wrapper.setProps({ eventId: 'other' })
  await flushPromises()
  expect(signal.aborted).toBe(true)
  deliver(history('first'))
  await flushPromises()
  expect(wrapper.find('.history').exists()).toBe(false)
  expect(runnerOperationsApi.list).toHaveBeenLastCalledWith('other', expect.anything(), expect.any(AbortSignal))
  wrapper.unmount()
})


it('hides details when a refreshed filter page no longer contains the selected registration', async () => {
  const { wrapper, click } = mountTracking()
  await flushPromises()
  await wrapper.findAll('.runner-button')[0]!.trigger('click')
  await flushPromises()
  expect(wrapper.find('.history').exists()).toBe(true)
  vi.mocked(runnerOperationsApi.list).mockResolvedValueOnce({ ...page('event', undefined, 0, 15), items: [row('second')] })
  await click('Refresh')
  await flushPromises()
  expect(wrapper.find('.history').exists()).toBe(false)
  expect(runnerOperationsApi.detail).toHaveBeenCalledTimes(1)
  wrapper.unmount()
})
