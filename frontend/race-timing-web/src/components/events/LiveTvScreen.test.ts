import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import LiveTvPage from '../../pages/LiveTvPage.vue'
import LiveTvTicker from './LiveTvTicker.vue'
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
it('uses the longest displayed race, then replaces its schedule with the official gun on refresh', async () => {
  current.races.push({ ...race, id: 'long', distanceKm: 100, starts: [], scheduledGunUtc: '2026-12-16T02:58:57Z' })
  current.races[0]!.distanceKm = 10
  const screen = open()
  await advance(0)
  const clock = () => screen.get('header .clock').text()
  expect(clock()).toBe('1d 01:01:03')
  expect(screen.get('header').text()).not.toMatch(/elapsed time/i)
  expect(screen.get('.status').text()).toBe('Connected')
  expect(screen.get('.connection time').text()).toContain('Updated')
  await advance(1)
  expect(clock()).toBe('1d 01:01:04')
  current.races[1]!.starts = [{ name: 'A', at: '2026-12-16T03:00:00Z' }]
  await advance(14)
  expect(clock()).toBe('1d 01:00:15')
})

it('holds zero before the scheduled gun and ticks past it in organizer view', async () => {
  current.races[0]!.starts = []
  current.races[0]!.scheduledGunUtc = '2026-12-17T04:00:02Z'
  const screen = open(false)
  await advance(1)
  expect(screen.get('.clock').text()).toBe('00:00:00')
  await advance(2)
  expect(screen.get('.clock').text()).toBe('00:00:01')
})

it('rotates through all five modes over 100 seconds independently of the 15-second poll', async () => {
  const screen = open()
  await advance(0)
  expect(screen.get('.clock').text()).toBe('00:00:00')
  expect(screen.text()).toContain('Race overview')
  expect(screen.text()).toContain('5%')
  expect(screen.text()).not.toMatch(/DNS|DNF|DQ|official|provisional/i)
  await advance(20)
  expect(screen.get('.clock').text()).toBe('00:00:20')
  expect(screen.text()).toContain('Latest finishers')
  expect(screen.text()).toContain('Open')
  expect(screen.text()).not.toMatch(/Official|Provisional/)
  expect(screen.text()).toContain('01:02:03.000')
  expect(screen.text()).toContain(finish.name)
  await advance(20)
  expect(screen.get('.clock').text()).toBe('00:00:40')
  expect(screen.text()).toContain('Live leaderboard')
  expect(screen.text()).toContain('#1')
  expect(screen.findAll('.legend span').map(cell => cell.text())).toEqual(
    ['Bib', 'Runner', 'Rank / division', 'Checkpoint', 'Elapsed'])
  expect(screen.get('.competitor').element.children).toHaveLength(5)
  expect(screen.text()).not.toMatch(/Official|Provisional/)
  await advance(20)
  expect(screen.get('.clock').text()).toBe('00:01:00')
  expect(screen.text()).toContain('Checkpoint updates')
  expect(screen.text()).toContain('2026-12-17 15:00 (03:00:00)')
  await advance(20)
  expect(screen.get('.clock').text()).toBe('00:01:20')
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
  expect(screen.findAll('.finish-result').map(cell => cell.text())).toEqual(['01:02:03.000', '01:02:03.000'])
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

it('uses the bib in a restricted spotlight and retains elapsed and crossing times', async () => {
  const screen = open()
  await advance(0)
  current.races[0]!.latest.unshift({ ...finish, key: 'fallback', name: '', official: true })
  await advance(16)
  expect(screen.get('.highlight h3').text()).toBe('Bib 0042')
  expect(screen.get('.highlight small').text()).toContain('Trail · Open')
  expect(screen.get('.finish-time').text()).toContain('01:02:03.000')
  expect(screen.get('.finish-time span').text()).toBe('12:00:00')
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

it('shows server ranks and checkpoint times beyond a day on refresh', async () => {
  current.settings.enabled = ['leaderboard']
  const rows = [{ ...finish, checkpoint: 'Finish', rank: 1 },
    { ...finish, key: 'b', checkpoint: 'Ridge', rank: 2, elapsed: 90061000000 }]
  current.races[0]!.boards[0]!.standings = rows
  const screen = open()
  await advance(0)
  expect(screen.text()).toContain('1d 01:01:01.000')
  expect(screen.text()).toContain('Ridge')
  expect(screen.text()).toContain('#2')
  current = structuredClone(current)
  current.races[0]!.boards[0]!.standings!.pop()
  await advance(16)
  expect(screen.text()).not.toContain('Ridge')
})

it('restores legacy finish ties on refresh and respects server ranks when standings return', async () => {
  current.settings.enabled = ['leaderboard']
  const board = current.races[0]!.boards[0]!
  board.rows = [90612, 90612, 90930].map((seconds, i) => ({
    ...finish, key: String(i), bib: String(100 + i), elapsed: seconds * 1_000_000,
  }))
  // Equal times at different checkpoints do not imply a tie.
  const standings = board.rows.map((row, i) => ({
    ...row, checkpoint: ['Finish', 'Ridge', 'Valley'][i]!, rank: i + 1,
  }))
  board.standings = standings
  const screen = open()
  const ranks = () => screen.findAll('.competitor').map(row => row.text().match(/#\d+/)?.[0])
  await advance(0)
  expect(ranks()).toEqual(['#1', '#2', '#3'])

  delete board.standings
  await advance(15)
  expect(ranks()).toEqual(['#1', '#1', '#3'])
  expect(screen.text()).toContain('1d 01:10:12.000')
  expect(screen.text()).toContain('1d 01:15:30.000')

  board.standings = standings
  await advance(15)
  expect(ranks()).toEqual(['#1', '#2', '#3'])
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

it('hides the entire ticker when no notices are active and keeps the event clock local', async () => {
  current.messages = []
  const screen = open()
  await advance(0)
  expect(screen.find('.ticker').exists()).toBe(false)
  expect(screen.find('.progress').exists()).toBe(false)
  expect(screen.get('.connection time').text()).toBe('Updated 12:00:00')
  expect(screen.text()).not.toMatch(/Asia\/Manila|Venue display|RaceBib/)
})

it('preserves server order, DOM identity and pause across polls and rotation', async () => {
  current.messages[0]!.message = 'Gate opens now'
  const screen = open()
  await advance(0)
  expect(screen.get('.ticker .item').text()).toBe('Notice — Gate opens now')
  current.messages.push({ ...current.messages[0]!, id: 'two', title: 'Second', message: 'New course' })
  await advance(15)
  expect(screen.findAll('.ticker .item')).toHaveLength(1)
  expect(screen.get('.ticker').text()).not.toContain('Second')
  const track = screen.get('.ticker .item').element
  await screen.get('[aria-label="Pause ticker"]').trigger('click')
  current.messages[0]!.revision++
  await advance(16)
  expect(screen.text()).toContain('Latest finishers')
  expect(screen.get('.ticker .item').element).toBe(track)
  expect(screen.find('[aria-label="Resume ticker"]').exists()).toBe(true)
  await screen.get('[aria-label="Resume ticker"]').trigger('click')
  expect(screen.find('[aria-label="Pause ticker"]').exists()).toBe(true)
  current.messages = []
  await advance(15)
  expect(screen.find('.ticker').exists()).toBe(false)
})

it('replaces normal notices with emergencies and resumes after withdrawal or offline expiry', async () => {
  const normal = current.messages[0]!
  const urgent = { ...normal, id: 'alert', title: 'Shelter', message: 'Stop now', priority: 'Emergency' as const }
  current.messages.push(urgent)
  const screen = open()
  await advance(0)
  expect(screen.get('.ticker.urgent').text()).toContain('Stop now')
  expect(screen.get('.ticker').text()).not.toContain('Notice')
  current.messages = [normal]
  await advance(15)
  expect(screen.get('.ticker').text()).toContain('Notice')
  current.messages.push({ ...urgent, expiresUtc: '2026-12-17T04:00:48Z' })
  await advance(15)
  expect(screen.get('.ticker').text()).toContain('Stop now')
  get.mockRejectedValueOnce(new Error('offline'))
  await advance(19)
  expect(screen.get('.ticker').text()).toContain('Notice')
  expect(screen.text()).not.toContain('Stop now')
})

it('drops an expired last notice between polls', async () => {
  current.messages[0]!.expiresUtc = '2026-12-17T04:00:03Z'
  const screen = open()
  await advance(0)
  expect(screen.find('.ticker').exists()).toBe(true)
  await advance(4)
  expect(screen.find('.ticker').exists()).toBe(false)
  expect(get).toHaveBeenCalledTimes(1)
})

it('discards the previous event when the public display route changes', async () => {
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { name: 'public-tv', path: '/public/events/:id/live-tv', component: LiveTvPage },
  ] })
  await router.push('/public/events/a/live-tv')
  const page = mount(LiveTvPage, { global: { plugins: [router] } })
  mounted.push(page)
  await advance(0)
  expect(page.get('.ticker').text()).toContain('Notice')
  current.messages = []
  await router.push('/public/events/b/live-tv')
  await advance(0)
  expect(page.find('.ticker').exists()).toBe(false)
  expect(get.mock.calls.at(-1)?.[0]).toBe('b')
})

it('crossfades in place and drops both normal notices immediately on emergency', async () => {
  const first = { ...current.messages[0]!, raceName: null }
  const ticker = mount(LiveTvTicker, {
    props: { messages: [first, { ...first, id: 'two', title: 'Second' }] },
    global: { stubs: { transition: false } },
  })
  mounted.push(ticker)
  await advance(20)
  expect(ticker.get('.notice-leave-active strong').text()).toBe('Notice')
  expect(ticker.get('.notice-enter-active strong').text()).toBe('Second')
  await ticker.setProps({ messages: [{ ...first, priority: 'Emergency', title: 'Shelter' }] })
  expect(ticker.findAll('.item')).toHaveLength(1)
  expect(ticker.get('.urgent strong').text()).toBe('Shelter')
  expect(ticker.find('.notice-enter-active').exists()).toBe(false)
})

it('rotates every 20 seconds independently of unchanged 15-second polls', async () => {
  current.messages.push({ ...current.messages[0]!, id: 'two', title: 'Second' })
  const screen = open()
  await advance(0)
  const first = screen.get('.ticker .item').element
  expect(screen.get('.ticker').text()).not.toContain('ANNOUNCEMENTS')
  await advance(19.999)
  expect(get).toHaveBeenCalledTimes(2)
  expect(screen.get('.ticker .item').element).toBe(first)
  await advance(.001)
  expect(screen.get('.ticker strong').text()).toBe('Second')
  await advance(10)
  expect(get).toHaveBeenCalledTimes(3)
  expect(screen.get('.ticker strong').text()).toBe('Second')
  await advance(10)
  expect(screen.get('.ticker strong').text()).toBe('Notice')
})

it('switches off CSS transitions for reduced motion and cleans up the listener', async () => {
  current.messages.push({ ...current.messages[0]!, id: 'two', title: 'Second' })
  const media = Object.assign(new EventTarget(), { matches: true })
  const remove = vi.spyOn(media, 'removeEventListener')
  vi.stubGlobal('matchMedia', () => media)
  try {
    const screen = open()
    await advance(0)
    expect(screen.get('.ticker transition-stub').attributes('css')).toBe('false')
    await advance(20)
    expect(screen.get('.ticker strong').text()).toBe('Second')
    media.matches = false
    media.dispatchEvent(new Event('change'))
    await advance(0)
    expect(screen.get('.ticker transition-stub').attributes('css')).toBe('true')
    current.messages = []
    await advance(15)
    expect(remove).toHaveBeenCalledWith('change', expect.any(Function))
  } finally { vi.unstubAllGlobals() }
})

it('identifies each race without labeling event-wide messages and reacts to race renaming', async () => {
  current.races.push({ ...current.races[0]!, id: 'b', name: '30KM' })
  const base = { ...current.messages[0]!, title: 'Start', message: 'At noon' }
  current.messages = [base, ...['a', 'b', 'unknown'].map(id => ({ ...base, id, raceId: id }))]
  const screen = open()
  await advance(0)
  for (const title of ['Start', '[Trail] Start', '[30KM] Start', '[Race unavailable] Start']) {
    expect(screen.get('.ticker strong').text()).toBe(title)
    await advance(20)
  }
  const before = screen.get('.ticker .item').element
  current.races[0]!.name = '60KM'
  await advance(15)
  await advance(20)
  expect(screen.get('.ticker strong').text()).toBe('[60KM] Start')
  expect(screen.get('.ticker .item').element).not.toBe(before)
})

it('keeps changed notices readable through emergency, clearance and resume while paused', async () => {
  const screen = open()
  await advance(0)
  await screen.get('.ticker button').trigger('click')
  current.messages[0]!.message = 'New instructions'
  await advance(15)
  expect(screen.get('.viewport').text()).toContain('New instructions')
  const strip = screen.get('.ticker .item').element
  await advance(15)
  expect(screen.get('.ticker .item').element).toBe(strip)
  current.messages.push({ ...current.messages[0]!, id: 'safety', priority: 'Emergency', raceId: 'a', title: 'Shelter' })
  await advance(15)
  expect(screen.get('.urgent .viewport strong').text()).toBe('[Trail] Shelter')
  expect(screen.get('.hero.emergency').text()).toContain('Trail')
  current.messages.pop()
  await advance(15)
  expect(screen.get('.viewport').text()).toContain('New instructions')
  await screen.get('[aria-label="Resume ticker"]').trigger('click')
  expect(screen.find('[aria-label="Pause ticker"]').exists()).toBe(true)
})

it.each([true, false])('keeps long titles and branding in a separate row from controls (preview=%s)', async preview => {
  const screen = mount(LiveTvScreen, { props: { eventId: 'event', publicView: false, preview } })
  mounted.push(screen)
  await advance(0)
  expect(screen.find('nav').exists()).toBe(preview)
  await screen.get('main').trigger('pointermove')
  expect(screen.find('header + nav').exists()).toBe(true)
  expect(screen.get('header h1').text()).toBe(current.name.trim())
  expect(screen.get('header small').text()).toBe(current.organizer)
  await advance(4)
  expect(screen.find('nav').exists()).toBe(false)
  expect(screen.find('.ticker').exists()).toBe(true)
})

it('removes paused event announcements permanently on Live access rejection', async () => {
  const screen = open(false)
  await advance(0)
  await screen.get('.ticker button').trigger('click')
  get.mockRejectedValueOnce({ response: { status: 401, data: { code: 'event_not_live' } } })
  await advance(45)
  expect(screen.find('.ticker').exists()).toBe(false)
  expect(screen.text()).toContain('This event is not live')
  expect(get).toHaveBeenCalledTimes(2)
})
