import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import LiveTvScreen from './LiveTvScreen.vue'
import { Highlights, labels, readScreen, retryMs, totals, type Mode, type Snapshot, type TvRace } from '../../services/liveTv'

vi.mock('../../services/liveTv', async importOriginal => ({
  ...await importOriginal<typeof import('../../services/liveTv')>(), readScreen: vi.fn(),
}))
const order = Object.keys(labels) as Mode[]
const start = '2026-12-17T04:00:00Z'
const finish = { key: 'a', bib: '0042', name: 'A'.repeat(110), category: 'Open', division: 'Female',
  finish: start, elapsed: 3723000000, official: false }
const race: TvRace = {
  id: 'a', name: 'Trail', registered: 40, checkedIn: 30, started: 20, onCourse: 19, finished: 1, official: 0,
  dns: 2, dnf: 3, dq: 0, starts: [{ name: 'Blue', at: start }], basis: 'Gun', cutoffBasis: 'Gun',
  latest: [finish], boards: [{ division: 'Overall', rows: [finish] }],
  checkpoints: [{ sequence: 3, name: 'Ridge', distanceKm: 20, passed: 8, latest: start, cutoffDurationSeconds: 10800,
    arrivals: [{ at: start, bib: finish.bib, name: finish.name }] }],
}
function fixture(): Snapshot {
  return { name: 'Long trail '.repeat(16), organizer: 'Venue', zone: 'Asia/Manila',
    generated: start, serverUtc: start, settings: { order, enabled: order, theme: 'dark', branding: true,
      rotationSeconds: 20, refreshSeconds: 15, races: [], automatic: true, highlights: true, priority: true },
    messages: [{ id: 'n', revision: 1, title: 'Notice', message: '<img src=x onerror=alert(1)>',
      priority: 'Normal', raceId: null, expiresUtc: null }], races: [structuredClone(race)] }
}
let current: Snapshot
const get = vi.mocked(readScreen)
const mounted: VueWrapper[] = []
function open(publicView = true) {
  const wrapper = mount(LiveTvScreen, { props: { eventId: 'event', publicView } })
  mounted.push(wrapper)
  return wrapper
}
async function advance(seconds: number) { await vi.advanceTimersByTimeAsync(seconds * 1000) }
beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(Math, 'random').mockReturnValue(0)
  vi.setSystemTime(new Date(start))
  current = fixture()
  get.mockReset().mockImplementation(async () => ({ data: { ...structuredClone(current), serverUtc: new Date().toISOString() } }) as Awaited<ReturnType<typeof readScreen>>)
})
afterEach(() => {
  mounted.splice(0).forEach(w => w.unmount())
  vi.restoreAllMocks()
  vi.useRealTimers()
})
it('rotates through all five modes over 100 seconds independently of the 15-second poll', async () => {
  const screen = open()
  await advance(0)
  expect(screen.text()).toContain('Race overview')
  expect(screen.text()).toContain('5%')
  await advance(20)
  expect(screen.text()).toContain('Latest finishers')
  expect(screen.text()).toContain('Open')
  expect(screen.text()).toContain('Provisional')
  expect(screen.text()).toContain('01:02:03')
  expect(screen.text()).toContain(finish.name)
  await advance(20)
  expect(screen.text()).toContain('Live leaderboard')
  expect(screen.text()).toContain('#1')
  await advance(20)
  expect(screen.text()).toContain('Checkpoint updates')
  expect(screen.text()).toContain('2026-12-17 15:00 (3hrs)')
  await advance(20)
  expect(screen.text()).toContain('Race announcements')
  expect(screen.text()).toContain('<img')
  expect(screen.find('img').exists()).toBe(false)
  await advance(20)
  expect(screen.text()).toContain('Race overview')
  expect(get).toHaveBeenCalledTimes(7)
  expect(get.mock.calls[0]?.[2]).toBeNull()
})
it('preempts a new spotlight, expires emergency by server time and resumes only once', async () => {
  const screen = open()
  await advance(0)
  current.races[0]!.latest.unshift({ ...finish, key: 'new', name: 'New runner' })
  current.messages = [{ ...current.messages[0]!, priority: 'Emergency', expiresUtc: '2026-12-17T04:00:18Z' }]
  await advance(16)
  expect(screen.text()).toContain('Emergency')
  expect(screen.text()).not.toContain('Finish spotlight')
  await advance(3)
  expect(screen.text()).toContain('Finish spotlight')
  await advance(13)
  expect(screen.text()).not.toContain('Finish spotlight')
})
it('preserves a stale screen, suppresses reconnect highlights, and blanks a revoked display', async () => {
  const screen = open()
  await advance(0)
  get.mockRejectedValueOnce(new Error('offline'))
  await advance(16)
  expect(screen.text()).toContain('Stale data')
  expect(screen.text()).toContain('Trail')
  current.races[0]!.latest.push({ ...finish, key: 'offline' })
  await advance(15)
  expect(screen.text()).toContain('Connected')
  expect(screen.text()).not.toContain('Finish spotlight')
  get.mockRejectedValueOnce({ response: { status: 404 } })
  await advance(15)
  expect(screen.text()).toContain('Live display unavailable')
  expect(screen.text()).not.toContain('Trail')
})
it.each([true, false])('stops a rejected display permanently (public=%s)', async publicView => {
  if (!publicView) sessionStorage.setItem('tv-view:event', 'test-grant')
  const screen = open(publicView)
  await advance(0)
  expect(screen.text()).toContain('Trail')
  get.mockRejectedValueOnce({ response: { status: publicView ? 404 : 401, data: publicView ? {} : { code: 'event_not_live' } } })
  await advance(15)
  window.dispatchEvent(new Event('online'))
  await advance(90)
  expect(get).toHaveBeenCalledTimes(2)
  if (publicView) expect(screen.text()).not.toContain('This event is not live')
  else expect(screen.text()).toContain('This event is not live. Live race updates are currently unavailable.')
  expect(screen.find('time').exists()).toBe(false)
  expect(screen.text()).not.toContain('Reconnecting')
  expect(screen.text()).toContain('Live display unavailable')
  expect(screen.text()).not.toContain('Trail')
  expect(sessionStorage.getItem('tv-view:event')).toBeNull()
})

it.each([true, false])('shows every simultaneous finish with a safe name in four columns (public=%s)', async publicView => {
  current.settings.enabled = ['finishers']
  current.races[0]!.latest.push({ ...finish, key: 'b', bib: '0071', name: ' ', official: true })
  const screen = open(publicView)
  await advance(0)
  expect(screen.findAll('.legend span').map(cell => cell.text())).toEqual(
    ['Bib Number', 'Runner Name', 'Race Category', 'Elapsed Time'])
  expect(screen.findAll('.finisher-name').map(cell => cell.text()).sort()).toEqual([finish.name, 'Bib 0071'])
  expect(screen.findAll('.finish-result small').map(cell => cell.text()).sort()).toEqual(['Official', 'Provisional'])
  expect(screen.findAll('.race-category').every(cell => cell.text() === 'Trail · Open')).toBe(true)
})

it('keeps an ambiguous organizer 404 generic and stops polling', async () => {
  const screen = open(false)
  await advance(0)
  get.mockRejectedValueOnce({ response: { status: 404 } })
  await advance(60)
  expect(screen.text()).toContain('Live display unavailable')
  expect(screen.text()).not.toContain('This event is not live')
  expect(screen.text()).not.toContain('Trail')
  expect(get).toHaveBeenCalledTimes(2)
})

it('keeps all 120 characters in both finisher views', async () => {
  current.settings.enabled = ['finishers']
  const name = 'W'.repeat(120)
  current.races[0]!.latest[0]!.name = name
  const screen = open()
  await advance(0)
  expect(screen.get('.finisher-name').text()).toBe(name)
  current.races[0]!.latest.unshift({ ...finish, key: 'long', name })
  await advance(16)
  expect(screen.get('.highlight h3').text()).toBe(name)
})

it('uses the bib in a restricted spotlight and retains elapsed time and status', async () => {
  const screen = open()
  await advance(0)
  current.races[0]!.latest.unshift({ ...finish, key: 'fallback', name: '', official: true })
  await advance(16)
  expect(screen.get('.highlight h3').text()).toBe('Bib 0042')
  expect(screen.get('.highlight small').text()).toContain('Trail · Open')
  expect(screen.get('.finish-time').text()).toContain('01:02:03')
  expect(screen.get('.finish-time').text()).toContain('Official')
})

it('aborts on teardown and does not overlap requests', async () => {
  get.mockImplementationOnce(() => new Promise(() => {}))
  const screen = open()
  await advance(100)
  expect(get).toHaveBeenCalledTimes(1)
  expect(screen.text()).toContain('Waiting for race data')
  const signal = get.mock.calls[0]![3]
  screen.unmount()
  expect(signal.aborted).toBe(true)
  expect(retryMs(20)).toBe(60000)
})
it('adopts server configuration without reloading and handles no races', async () => {
  current.races = []
  const screen = open()
  await advance(0)
  expect(screen.text()).toContain('No active races')
  current.settings.enabled = ['finishers']
  current.settings.theme = 'light'
  await advance(16)
  expect(screen.classes()).toContain('light')
  expect(screen.text()).toContain('Waiting for accepted finishes')
})
it('cycles subviews fairly in independent sessions and sums classifications', async () => {
  current.settings.enabled = ['overview']
  current.races.push({ ...race, name: 'Other', id: 'b' })
  expect(totals(current.races).registered).toBe(80)
  const first = open()
  await advance(11)
  const second = open()
  await advance(10)
  expect(first.find('.race-strip').text()).toContain('Other')
  expect(second.find('.race-strip').text()).toContain('Trail')
})
it('does not replay corrections or withdrawn finishers', () => {
  const highlights = new Highlights()
  const prior = { race: 'Trail', finish }
  highlights.update([prior], true)
  highlights.update([{ ...prior, finish: { ...finish, official: true } }], true)
  expect(highlights.keys).toEqual([])
  const fresh = { ...prior, finish: { ...finish, key: 'second' } }
  highlights.update([prior, fresh], true)
  expect(highlights.keys).toEqual(['second'])
  highlights.update([prior], true)
  highlights.update([prior, fresh], true)
  expect(highlights.keys).toEqual([])
})

it('omits null and negative elapsed times from numbered positions', async () => {
  current.settings.enabled = ['leaderboard']
  current.races[0]!.boards[0]!.rows.unshift({ ...finish, key: 'bad', name: 'Negative', elapsed: -1 },
    { ...finish, key: 'missing', name: 'Missing', elapsed: null })
  const screen = open()
  await advance(0)
  expect(screen.text()).not.toMatch(/Negative|Missing/)
  expect(screen.text()).toContain('#1')
})

it('expires a known emergency offline and removes an unpublished emergency on reconnect', async () => {
  current.messages = [{ ...current.messages[0]!, priority: 'Emergency', expiresUtc: '2026-12-17T04:00:18Z' }]
  const screen = open()
  await advance(0)
  get.mockRejectedValueOnce(new Error('offline'))
  await advance(16)
  expect(screen.text()).toContain('Emergency')
  expect(screen.text()).toContain('Stale data')
  await advance(3)
  expect(screen.text()).not.toContain('Emergency')
  current.messages[0]!.expiresUtc = null
  await advance(12)
  expect(screen.text()).toContain('Emergency')
  get.mockRejectedValueOnce(new Error('offline'))
  await advance(15)
  current.messages = []
  await advance(15)
  expect(screen.text()).not.toContain('Emergency')
  expect(screen.text()).toContain('Connected')
})

it('staggers startup and capped retries without overlapping', async () => {
  vi.mocked(Math.random).mockReturnValue(0.8)
  get.mockRejectedValueOnce(new Error('offline'))
  open()
  await advance(1)
  expect(get).not.toHaveBeenCalled()
  await advance(1)
  expect(get).toHaveBeenCalledTimes(1)
  expect(retryMs(1)).toBe(12600)
  expect(retryMs(10)).toBe(50400)
  await advance(13)
  expect(get).toHaveBeenCalledTimes(2)
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  window.dispatchEvent(new Event('offline'))
  window.dispatchEvent(new Event('online'))
  window.dispatchEvent(new Event('online'))
  await advance(1)
  expect(get).toHaveBeenCalledTimes(2)
  await advance(1)
  expect(get).toHaveBeenCalledTimes(3)
})

it('spotlights a late acceptance outside the recent crossing list exactly once', async () => {
  const row = current.races[0]!
  row.updates = [{ finish, at: start, replacement: false }]
  row.latest = Array.from({ length: 20 }, (_, i) => ({ ...finish, key: String(i) }))
  const screen = open()
  await advance(0)
  row.updates.push({ finish: { ...finish, key: 'late', name: 'Late upload', finish: '2026-12-17T01:00:00Z' },
    at: '2026-12-17T04:00:10Z', replacement: false })
  await advance(16)
  expect(screen.text()).toContain('Late upload')
  row.updates[1]!.replacement = true
  await advance(31)
  expect(screen.text()).not.toContain('Finish spotlight')
})

it('bounds a long synthetic session without replay after old decisions resurface', () => {
  const h = new Highlights()
  const entry = (n: number) => ({ race: 'Trail', finish: { ...finish, key: String(n) }, at: new Date(n * 1000).toISOString() })
  h.update([entry(0)], false)
  for (let i = 1; i <= 50000; i++) h.update([entry(i)], true)
  h.update([entry(1)], true)
  expect(h.keys).toEqual([])
  h.update(Array.from({ length: 60 }, (_, i) => entry(50100 - i)), true)
  expect(h.keys).toHaveLength(30)
  h.update([entry(50101)], false)
  expect(h.keys).toEqual([])
})
