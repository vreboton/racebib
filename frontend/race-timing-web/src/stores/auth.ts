import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import { api } from '../services/api'

export interface AuthUser {
  id: string
  email: string | null
  displayName: string | null
  roles: string[]
  organizerMemberships: OrganizerMembership[]
}

export interface OrganizerMembership {
  organizerId: string
  organizerName: string
  role: 'EventAdministrator' | 'RaceDirector' | 'TimingOfficial' | 'CheckpointMarshal' | 'SafetyOfficer'
}

interface LoginResponse {
  rememberId?: string
  accessToken: string
  expiresAtUtc: string
  user: AuthUser
}

const TOKEN_KEY = 'racebib.accessToken'

const browser = { headers: { 'X-RaceBib-App': 'organizer' } }
// This selector is public. Only the separate HttpOnly cookie authenticates.
function selector() {
  return document.cookie.match(/(?:^|; )rb-web=([^;]+)/)?.[1]
}
function mark(id: string) {
  document.cookie = 'rb-web=' + id + '; Path=/; Max-Age=2592000; SameSite=Strict; Secure'
}

export const useAuthStore = defineStore('auth', () => {
  const token = ref<string | null>(selector() === 'out' ? null : sessionStorage.getItem(TOKEN_KEY))
  let remembered = sessionStorage.getItem('racebib.web.id')
  const user = ref<AuthUser | null>(null)
  const initialized = ref(false)
  const isAuthenticated = computed(() => Boolean(token.value))
  const canManageAnyOrganizer = computed(() => Boolean(
    user.value?.roles.includes('SystemAdministrator') ||
    user.value?.organizerMemberships.some(membership => canManageRole(membership.role)),
  ))
  const canManageAnyMembers = computed(() => Boolean(
    user.value?.roles.includes('SystemAdministrator') ||
    user.value?.organizerMemberships.some(membership => membership.role === 'EventAdministrator'),
  ))
  const isPlatformAdministrator = computed(() => Boolean(user.value?.roles.includes('SystemAdministrator')))

  function canManageMembers(organizerId: string) {
    return Boolean(user.value?.roles.includes('SystemAdministrator') ||
      user.value?.organizerMemberships.some(membership => membership.organizerId === organizerId && membership.role === 'EventAdministrator'))
  }

  function canManageOrganizer(organizerId: string) {
    return Boolean(
      user.value?.roles.includes('SystemAdministrator') ||
      user.value?.organizerMemberships.some(membership =>
        membership.organizerId === organizerId && canManageRole(membership.role)),
    )
  }

  function canManageRole(role: OrganizerMembership['role']) {
    return role === 'EventAdministrator' || role === 'RaceDirector'
  }

  function clearSession() {
    token.value = null
    user.value = null
    try { sessionStorage.removeItem(TOKEN_KEY) } catch { /* Already cleared in memory. */ }
  }

  async function login(email: string, password: string, newPassword?: string, rememberMe = false) {
    const response = await api.post<LoginResponse>('/auth/login', { email, password, newPassword, rememberMe }, browser)
    mark(response.data.rememberId || 'standard')
    accept(response.data)
  }

  function accept(data: LoginResponse) {
    remembered = data.rememberId || null
    sessionStorage.setItem('racebib.web.id', remembered || '')
    sessionStorage.setItem(TOKEN_KEY, data.accessToken)
    token.value = data.accessToken
    user.value = data.user
    initialized.value = true
  }

  async function loadUser() {
    if (!token.value) {
      clearSession()
      return
    }

    try {
      const response = await api.get<AuthUser>('/auth/me')
      user.value = response.data
    } catch (error) {
      clearSession()
      throw error
    } finally {
      initialized.value = true
    }
  }

  async function initialize() {
    if (initialized.value) return
    const id = selector()
    try {
      if (id && /^[a-f0-9]{32}$/.test(id) && (!token.value || remembered === id)) {
        const response = await api.post<LoginResponse>('/auth/remember', { id }, browser)
        if (selector() === id) accept(response.data)
        else clearSession()
      } else if (token.value) await loadUser()
    } catch {
      clearSession()
    } finally {
      initialized.value = true
    }
  }

  async function logout() {
    const bearer = token.value
    const id = remembered
    clearSession()
    initialized.value = true
    remembered = null
    try {
      if (!selector() || selector() === (id || 'standard')) mark('out')
    } catch { window.alert('Browser storage unavailable. Sign-out may not survive restart.') }
    try {
      await Promise.all([
        id && api.post('/auth/forget', { id }, browser),
        bearer && api.post('/auth/logout', {}, { headers: { Authorization: 'Bearer ' + bearer } }),
      ])
    } catch {
      window.alert('Signed out locally. Server sign-out was not confirmed. A remembered credential may remain valid until expiry.')
    }
  }

  return {
    token,
    user,
    initialized,
    isAuthenticated,
    canManageAnyOrganizer,
    canManageAnyMembers,
    isPlatformAdministrator,
    canManageOrganizer,
    canManageMembers,
    login,
    loadUser,
    initialize,
    logout,
    clearSession,
  }
})
