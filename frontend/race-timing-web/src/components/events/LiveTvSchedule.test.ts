import { expect, it, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import ScheduleInput from './ScheduleInput.vue'
import LiveTvPanel from './LiveTvPanel.vue'
import { api } from '../../services/api'

vi.mock('../../services/api', () => ({ api: { get: vi.fn(), post: vi.fn() } }))

const field = { props: ['modelValue', 'label'], emits: ['update:modelValue'],
  template: '<input :aria-label="label" :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />' }
const toggle = { props: ['modelValue', 'label'], emits: ['update:modelValue'],
  template: '<input type="checkbox" :aria-label="label" :checked="modelValue" @change="$emit(\'update:modelValue\', $event.target.checked)" />' }
const offset = { props: ['items'], emits: ['update:modelValue'],
  template: '<button class="offset" @click="$emit(\'update:modelValue\', items[0].value)">Offset</button>' }
const stubs = { VTextField: field, VSelect: offset, VCheckbox: toggle, VTextarea: field,
  VBtn: { template: '<button><slot/></button>' }, VCard: { template: '<article><slot/></article>' },
  VDialog: { template: '<div><slot/></div>' }, VAlert: true, VChip: true, VSwitch: true, VProgressLinear: true }

it('distinguishes omitted, nonexistent, invalid, ambiguous and selected local times', async () => {
  const w = mount(ScheduleInput, { props: { modelValue: '', zone: 'America/New_York' }, global: { stubs } })
  const valid = () => w.emitted('resolved')!.at(-1)![0]
  expect(valid()).toBe(true)
  const input = w.get('input')
  Object.defineProperty(input.element, 'validity', { configurable: true, value: { badInput: true } })
  await input.trigger('input')
  expect(valid()).toBe(false)
  Object.defineProperty(input.element, 'validity', { value: { badInput: false } })
  for (const wall of [ '2026-03-08T02:30', '2026-11-01T01:30']) {
    await input.setValue(wall)
    expect(valid()).toBe(false)
  }
  await w.get('.offset').trigger('click')
  expect(valid()).toBe(true)
  expect(w.emitted('update:modelValue')!.at(-1)![0]).toBe('2026-11-01T05:30:00.000Z')
  w.unmount()
})

it('blocks unresolved and reversed schedules and permits explicit omission', async () => {
  const settings = { order: ['overview'], enabled: ['overview'], races: [], rotationSeconds: 20, refreshSeconds: 15 }
  vi.mocked(api.get).mockResolvedValue({ data: { settings, messages: [], races: [], publicEnabled: false } })
  const w = mount(LiveTvPanel, { props: { eventId: 'e', zone: 'America/New_York' }, global: { stubs } })
  await flushPromises()
  const button = (label: string) => w.findAll('button').find(b => b.text() === label)!
  const save = () => button('Save announcement')
  await button('New announcement').trigger('click')
  await w.get('[aria-label="Title"]').setValue('Safety')
  await w.get('[aria-label="Message"]').setValue('Stay at the station')
  expect(save().attributes('disabled')).toBeUndefined()
  const start = w.get('[aria-label^="Start (optional)"]')
  await start.setValue('2026-03-08T02:30')
  expect(save().attributes('disabled')).toBeDefined()
  await start.setValue('2026-11-01T01:30')
  expect(save().attributes('disabled')).toBeDefined()
  await start.setValue('2035-06-05T12:00')
  await w.get('[aria-label="No expiry"]').setValue(false)
  const expiry = w.get('[aria-label^="Expiry"]')
  await expiry.setValue('2035-06-05T11:00')
  expect(save().attributes('disabled')).toBeDefined()
  await expiry.setValue('2035-06-05T13:00')
  expect(save().attributes('disabled')).toBeUndefined()
  await w.get('[aria-label="No expiry"]').setValue(true)
  await start.setValue('')
  await w.get('[aria-label^="Published"]').setValue(true)
  await save().trigger('click')
  expect(api.post).toHaveBeenCalledWith('/events/e/timing/live-tv/announcements',
    expect.objectContaining({ startsUtc: null, expiresUtc: null, active: true }))
  w.unmount()
})
