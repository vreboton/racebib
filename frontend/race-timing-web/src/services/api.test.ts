import { AxiosError, AxiosHeaders } from 'axios'
import { expect, it } from 'vitest'
import { api } from './api'

it('does not clear the replacement session when an old request returns 401', async () => {
  let sent!: () => void
  let rejectOld!: () => void
  const started = new Promise<void>(resolve => { sent = resolve })
  const resume = new Promise<void>(resolve => { rejectOld = resolve })
  sessionStorage.setItem('racebib.accessToken', 'previous-session')
  try {
    const request = api.get('/events/example/timing/operations', {
      adapter: async config => {
        expect(config.headers.get('Authorization')).toBe('Bearer previous-session')
        sent()
        await resume
        throw new AxiosError('Expired', 'ERR_BAD_REQUEST', config, undefined, {
          config, data: {}, headers: new AxiosHeaders(), status: 401, statusText: 'Unauthorized',
        })
      },
    })
    await started
    sessionStorage.setItem('racebib.accessToken', 'replacement-session')
    rejectOld()
    await expect(request).rejects.toThrow('Expired')
    expect(sessionStorage.getItem('racebib.accessToken')).toBe('replacement-session')
  } finally {
    sessionStorage.removeItem('racebib.accessToken')
  }
})
