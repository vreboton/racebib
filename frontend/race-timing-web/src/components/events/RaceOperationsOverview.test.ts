import { flushPromises, shallowMount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { beforeEach, expect, it, vi } from 'vitest'
import RaceOperationsOverview from './RaceOperationsOverview.vue'
import { useAuthStore } from '../../stores/auth'
import { raceOperationsApi } from '../../services/raceOperations'

vi.mock('../../services/raceOperations', () => ({ raceOperationsApi: { summary: vi.fn() } }))

const counts = { registered: 65, confirmed: 62, eligibleStarters: 60, started: 48, active: 23, finishers: 20,
  dns: 2, dnf: 3, dq: 1, recordedFinishes: 22 }
const exceptions = { unresolved: 8, rejected: 2, suspiciousClock: 3, ambiguous: 4, missingExpectedSplits: 7 }
const race = { raceId: '60k', name: 'Mountain 60K', distanceKm: 60, armed: true, checkpoints: [], counts, exceptions }

beforeEach(() => {
  vi.mocked(raceOperationsApi.summary).mockImplementation(async (eventId, raceId) => ({
    eventId, raceId: raceId || null, eventStatus: 'Completed', calculatedAtUtc: '2026-11-30T00:00:00Z', races: [race], counts, exceptions,
  }))
})

function overview() {
  const pinia = createPinia()
  const auth = useAuthStore(pinia)
  auth.token = 'session'
  auth.user = { id: 'director', email: null, displayName: null, roles: [], organizerMemberships: [] }
  return shallowMount(RaceOperationsOverview, {
    props: { eventId: 'event-a', zone: 'Asia/Manila' },
    global: { plugins: [pinia], stubs: {
      'v-chip': { template: '<span><slot /></span>' },
      'v-select': { name: 'RaceSelect', emits: ['update:modelValue'], template: '<div />' },
      'v-btn': { template: '<button><slot /></button>' },
      'v-alert': { template: '<div><slot /></div>' },
    } },
  })
}

it('shows API counts, a completion denominator, event-local freshness and the completed status', async () => {
  const wrapper = overview()
  await flushPromises()
  expect(wrapper.text()).toContain('Completed')
  expect(wrapper.text()).toContain('Official finishers20')
  expect(wrapper.text()).toContain('Inferred on course23')
  expect(wrapper.text()).toContain('33% finished')
  expect(wrapper.text()).toContain('08:00:00')
  expect(wrapper.text()).toContain('Suspicious clock3')
  wrapper.findComponent({ name: 'RaceSelect' }).vm.$emit('update:modelValue', '60k')
  await flushPromises()
  expect(raceOperationsApi.summary).toHaveBeenLastCalledWith('event-a', '60k', expect.any(AbortSignal))
  wrapper.unmount()
})

it('shows an empty event instead of inventing timing counts', async () => {
  vi.mocked(raceOperationsApi.summary).mockResolvedValueOnce({
    eventId: 'event-a', raceId: null, eventStatus: 'Draft', calculatedAtUtc: '2026-11-30T00:00:00Z', races: [], counts, exceptions,
  })
  const wrapper = overview()
  await flushPromises()
  expect(wrapper.text()).toContain('No races have been configured')
  expect(wrapper.text()).not.toContain('Official finishers')
  wrapper.unmount()
})
