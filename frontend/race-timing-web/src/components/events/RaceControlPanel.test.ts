import { flushPromises, shallowMount } from '@vue/test-utils'
import { AxiosError, AxiosHeaders, type AxiosResponse } from 'axios'
import { beforeEach, expect, it, vi } from 'vitest'
import RaceControlPanel from './RaceControlPanel.vue'
import { raceControlApi } from '../../services/raceControl'

vi.mock('../../services/raceControl', () => ({
  raceControlApi: { overview: vi.fn(), exceptions: vi.fn(), runners: vi.fn(), results: vi.fn(), audit: vi.fn(), classify: vi.fn(), resolution: vi.fn(), resolve: vi.fn() },
}))

beforeEach(() => vi.resetAllMocks())

function response<T>(data: T): AxiosResponse<T> {
  return { data, status: 200, statusText: 'OK', headers: {}, config: { headers: new AxiosHeaders() } }
}

function panel() {
  const slot = { template: '<div><slot /><slot name="append" /></div>' }
  return shallowMount(RaceControlPanel, {
    props: { eventId: 'e', status: 'Live', zone: 'Asia/Manila' },
    global: { stubs: {
      'v-tabs': { name: 'TestTabs', emits: ['update:modelValue'], template: '<div><slot /></div>' },
      ...Object.fromEntries(['v-alert', 'v-list', 'v-list-item', 'v-list-item-title', 'v-list-item-subtitle',
        'v-tab', 'v-card', 'v-card-title', 'v-card-text', 'v-card-actions', 'v-table',
        'v-dialog', 'v-spacer', 'v-snackbar'].map(name => [name, slot])),
      'v-text-field': { name: 'TestField', props: ['modelValue', 'label'], emits: ['update:modelValue'], template: '<input />' },
      'v-pagination': { name: 'TestPager', props: ['modelValue'], emits: ['update:modelValue'], template: '<div />' },
      'v-select': { name: 'TestSelect', props: ['label'], emits: ['update:modelValue'], template: '<div />' },
      'v-textarea': { name: 'TestTextarea', emits: ['update:modelValue'], template: '<div />' },
      'v-btn': { template: '<button><slot /></button>' },
      'v-progress-linear': { template: '<span>Loading Race Control</span>' },
    } },
  })
}

it('mounts the live overview and opens existing adjudication from it', async () => {
  vi.mocked(raceControlApi.overview).mockResolvedValue(response({ races: [], actionable: 0, bibConflicts: 0 }))
  vi.mocked(raceControlApi.exceptions).mockResolvedValue(response({ total: 0, items: [] }))
  const wrapper = panel()
  expect(wrapper.findComponent({ name: 'RaceOperationsOverview' }).exists()).toBe(true)
  expect(raceControlApi.overview).not.toHaveBeenCalled()
  wrapper.findComponent({ name: 'RaceOperationsOverview' }).vm.$emit('reviewExceptions')
  await flushPromises()
  expect(raceControlApi.exceptions).toHaveBeenCalledWith('e', 'evidence', 0, 25)
  expect(wrapper.findComponent({ name: 'RaceOperationsOverview' }).exists()).toBe(false)
  wrapper.unmount()
})

it('distinguishes denied access from a request failure', async () => {
  const denied = new AxiosError('Forbidden')
  denied.response = { status: 403 } as AxiosError['response']
  vi.mocked(raceControlApi.overview).mockRejectedValueOnce(denied).mockRejectedValueOnce(new Error('offline'))
  const wrapper = panel()
  wrapper.findComponent({ name: 'TestTabs' }).vm.$emit('update:modelValue', 'exceptions')
  await flushPromises()
  expect(wrapper.text()).toContain('You do not have permission to access Race Control.')
  await wrapper.findAll('button').find(button => button.text() === 'Refresh')!.trigger('click')
  await flushPromises()
  expect(wrapper.text()).toContain('offline')
  wrapper.unmount()
})

it('loads actionable exceptions and requests the next page', async () => {
  vi.mocked(raceControlApi.overview).mockResolvedValue(response({ races: [], actionable: 26, bibConflicts: 0 }))
  vi.mocked(raceControlApi.exceptions).mockResolvedValueOnce({
    data: { total: 26, items: [{ observationId: 'o', bibNumber: '0042', outcome: 'SlotConflict', revision: 1 }] },
  } as never).mockResolvedValueOnce({ data: { total: 26, items: [] } } as never)
  const wrapper = panel()
  await flushPromises()
  wrapper.findComponent({ name: 'TestTabs' }).vm.$emit('update:modelValue', 'exceptions')
  await flushPromises()
  expect(wrapper.text()).toContain('Bib 0042 · Slot Conflict')
  await wrapper.findAll('button').find(button => button.text() === 'Next')!.trigger('click')
  await flushPromises()
  expect(raceControlApi.exceptions).toHaveBeenLastCalledWith('e', 'evidence', 25, 25)
  expect(wrapper.text()).toContain('No exceptions on this page.')
  wrapper.unmount()
})

it('requires an explicit resolution action and reloads stale revisions', async () => {
  vi.mocked(raceControlApi.overview).mockResolvedValue(response({ races: [], actionable: 1, bibConflicts: 0 }))
  vi.mocked(raceControlApi.exceptions).mockResolvedValue(response({
    total: 1, items: [{ observationId: 'o', bibNumber: '0042', outcome: 'SlotConflict', revision: 1 }],
  }))
  vi.mocked(raceControlApi.resolution).mockResolvedValue(response({
    diagnostic: { code: 'observed_after_timing_window', observedAtUtc: '2026-11-20T00:00:37.539Z', boundaryAtUtc: '2026-11-19T23:00:00Z' },
    id: 'o', bibNumber: '0042', observedAtUtc: '2026-11-20T00:00:37.539Z', receivedAtUtc: '2026-11-20T00:01:38.575288Z',
    acceptedOccurrenceId: null, choices: [], decisions: [{ revision: 1, outcome: 'SlotConflict',
      reason: 'Slot occupied', actorUserId: 'operator', decidedAtUtc: '2026-11-20T00:01:00Z' }],
  }))
  const stale = new AxiosError('Conflict')
  stale.response = { ...response({ code: 'stale_decision', title: 'Reload the observation' }), status: 409 }
  vi.mocked(raceControlApi.resolve).mockRejectedValueOnce(stale)
  const wrapper = panel()
  const button = (title: string) => wrapper.findAll('button').find(b => b.text() === title)!
  await flushPromises()
  wrapper.findComponent({ name: 'TestTabs' }).vm.$emit('update:modelValue', 'exceptions')
  await flushPromises()
  await button('Review').trigger('click')
  await flushPromises()
  expect(wrapper.text()).toContain('08:00:37 (2026-11-20T00:00:37.539Z)')
  expect(wrapper.text()).toContain('08:01:38 (2026-11-20T00:01:38.575288Z)')
  expect(wrapper.text()).toContain('after the frozen timing window ends')
  expect(wrapper.text()).toContain('07:00:00 (Asia/Manila)')
  wrapper.findComponent({ name: 'TestTextarea' }).vm.$emit('update:modelValue', 'Incorrect crossing')
  await wrapper.vm.$nextTick()
  expect(button('Confirm decision').attributes('disabled')).toBeDefined()
  wrapper.findAllComponents({ name: 'TestSelect' }).find(x => x.props('label') === 'Proposed action')!
    .vm.$emit('update:modelValue', 'invalidate')
  await wrapper.vm.$nextTick()
  expect(button('Confirm decision').attributes('disabled')).toBeUndefined()
  await button('Confirm decision').trigger('click')
  await flushPromises()
  expect(raceControlApi.resolve).toHaveBeenCalledWith('e', 'o', null, 1, 'Incorrect crossing')
  expect(wrapper.text()).toContain('Reload the observation')
  await button('Reload current decision').trigger('click')
  expect(raceControlApi.resolution).toHaveBeenCalledTimes(2)
  wrapper.unmount()
})

it('shows seconds and keeps the full UTC timestamp on a runner split', async () => {
  const instant = '2026-11-27T04:01:41.725123Z'
  vi.mocked(raceControlApi.overview).mockResolvedValue(response({
    races: [{ raceId: 'r', name: '21KM', timeZoneId: 'Asia/Manila', registered: 1, acceptedVisits: 1, recordedFinishes: 0 }],
    actionable: 0, bibConflicts: 0,
  }))
  vi.mocked(raceControlApi.results).mockResolvedValue(response({
    eventId: 'e', raceId: null, races: [{ raceId: 'r', name: '21KM' }], status: 'Live', validated: false, total: 1, items: [{
      raceId: 'r', raceName: '21KM', runnerName: 'Alex Test', gender: 'F', ageGroup: 'Open', team: null,
      recorded: null, official: null, overallRank: null, genderRank: null, ageGroupRank: null, penaltySeconds: 3601,
      classification: 'Pending', revision: 0, needsReview: false, bibConflict: false, warnings: [],
      timing: {
        registrationId: 'registration', bibNumber: '30-009', raceCutoff: null, provisionalFinish: null,
        readiness: { missingOfficialGun: false, missingIndividualStart: false, missingMandatoryOccurrences: [] },
        visits: [{
          occurrenceId: 'visit', sequence: 1, name: 'Checkpoint', crossingAtUtc: instant, observationId: 'o',
          gunElapsedMicroseconds: 90061123456, netElapsedMicroseconds: 86400000000, segmentMicroseconds: 1234567,
          flags: [], cutoff: null,
        }],
      },
    }],
  }))
  const wrapper = panel()
  await flushPromises()
  wrapper.findComponent({ name: 'TestTabs' }).vm.$emit('update:modelValue', 'runners')
  await flushPromises()
  expect(wrapper.get('th.bib button').text()).toBe('Bib')
  expect(wrapper.get('th.bib button').attributes('aria-label')).toBe('Bib number')
  expect(wrapper.get('th.classification button').attributes('aria-label')).toBe('Official classification')
  expect(wrapper.text()).toContain('Alex Test')
  expect(wrapper.text()).toContain('21KM')
  expect(wrapper.text()).toContain('01:00:01')
  expect(wrapper.text()).toContain('1d 01:01:01.123')
  expect(wrapper.text()).toContain('24:00:00.000')
  expect(wrapper.text()).toContain('00:00:01.234')
  await wrapper.get('button[aria-label*="30-009"]').trigger('click')
  expect(wrapper.text()).toContain('Current Pending')
  const crossing = wrapper.get('time')
  expect(crossing.text()).toContain('12:01:41')
  expect(crossing.attributes('datetime')).toBe(instant)
  expect(crossing.attributes('title')).toBe(instant)
  wrapper.unmount()
})

it('guards both navigation and programmatic selection during transitions', async () => {
  const wrapper = panel()
  for (const status of ['Ready', 'Live', 'Completed'] as const) {
    await wrapper.setProps({ status })
    expect(wrapper.text()).toContain('Runner Results')
  }
  for (const status of ['Draft', 'Published', 'RegistrationOpen', 'RegistrationClosed', 'Cancelled'] as const) {
    await wrapper.setProps({ status })
    wrapper.findComponent({ name: 'TestTabs' }).vm.$emit('update:modelValue', 'runners')
    await flushPromises()
    expect(wrapper.text()).not.toContain('Runner Results')
    expect(raceControlApi.results).not.toHaveBeenCalled()
  }
  await wrapper.setProps({ status: 'Live', eventId: '' })
  expect(wrapper.text()).not.toContain('Runner Results')
  wrapper.unmount()
})

it('keeps authoritative results on failure and restores filters and sorting across decisions', async () => {
  const races = ['a', 'b'].map(raceId => ({ raceId, name: raceId + 'KM', timeZoneId: 'UTC',
    registered: 30, acceptedVisits: 0, recordedFinishes: 0 }))
  vi.mocked(raceControlApi.overview).mockResolvedValue(response({ races, actionable: 0, bibConflicts: 0 }))
  vi.mocked(raceControlApi.results).mockImplementation(async eventId => response({
    eventId, raceId: null, races, status: 'Live', validated: false, total: 60,
    items: races.flatMap(({ raceId }) => Array.from({ length: 30 }, (_, n) => ({
      raceId, raceName: raceId + 'KM', runnerName: 'Kim ' + n, gender: 'F', ageGroup: 'Open', team: null,
      recorded: null, official: null, overallRank: null, genderRank: null, ageGroupRank: null, penaltySeconds: 60,
      classification: 'Pending', revision: 2, needsReview: false, bibConflict: false, warnings: [],
      timing: { registrationId: raceId + n, bibNumber: raceId + String(n).padStart(3, '0'), raceCutoff: null,
        provisionalFinish: null, readiness: { missingOfficialGun: true, missingIndividualStart: true,
          missingMandatoryOccurrences: [] }, visits: [] },
    }))),
  }))
  const wrapper = panel()
  wrapper.findComponent({ name: 'TestTabs' }).vm.$emit('update:modelValue', 'runners')
  await flushPromises()
  const emit = (name: string, value: string | number) =>
    wrapper.findComponent({ name }).vm.$emit('update:modelValue', value)
  emit('TestPager', 3)
  await flushPromises()
  expect(wrapper.findComponent({ name: 'TestPager' }).props('modelValue')).toBe(3)
  emit('TestField', ' kim 2 ')
  await flushPromises()
  expect(wrapper.findComponent({ name: 'TestPager' }).props('modelValue')).toBe(1)
  for (const input of wrapper.findAllComponents({ name: 'TestSelect' })) {
    if (input.props('label') === 'Race / distance') input.vm.$emit('update:modelValue', 'b')
    if (input.props('label') === 'Official classification') input.vm.$emit('update:modelValue', 'Pending')
  }
  await flushPromises()
  await wrapper.get('th.bib button').trigger('click')
  await wrapper.get('th.bib button').trigger('click')
  const assertSelection = () => {
    expect(wrapper.text()).toContain('11 of 60 runners')
    expect(wrapper.get('td.bib').text()).toBe('b029')
    expect(wrapper.get('th.bib').attributes('aria-sort')).toBe('descending')
  }
  assertSelection()
  await wrapper.get('td.action button').trigger('click')
  const minutes = wrapper.findAllComponents({ name: 'TestField' }).find(input => input.props('label') === 'Minutes')!
  expect(minutes.props('modelValue')).toBe('01')
  minutes.vm.$emit('update:modelValue', '2')
  emit('TestTextarea', 'Correction')
  await flushPromises()
  const confirm = () => wrapper.findAll('button').find(button => button.text() === 'Confirm decision')!.trigger('click')
  vi.mocked(raceControlApi.classify).mockRejectedValueOnce(new Error('Failed'))
  await confirm()
  await flushPromises()
  assertSelection()
  expect(wrapper.get('td.penaltySeconds').text()).toBe('00:01:00')
  expect(raceControlApi.classify).toHaveBeenCalledWith('e', 'b', 'b29', 0, 2, 'Correction', 120)
  vi.mocked(raceControlApi.classify).mockResolvedValue(response({}))
  await confirm()
  await flushPromises()
  assertSelection()
  expect(raceControlApi.results).toHaveBeenCalledTimes(2)
  expect(raceControlApi.runners).not.toHaveBeenCalled()
  emit('TestField', '')
  await flushPromises()
  expect(wrapper.text()).toContain('30 of 60 runners')
  await wrapper.setProps({ eventId: 'other' })
  await flushPromises()
  expect(wrapper.text()).toContain('60 of 60 runners')
  expect(raceControlApi.results).toHaveBeenLastCalledWith('other', undefined)
  wrapper.unmount()
})

it('distinguishes loading, empty and denied results and removes the active grid on cancellation', async () => {
  const overview = response({ races: [{ raceId: 'a', name: 'A', timeZoneId: 'UTC',
    registered: 0, acceptedVisits: 0, recordedFinishes: 0 }], actionable: 0, bibConflicts: 0 })
  vi.mocked(raceControlApi.overview).mockResolvedValue(overview)
  let finish!: () => void
  const waiting = new Promise<void>(resolve => { finish = resolve })
  vi.mocked(raceControlApi.results).mockImplementationOnce(async () => {
    await waiting
    return response({ eventId: 'e', raceId: null, races: overview.data.races, status: 'Ready', validated: false, total: 0, items: [] })
  })
  const wrapper = panel()
  await wrapper.setProps({ status: 'Ready' })
  wrapper.findComponent({ name: 'TestTabs' }).vm.$emit('update:modelValue', 'runners')
  await flushPromises()
  expect(wrapper.text()).toContain('Loading Race Control')
  finish()
  await flushPromises()
  expect(wrapper.text()).toContain('No matching runners')
  expect(wrapper.get('.result-section button').attributes('disabled')).toBeDefined()
  const denied = new AxiosError('Forbidden')
  denied.response = { status: 403 } as AxiosError['response']
  vi.mocked(raceControlApi.results).mockRejectedValueOnce(denied)
  await wrapper.setProps({ status: 'Live' })
  await flushPromises()
  expect(wrapper.text()).toContain('You do not have permission')
  expect(wrapper.text()).not.toContain('Download CSV')
  await wrapper.setProps({ status: 'Cancelled' })
  await flushPromises()
  expect(wrapper.text()).not.toContain('Runner Results')
  wrapper.unmount()
})

it('uses one selected-scope snapshot for CSV and fails closed if the fetch fails', async () => {
  const races = [{ raceId: 'a', name: '12K' }, { raceId: 'b', name: '24K' }]
  const row = {
    raceId: 'a', raceName: '12K', runnerName: 'Kim', gender: 'F', ageGroup: 'Open', team: null,
    recorded: null, official: null, overallRank: null, genderRank: null, ageGroupRank: null, penaltySeconds: 0,
    classification: 'Dns', revision: 1, needsReview: false, bibConflict: false, warnings: [],
    timing: { registrationId: 'a1', bibNumber: '001', raceCutoff: null, provisionalFinish: null, visits: [],
      readiness: { missingOfficialGun: true, missingIndividualStart: true, missingMandatoryOccurrences: [] } },
  }
  const snapshot = { eventId: 'e', raceId: null, races, status: 'Live', validated: false, total: 1, items: [row] }
  vi.mocked(raceControlApi.results).mockResolvedValueOnce(response(snapshot))
    .mockRejectedValueOnce(new Error('interrupted'))
    .mockResolvedValueOnce(response({ ...snapshot, raceId: 'a', races: [races[0]], status: 'Completed', validated: true }))
  const files: string[] = []
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    files.push(this.download)
  })
  const original = URL.createObjectURL
  URL.createObjectURL = () => 'blob:test'
  vi.useFakeTimers({ toFake: ['setTimeout'] })
  const wrapper = panel()
  try {
    wrapper.findComponent({ name: 'TestTabs' }).vm.$emit('update:modelValue', 'runners')
    await flushPromises()
    const download = () => wrapper.get('.result-section button').trigger('click')
    await download()
    await flushPromises()
    expect(files).toEqual([])
    expect(wrapper.text()).toContain('Unable to download')
    wrapper.findAllComponents({ name: 'TestSelect' }).find(x => x.props('label') === 'Race / distance')!
      .vm.$emit('update:modelValue', 'a')
    await flushPromises()
    await download()
    await flushPromises()
    expect(raceControlApi.results).toHaveBeenLastCalledWith('e', 'a')
    expect(files).toEqual(['e-12K-Official-Results.csv'])
    expect(raceControlApi.results).toHaveBeenCalledTimes(3)
  } finally {
    wrapper.unmount()
    click.mockRestore()
    URL.createObjectURL = original
    vi.useRealTimers()
  }
})
