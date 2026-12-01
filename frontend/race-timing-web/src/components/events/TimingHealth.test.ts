import { flushPromises, shallowMount } from '@vue/test-utils'
import { AxiosError } from 'axios'
import { createPinia } from 'pinia'
import { expect, it, vi } from 'vitest'
import TimingHealth from './TimingHealth.vue'
import { useAuthStore } from '../../stores/auth'
import { getTimingHealth, type TimingHealthSnapshot } from '../../services/timingHealth'

vi.mock('../../services/timingHealth', () => ({ getTimingHealth: vi.fn() }))
const time = '2026-11-30T00:00:00Z'
const fixture: TimingHealthSnapshot = {
  eventId: 'event', raceId: null, checkpointId: null, occurrenceId: null, calculatedAtUtc: time,
  races: [{ raceId: 'race', name: '60K' }], stations: [{ checkpointId: 'ridge', name: 'Ridge' }],
  visits: [{ raceId: 'race', checkpointId: 'ridge', occurrenceId: 'second-visit', sequence: 4, name: 'Ridge' }],
  received: 43, acceptedSlots: 40, acceptedObservations: 40, unresolved: 3, resolved: 0,
  decisions: { SuspiciousClock: 3 }, activity: [
    { checkpointId: 'ridge', name: 'Ridge', raceIds: ['race'], received: 43, acceptedSlots: 40, unresolved: 3,
      latestReceiptUtc: time, latestCrossingUtc: time, receiptDelaySeconds: null,
      lastKnownDeviceId: 'device-on-receipt', latestReceiptObservationId: 'obs' },
  ],
  items: [{ observationId: 'obs', bibNumber: '0042', name: 'Synthetic Runner', raceId: 'race', checkpointId: 'ridge',
    occurrenceId: 'second-visit', observedAtUtc: time, receivedAtUtc: time, outcome: 'SuspiciousClock',
    reason: 'Clock review', resolved: false }],
  total: 30, offset: 0, limit: 25,
}

it('renders receipt scope and repeat visits, pages on the server, and clears records on access denial', async () => {
  vi.mocked(getTimingHealth).mockImplementation(async (eventId, params) => ({
    ...fixture, eventId, raceId: params.raceId ?? null, checkpointId: params.checkpointId ?? null,
    occurrenceId: params.occurrenceId ?? null, offset: params.offset,
  }))
  const pinia = createPinia()
  const auth = useAuthStore(pinia)
  auth.user = { id: 'account', email: null, displayName: null, roles: [], organizerMemberships: [] }
  auth.token = 'session'
  const wrapper = shallowMount(TimingHealth, { props: { eventId: 'event', zone: 'UTC' }, global: {
    plugins: [pinia], stubs: {
      'v-btn': { template: '<button><slot /></button>' },
      'v-table': { template: '<table><slot /></table>' },
      'v-select': { name: 'TestSelect', props: ['label'], emits: ['update:modelValue'], template: '<div />' },
      'v-alert': { template: '<div><slot /></div>' },
    },
  } })
  const button = (label: string) => wrapper.findAll('button').find(x => x.text() === label)!
  try {
    await flushPromises()
    expect(wrapper.text()).toContain('Visit 4 · Ridge')
    expect(wrapper.text()).toContain('device-on-receipt')
    expect(wrapper.text()).toContain('unknown to the server')
    await button('Next').trigger('click')
    await flushPromises()
    expect(getTimingHealth).toHaveBeenLastCalledWith('event', expect.objectContaining({ offset: 25 }), expect.any(AbortSignal))
    for (const [label, value] of [['Race', 'race'], ['Physical checkpoint', 'ridge'], ['Frozen occurrence', 'second-visit'],
      ['Current decision', 'SuspiciousClock'], ['Resolution status', 'unresolved']] as const) {
      wrapper.findAllComponents({ name: 'TestSelect' }).find(x => x.props('label') === label)!.vm.$emit('update:modelValue', value)
      await flushPromises()
    }
    expect(getTimingHealth).toHaveBeenLastCalledWith('event', expect.objectContaining({
      raceId: 'race', checkpointId: 'ridge', occurrenceId: 'second-visit', outcome: 'SuspiciousClock', resolved: false, offset: 0,
    }), expect.any(AbortSignal))
    await button('Open adjudication').trigger('click')
    expect(wrapper.emitted('reviewExceptions')).toHaveLength(1)
    vi.mocked(getTimingHealth).mockRejectedValueOnce(new AxiosError('offline'))
    await button('Refresh').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Stale')
    expect(wrapper.text()).toContain('Synthetic Runner')
    vi.mocked(getTimingHealth).mockRejectedValueOnce(new AxiosError('denied', undefined, undefined, undefined,
      { status: 403 } as never))
    await button('Refresh').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('do not have access')
    expect(wrapper.text()).not.toContain('Synthetic Runner')
    expect(wrapper.text()).not.toContain('device-on-receipt')
  } finally {
    wrapper.unmount()
  }
})
