import { flushPromises, shallowMount } from '@vue/test-utils'
import { beforeEach, expect, it, vi } from 'vitest'
import ResetPasswordDialog from './ResetPasswordDialog.vue'
import LoginPage from '../pages/LoginPage.vue'

const { login, resetPassword, replace } = vi.hoisted(() => ({
  login: vi.fn(), resetPassword: vi.fn(), replace: vi.fn(),
}))
vi.mock('../services/platformAdmin', () => ({ platformAdminApi: { resetPassword } }))
vi.mock('../stores/auth', () => ({ useAuthStore: () => ({ login }) }))
vi.mock('vue-router', () => ({ useRoute: () => ({ query: {} }), useRouter: () => ({ replace }) }))

const slot = { template: '<div><slot /></div>' }
const global = { stubs: {
  'v-dialog': slot, 'v-card': slot, 'v-card-text': slot, 'v-alert': slot, 'v-spacer': true,
  'v-card-actions': slot, 'v-radio': true,
  'v-radio-group': { name: 'Method', emits: ['update:modelValue'], template: '<div />' },
  'v-btn': { template: '<button><slot /></button>' },
  'v-form': { template: '<form><slot /></form>' },
  'v-text-field': {
    props: ['label', 'modelValue'], emits: ['update:modelValue'],
    template: '<input :aria-label="label" :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)">',
  },
} }
const user = { id: 'runner', email: 'test@example.test', displayName: null, isActive: true,
  isSystemAdministrator: false, lockoutEnd: null }
beforeEach(() => vi.resetAllMocks())

it('requests generation only on confirmation and clears the one-time view on close', async () => {
  const wrapper = shallowMount(ResetPasswordDialog, { global, props: { user } })
  expect(resetPassword).not.toHaveBeenCalled()
  resetPassword.mockResolvedValue({ data: { temporaryPassword: 'one-time-fixture' } })
  await wrapper.findAll('button')[1]!.trigger('click')
  await flushPromises()
  expect(resetPassword).toHaveBeenCalledWith('runner', undefined)
  expect(wrapper.get('code').text()).toBe('one-time-fixture')
  await wrapper.get('button').trigger('click')
  expect(wrapper.emitted('close')).toEqual([[true]])
  wrapper.unmount()
})

it('requires matching manual entries and never renders them in the success message', async () => {
  const wrapper = shallowMount(ResetPasswordDialog, { global, props: { user } })
  wrapper.getComponent({ name: 'Method' }).vm.$emit('update:modelValue', 'manual')
  await flushPromises()
  const secret = 'Temporary-Fixture1!'
  const [first, second] = wrapper.findAll('input')
  await first!.setValue(secret)
  const submit = wrapper.findAll('button')[1]!
  expect(submit.attributes('disabled')).toBeDefined()
  await second!.setValue(secret)
  resetPassword.mockResolvedValue({ data: { temporaryPassword: null } })
  await submit.trigger('click')
  await flushPromises()
  expect(resetPassword).toHaveBeenCalledWith('runner', secret)
  expect(wrapper.text()).not.toContain(secret)
  expect(wrapper.find('input').exists()).toBe(false)
  wrapper.unmount()
})

it('stays at sign-in until a matching replacement is accepted', async () => {
  const wrapper = shallowMount(LoginPage, { global })
  login.mockRejectedValueOnce({ isAxiosError: true, response: { status: 403, data: { code: 'password_change_required' } } })
  const field = (label: string) => wrapper.get(`input[aria-label="${label}"]`)
  await field('Email address').setValue(user.email)
  await field('Password').setValue('temporary')
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(replace).not.toHaveBeenCalled()
  await field('New password').setValue('New-fixture-1!')
  await wrapper.get('form').trigger('submit')
  expect(login).toHaveBeenCalledTimes(1)
  await field('Confirm new password').setValue('New-fixture-1!')
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(login).toHaveBeenLastCalledWith(user.email, 'temporary', 'New-fixture-1!', false)
  expect(replace).toHaveBeenCalledWith('/')
  wrapper.unmount()
})
