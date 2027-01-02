import { flushPromises, shallowMount } from '@vue/test-utils'
import { AxiosError, type AxiosResponse } from 'axios'
import { createPinia } from 'pinia'
import { beforeEach, expect, it, vi } from 'vitest'
import AidStationMonitor from './AidStationMonitor.vue'
import { useAuthStore } from '../../stores/auth'
import { raceOperationsApi, type OperationsRace, type OperationsSummary } from '../../services/raceOperations'

vi.mock('../../services/api', () => ({ api: { get: async () => ({ data: {
  races: [{ id: 'long', waves: [] }], setups: [{ raceId: 'long', cutoffBasis: 0 }],
  guns: [{ raceId: 'long', waveId: null, gunAtUtc: '2026-12-17T03:00:00Z' }],
} }) } }))
vi.mock('../../services/raceOperations', () => ({ raceOperationsApi: { summary: vi.fn() } }))
const visit = (occurrenceId: string, sequence: number) => ({
  physicalCheckpointName: 'Ridge Aid',
  timing: { occurrenceId, sequence, checkpointId: 'physical', name: 'Ridge',
    eligibleRunners: 50, acceptedRunners: 12, stillExpected: 7, withdrawnBefore: 1, missingSplits: 4,
    latestCrossingAtUtc: null, cutoffDurationSeconds: sequence === 4 ? 14400 : null },
  unresolvedObservations: 3,
})
const races = [
  { raceId: 'long', name: '60K', checkpoints: [visit('long-first', 2), visit('long-second', 4)] },
  { raceId: 'short', name: '30K', checkpoints: [visit('short-first', 2)] },
] as OperationsRace[]
const payload = (eventId: string, raceId = '') => ({
  eventId, raceId: raceId || null, eventStatus: 'Live', calculatedAtUtc: '2026-11-30T00:00:00Z',
  races: races.filter(race => !raceId || race.raceId === raceId),
}) as OperationsSummary
beforeEach(() => vi.mocked(raceOperationsApi.summary).mockImplementation(async (eventId, raceId) => payload(eventId, raceId)))

function monitor() {
  const pinia = createPinia()
  const auth = useAuthStore(pinia)
  auth.token = 'session'
  auth.user = { id: 'director', email: null, displayName: null, roles: [], organizerMemberships: [] }
  const wrapper = shallowMount(AidStationMonitor, {
    props: { eventId: 'event-a', zone: 'Asia/Manila' },
    global: { plugins: [pinia], stubs: {
      'v-select': { name: 'MonitorSelect', props: ['label', 'items'], emits: ['update:modelValue'], template: '<div />' },
      'v-btn': { template: '<button><slot /></button>' },
      'v-alert': { template: '<div><slot /></div>' },
      'v-table': { template: '<table><slot /></table>' },
    } },
  })
  const choose = async (label: string, value: string) => {
    wrapper.findAllComponents({ name: 'MonitorSelect' }).find(control => control.props('label') === label)!
      .vm.$emit('update:modelValue', value)
    await flushPromises()
  }
  return { wrapper, choose, auth }
}

it('shows authoritative counts per visit and opens all occurrences of a physical station', async () => {
  const { wrapper, choose } = monitor()
  await flushPromises()
  expect(wrapper.findAll('tbody tr')).toHaveLength(3)
  const second = wrapper.findAll('tbody tr')[1]!
  for (const content of ['long-second', 'Inferred incoming / outstanding7', 'Known withdrawals1',
    'Missing splits4', 'Unresolved observations3', 'Configured cutoff2026-12-17 15:00 (04:00:00)', 'Latest accepted crossingUnavailable'])
    expect(second.text()).toContain(content)
  expect(wrapper.text()).toContain('Zero incoming does not clear a station for closure')
  await wrapper.findAll('.station-link')[0]!.trigger('click')
  await flushPromises()
  expect(wrapper.findAll('.details li')).toHaveLength(3)
  await choose('Race occurrence', 'long:long-second')
  expect(wrapper.findAll('tbody tr')).toHaveLength(1)
  await choose('Race / distance', 'short')
  expect(wrapper.findAll('tbody tr')).toHaveLength(1)
  expect(wrapper.find('tbody').text()).toContain('short-first')
  expect(raceOperationsApi.summary).toHaveBeenLastCalledWith('event-a', 'short', expect.any(AbortSignal))
  wrapper.unmount()
})

it('clears protected station selections and rows on denial or account changes', async () => {
  const { wrapper, choose, auth } = monitor()
  await flushPromises()
  await choose('Physical checkpoint', 'physical')
  expect(wrapper.findAll('.details li')).toHaveLength(3)
  const denied = new AxiosError()
  denied.response = { status: 403 } as AxiosResponse
  vi.mocked(raceOperationsApi.summary).mockRejectedValueOnce(denied)
  await wrapper.findAll('button').find(x => x.text() === 'Refresh')!.trigger('click')
  await flushPromises()
  expect(wrapper.text()).toContain('You do not have permission')
  expect(wrapper.findAll('tbody tr')).toHaveLength(0)
  auth.user = { ...auth.user!, id: 'replacement' }
  await flushPromises()
  expect(wrapper.findAll('.details li')).toHaveLength(0)
  vi.mocked(raceOperationsApi.summary).mockResolvedValueOnce({ ...payload('event-b'), races: [] })
  await wrapper.setProps({ eventId: 'event-b' })
  await flushPromises()
  expect(wrapper.text()).toContain('No frozen checkpoint occurrences')
  wrapper.unmount()
})


it('updates checkpoint filters when polling the selected race discovers newly frozen occurrences', async () => {
  const unarmed = { ...races[0]!, checkpoints: [] }
  vi.mocked(raceOperationsApi.summary)
    .mockResolvedValueOnce({ ...payload('event-a'), races: [unarmed, races[1]!] })
    .mockResolvedValueOnce({ ...payload('event-a', 'long'), races: [unarmed] })
  const { wrapper, choose } = monitor()
  await flushPromises()
  await choose('Race / distance', 'long')
  const items = (label: string) => wrapper.findAllComponents({ name: 'MonitorSelect' })
    .find(control => control.props('label') === label)!.props('items')
  expect(items('Physical checkpoint')).toHaveLength(1)
  expect(items('Race occurrence')).toHaveLength(1)
  await wrapper.findAll('button').find(button => button.text() === 'Refresh')!.trigger('click')
  await flushPromises()
  expect(items('Physical checkpoint')).toHaveLength(2)
  expect(items('Race occurrence')).toHaveLength(3)
  await choose('Physical checkpoint', 'physical')
  expect(wrapper.findAll('.details li')).toHaveLength(2)
  wrapper.unmount()
})
