import axios from 'axios'

export const api = axios.create({
  baseURL: import.meta.env.VITE_API_BASE_URL || '/api/v1',
  headers: { 'Content-Type': 'application/json' },
  timeout: 15000,
})

api.interceptors.request.use((config) => {
  if (config.headers.Authorization) return config
  if (config.url === '/auth/forget' || config.url === '/auth/remember') return config
  const token = sessionStorage.getItem('racebib.accessToken')
  if (token) config.headers.Authorization = `Bearer ${token}`
  return config
})

api.interceptors.response.use(
  response => response,
  (error: unknown) => {
    if (axios.isAxiosError(error) && error.response?.status === 401) {
      if (['/auth/remember', '/auth/logout', '/auth/forget'].includes(error.config?.url ?? ''))
        return Promise.reject(error)
      const current = sessionStorage.getItem('racebib.accessToken')
      const sent = error.config?.headers.get('Authorization')
      if (current && sent !== `Bearer ${current}`) return Promise.reject(error)
      sessionStorage.removeItem('racebib.accessToken')
      if (typeof window !== 'undefined' && window.location.pathname !== '/login') {
        window.location.assign('/login')
      }
    }
    return Promise.reject(error)
  },
)
