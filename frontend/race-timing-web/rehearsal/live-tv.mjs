import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { chromium } from '../../../race-day-pwa/node_modules/playwright/index.mjs'

const apiOrigin = process.env.REHEARSAL_API_ORIGIN || 'http://127.0.0.1:16222'
const webOrigin = process.env.REHEARSAL_ADMIN_ORIGIN || 'http://127.0.0.1:16224'
const checkpointOrigin = process.env.REHEARSAL_CHECKPOINT_ORIGIN || 'http://127.0.0.1:16225'
const adminEmail = process.env.REHEARSAL_EMAIL || 'director@rehearsal.example.test'
const password = process.env.REHEARSAL_PASSWORD
assert.ok(password, 'Set disposable rehearsal credentials')
for (const origin of [apiOrigin, webOrigin, checkpointOrigin]) {
  assert.ok(['127.0.0.1', 'localhost'].includes(new URL(origin).hostname), 'Rehearsal requires loopback origins')
}
const size = Number(process.env.TV_RUNNERS || 100)
assert.ok([100, 500, 1000].includes(size))
const output = resolve(process.env.REHEARSAL_OUTPUT || 'tv-evidence')
await mkdir(output, { recursive: true })
let adminToken
async function api(path, method = 'GET', body, token = adminToken, key) {
  const response = await fetch(apiOrigin + '/api/v1' + path, {
    method, headers: { 'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(key ? { 'Idempotency-Key': key } : {}) },
    ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
  })
  const value = await response.text()
  assert.ok(response.ok, `${method} ${path}: ${response.status}`)
  return value ? JSON.parse(value) : null
}
const post = (path, body) => api(path, 'POST', body)
const put = (path, body) => api(path, 'PUT', body)
const iso = ms => new Date(ms).toISOString()
const suffix = randomUUID().slice(0, 8)
const login = email => api('/auth/login', 'POST', { email, password }, null)
adminToken = (await login(adminEmail)).accessToken
const organizer = await post('/organizers', { name: `Sierra Trail Series`, slug: `operations-${suffix}` })
function eventBody(name, slug) {
  return { organizerId: organizer.id, name, slug: slug + '-' + suffix,
    organizerName: organizer.name, timeZoneId: 'Asia/Manila',
    startDateUtc: iso(Date.now() - 3_600_000), endDateUtc: iso(Date.now() + 86_400_000) }
}
const event = await post('/events', eventBody('Mountain Trail Challenge', 'mountain-trail'))

const base = '/events/' + event.id
const timing = base + '/timing'
const checkpoints = []
for (const [index, name] of ['Start', 'Ridge Aid', 'Finish'].entries()) {
  checkpoints.push(await post(timing + '/checkpoints', { name, code: 'C' + index }))
}
const races = []
for (const km of [30, 60]) {
  const course = await post(base + '/courses', { name: `${km}K course`, distanceKm: km })
  await put(base + '/courses/' + course.id + '/checkpoints', { distanceKm: km,
    checkpoints: checkpoints.map((station, index) => ({ name: station.name, code: 'P' + index, sequence: index + 1,
      distanceFromStartKm: km * index / 2, isStart: index === 0, isFinish: index === 2, isMandatory: true, hasCutoff: index === 1, cutoffDurationSeconds: index === 1 ? 14400 : null })) })
  const race = await post(base + '/races', { name: `${km}K`, courseId: course.id,
    startAt: iso(Date.now() - 1_800_000), ensureRegistrationCategory: true })
  const configuration = await api(base + '/configuration')
  const points = configuration.courses.find(row => row.id === course.id).checkpoints
  for (const [index, point] of points.entries()) {
    await put(timing + '/courses/' + course.id + '/occurrences/' + point.id + '/checkpoint', { checkpointId: checkpoints[index].id })
  }
  races.push({ race, points, runners: [] })
}
for (const status of ['Published', 'RegistrationOpen']) await api(base + '/status', 'PATCH', { status })
for (let index = 0; index < size; index++) {
  const row = races[Math.floor(index / (size / 2))]
  const bib = String(1001 + index)
  const runner = await post('/organizers/' + organizer.id + '/runners', { firstName: 'Synthetic', lastName: 'Runner ' + bib,
    publicDisplayName: process.env.TV_VISUAL && index === 0 ? 'Alexandria ' + 'Montes '.repeat(10).trim() : ['Ari Flores', 'Noel Cruz', 'Jules Santos', 'Casey Lim', 'Emi Reyes', 'Alex Chua'][index % 6],
    gender: index % 2 ? 'Female' : 'Male' })
  row.runners.push(await post(base + '/registrations', {
    raceId: row.race.id, runnerId: runner.id, bibNumber: bib, status: 'Confirmed',
  }))
}
async function invite(role, label) {
  const email = `${label}-${suffix}@rehearsal.example.test`
  const invitation = await post('/organizers/' + organizer.id + '/invitations', { email, role })
  await api('/invitations/register', 'POST', {
    token: new URL(invitation.developmentAcceptanceUrl).searchParams.get('token'), email, password, displayName: label,
  }, null)
  return { email, ...await login(email) }
}
const marshal = await invite('CheckpointMarshal', 'Marshal')
const director = await invite('RaceDirector', 'Race Director'.toLowerCase().replace(' ', '-'))
const stationPath = station => timing + '/checkpoints/' + station.id
for (const station of checkpoints) {
  station.generation = (await put(stationPath(station) + '/assignments/' + marshal.user.id, { active: true })).generation
}
for (const status of ['RegistrationClosed', 'Ready']) await api(base + '/status', 'PATCH', { status })
for (const row of races) await post(timing + '/races/' + row.race.id + '/arm', {})
await api(base + '/status', 'PATCH', { status: 'Live' })
for (const row of races) await post(timing + '/races/' + row.race.id + '/gun-starts',
  { gunAtUtc: iso(Date.now() - 1_800_000), reason: 'Synthetic race start' })
async function crossing(row, index, visitIndex, deviceId = randomUUID(), lag = 0) {
  const runner = row.runners[index]
  const checkpoint = checkpoints[visitIndex]
  return api(stationPath(checkpoint) + '/observations', 'POST', {
    observationId: randomUUID(), registrationId: runner.id, raceId: row.race.id, bibNumber: runner.bibNumber,
    occurrenceId: row.points[visitIndex].id, observedAtUtc: iso(Date.now() - (3 - visitIndex) * 60_000 - index * 1000 - lag),
    deviceId, assignmentGeneration: checkpoint.generation, source: 'Manual',
  }, marshal.accessToken, randomUUID())
}


const tv = timing + '/live-tv'
const publicPath = '/public/events/' + event.id + '/live-tv'
let config = await api(tv)
async function configure(enabled = true) {
  const updated = await put(tv, { settings: config.settings, revision: config.revision, publicEnabled: enabled })
  config.revision = updated.revision
}
for (const race of races) {
  for (let i = 0; i < 10; i++) for (let point = 0; point < (i < 7 ? 3 : 2); point++)
    assert.equal((await crossing(race, i, point)).outcome, 'Accepted')
}
await configure()
await post(tv + '/announcements', { title: 'Finish village opens at noon', message: 'Collect your finisher shirt at the pavilion. Please keep the finish chute clear for incoming runners.', priority: 'Normal', active: true })
const sample = await api(publicPath, 'GET', undefined, null)
assert.equal(sample.races.length, 2)
assert.equal(sample.races[0].latest.length, 7)
assert.equal(sample.races[0].registered, size / 2)
assert.ok(!JSON.stringify(sample).includes('Synthetic'))
console.log('Verified two races and accepted results', size)

if (size === 100 && process.env.TV_CLIENTS == null) {
  const browser = await chromium.launch({ executablePath: process.env.REHEARSAL_BROWSER, headless: true })
  try {
    const page = await browser.newPage({ viewport: { width: 1600, height: 1120 } })
    page.setDefaultTimeout(12000)
    await page.goto(webOrigin + base + '?tab=live-tv')
    await page.getByLabel('Email address').fill(director.email)
    await page.getByLabel('Password', { exact: true }).fill(password)
    await page.getByRole('button', { name: 'Sign in', exact: true }).click()
    await page.getByText('Save configuration', { exact: true }).waitFor()
    if (process.env.TV_EXTENDED) {
      const shortened = process.env.TV_EXTENDED === 'short'
      const popup = page.waitForEvent('popup')
      await page.getByText('Open organizer display', { exact: true }).click()
      const tvPage = await popup
      await tvPage.getByText('Connected', { exact: true }).waitFor()
      assert.equal(await tvPage.evaluate(() => sessionStorage.getItem('racebib.accessToken') === null), true)
      console.log('Verified isolated TV launch', shortened ? 'short token' : '16 minute run')
      if (shortened) {
        await page.goto(webOrigin + '/tv/' + event.id)
        await page.getByText('Connected', { exact: true }).waitFor()
      }
      const start = Date.now()
      let reads = 0
      tvPage.on('response', response => {
        if (response.url().endsWith('/live-tv/session/snapshot') && response.ok()) reads++
      })
      await tvPage.waitForTimeout(shortened ? 100000 : 960000)
      await tvPage.reload()
      await tvPage.getByText('Connected', { exact: true }).waitFor()
      assert.ok(reads >= (shortened ? 6 : 50))
      if (shortened) {
        await page.reload()
        await page.getByText('Connected', { exact: true }).waitFor()
      }
      assert.equal((await fetch(apiOrigin + '/api/v1' + tv, { headers: { Authorization: 'Bearer ' + director.accessToken } })).status, 401)
      console.log('Verified expired organizer JWT, sustained view and reload', Date.now() - start, reads)
      await browser.close()
      process.exit(0)
    }
    await page.evaluate(() => document.fonts.ready)
    await page.screenshot({ path: resolve(output, 'organizer.png'), fullPage: true })
    const screen = await browser.newPage({ viewport: { width: 1920, height: 1080 } })
    screen.setDefaultTimeout(12000)
    await screen.goto(webOrigin + publicPath)
    await screen.getByText('Connected', { exact: true }).waitFor()
    await screen.keyboard.press('Space')
    const names = ['overview', 'finishers', 'leaderboard', 'checkpoints', 'announcements']
    async function capture(name) {
      for (const [width, height] of [[1280,720],[3840,2160],[1920,1080]]) {
        await screen.setViewportSize({ width, height })
        await screen.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
        const ok = await screen.locator('.canvas').evaluate(el => {
          const ticker = el.querySelector('.ticker')?.getBoundingClientRect()
          const canvas = el.getBoundingClientRect()
          if (!ticker || Math.abs(ticker.width - canvas.width) > 1 || Math.abs(ticker.bottom - canvas.bottom) > 1) return false
          const content = el.querySelectorAll('.hero h3,.hero p,.competitor,.point,.arrivals,.stats,.race-strip')
          return el.scrollHeight <= el.clientHeight + 1 && el.scrollWidth <= el.clientWidth + 1 &&
            [...content].every(item => item.getBoundingClientRect().bottom <= ticker.top + 1 &&
              item.scrollHeight <= item.clientHeight + 1 && item.scrollWidth <= item.clientWidth + 1)
        })
        if (!ok) console.log('Verified layout metrics', await screen.locator('.canvas').evaluate(el =>
          JSON.stringify([el, ...el.querySelectorAll('.hero h3,.hero p,.ticker')].map(item =>
            [item.tagName,item.clientWidth,item.scrollWidth,item.clientHeight,item.scrollHeight,item.getBoundingClientRect().bottom]))))
        assert.ok(ok, name + ' overflow at ' + width)
        await screen.screenshot({ path: resolve(output, name + '-' + height + '.png') })
      }
    }
    const track = screen.locator('.ticker .ticker-track')
    await track.waitFor()
    await screen.emulateMedia({ reducedMotion: 'reduce' })
    await screen.locator('.ticker .viewport.reading[tabindex="0"]').waitFor({ state: 'visible', timeout: 5000 })
    assert.equal(await track.evaluate(el => getComputedStyle(el).animationName), 'none')
    await screen.emulateMedia({ reducedMotion: 'no-preference' })
    await screen.locator('.ticker .viewport:not(.reading)[tabindex="-1"]').waitFor({ state: 'visible', timeout: 5000 })
    await screen.waitForFunction(() => {
      const strip = document.querySelector('.ticker .ticker-track')
      return strip?.getAnimations().some(animation => animation.playState === 'running')
    }, null, { timeout: 5000 })
    assert.ok(await track.evaluate(el => el.getAnimations().some(animation => animation.playState === 'running')))
    assert.notEqual(await track.evaluate(el => getComputedStyle(el).animationName), 'none')
    for (const [i, name] of names.entries()) {
      if (i) await screen.keyboard.press('ArrowRight')
      if (name === 'checkpoints') {
        await screen.keyboard.press('ArrowRight')
        await screen.locator('select').selectOption('checkpoints')
      }
      await screen.waitForTimeout(4100)
      await capture(name)
    }
    const emergency = await post(tv + '/announcements', {
      title: 'Emergency weather advisory • Seek shelter and wait for clearance at the nearby aid station',
      message: 'Stop at the next staffed checkpoint and move under shelter. Do not cross streams or return to the trail while lightning is nearby. Follow marshal instructions, stay with your group and keep the access lane clear for emergency crews. If you are still at the finish, remain inside the pavilion. Wait for the race director to issue an all-clear before continuing.',
      priority: 'Emergency', active: true,
    })
    await screen.locator('.hero.emergency').waitFor({ timeout: 25000 })
    await screen.locator('.hero.emergency').evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)))
    assert.equal((await screen.locator('.hero h3').innerText()).length, 90)
    assert.equal((await screen.locator('.hero p').innerText()).trim().length, 360)
    await capture('emergency')
    await screen.context().setOffline(true)
    await screen.getByText('Stale data', { exact: true }).waitFor()
    await api(tv + '/announcements/' + emergency.id + '?revision=1', 'DELETE')
    await screen.context().setOffline(false)
    await screen.getByText('Connected', { exact: true }).waitFor()
    await screen.locator('.hero.emergency').waitFor({ state: 'detached' })
    // Post an old crossing after the chronological list fills. A new screen baselines
    // the earlier acceptances before we synchronize the final runner.
    const row = races[0]
    for (let index = 10; index < 25; index++) {
      for (let point = 0; point < 3; point++) assert.equal((await crossing(row, index, point)).outcome, 'Accepted')
    }
    await configure()
    await screen.reload()
    await screen.getByText('Connected', { exact: true }).waitFor()
    const bib = row.runners[25].bibNumber
    for (let point = 0; point < 3; point++)
      assert.equal((await crossing(row, 25, point, undefined, 300000)).outcome, 'Accepted')
    await configure()
    const refreshed = (await api(publicPath, 'GET', undefined, null)).races.find(r => r.id === row.race.id)
    assert.equal(refreshed.latest.length, 20)
    assert.ok(!refreshed.latest.some(f => f.bib === bib))
    assert.ok(refreshed.updates.some(u => u.finish.bib === bib && !u.replacement))
    await screen.locator('.highlight').getByText('Bib ' + bib, { exact: false }).waitFor({ timeout: 24000 })
    console.log('Verified late acceptance outside chronological list')
    console.log('Verified TV controls, recovery, five modes and screen sizes')
  } finally { await browser.close() }
}

// Each case runs against a fresh, disposable stack. Four fixed device IDs, disjoint
// runners, paced starts and accepted crossings in visit order. Never retry failed writes.
async function measure() {
  const clients = Number(process.env.TV_CLIENTS)
  const stagger = process.env.TV_STAGGER === '1'
  const server = process.env.TV_API_CONTAINER
  const db = process.env.TV_DB_CONTAINER
  for (const id of [server, db]) assert.match(id, /^[a-f0-9]{64}$/)
  const ms = Number(process.env.TV_DURATION || 33000)
  const reads = [], cold = [], warm = [], writes = [], dashboard = []
  let accepted = 0, rejected = 0, errors = 0, bytes = 0, attempted = 0
  const devices = Array.from({ length: 4 }, () => randomUUID())
  const jobs = []
  for (let i = 10; i < size / 2; i++) for (const row of races) jobs.push({ row, i })
  const sql = "SELECT COALESCE(SUM(SUM_TIMER_WAIT),0) FROM performance_schema.events_statements_summary_by_digest WHERE SCHEMA_NAME='smoke'"
  const dbTime = () => Number(execFileSync('docker', ['exec', db, 'sh', '-c',
    'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -N -B -e "' + sql + '"'])) / 1e9
  const timed = async (group, work) => {
    const t = performance.now()
    try { return await work() } catch { errors++ }
    finally { group.push(performance.now() - t) }
  }
  const summary = list => {
    if (!list.length) return null
    list.sort((a,b) => a-b)
    return [50,95,99].map(p => Math.round(list[Math.ceil(p * list.length / 100) - 1] * 10) / 10)
  }
  const stats = () => JSON.parse(execFileSync('docker', ['exec', server, 'tail', '-1', '/tmp/tv-meter'], { encoding: 'utf8' }))
  await api(timing + '/operations')
  await configure()
  const beforeDb = dbTime()
  const before = stats()
  const start = performance.now()
  const until = offset => new Promise(resolve => setTimeout(resolve, Math.max(0, start + offset - performance.now())))
  const polls = Array.from({ length: clients }, async (_, i) => {
    for (let t = stagger ? 2500 * i / clients : 0; t < ms; t += 15000) {
      await until(t)
      const response = await timed(reads, () => api(publicPath, 'GET', undefined, null))
      if (response) {
        bytes = Math.max(bytes, Buffer.byteLength(JSON.stringify(response)))
        // First wave exercises a forced miss. An extra warm check follows each wave.
        cold.push(reads.at(-1))
      }
      if (t + 4000 < ms) {
        await until(t + 4000)
        await timed(warm, () => api(publicPath, 'GET', undefined, null))
      }
    }
  })
  const background = async () => {
    for (let t = 0; t < ms; t += 3000) {
      await until(t)
      await timed(dashboard, () => api(timing + '/operations'))
    }
  }
  const workers = devices.map(async (device, d) => {
    for (let j = d; j < jobs.length; j += devices.length) {
      const { row, i } = jobs[j]
      for (let point = 0; point < 3; point++) {
        await until((Math.floor(j / 4) * 3 + point) * ms / (Math.ceil(jobs.length / 4) * 3))
        attempted++
        const result = await timed(writes, () => crossing(row, i, point, device))
        if (result?.outcome === 'Accepted') accepted++
        else if (result) rejected++
      }
    }
  })
  await Promise.all([...polls, ...workers, background()])
  const duration = performance.now() - start
  const dbMs = Math.round(dbTime() - beforeDb)
  const samples = execFileSync('docker', ['exec', server, 'cat', '/tmp/tv-meter'], { encoding: 'utf8' })
    .trim().split('\n').map(line => JSON.parse(line)).filter(s => s.at > before.at)
  const last = samples.at(-1)
  const max = key => Math.max(...samples.map(s => s[key]))
  const mb = v => Math.round(v / 1048576)
  const result = { size, clients, stagger, attempted, accepted, rejected, errors, durationMs: Math.round(duration),
    perSecond: +(accepted * 1000 / duration).toFixed(2), writeMs: summary(writes), coldWaveMs: summary(cold),
    warmMs: summary(warm), dashboardMs: summary(dashboard), bytes, dbMs,
    cpu: Math.round(100 * (last.cpu - before.cpu) / (last.at - before.at)),
    peakRss: mb(max('rss')), steadyRss: mb(summary(samples.slice(-25).map(s => s.rss))[0]),
    heap: mb(last.heap), committed: mb(last.committed), peakUsed: last.peak, sampledUsed: max('used'),
    waiting: last.waiting, endIdle: last.idle }
  console.log('Sample', JSON.stringify(result))
  await writeFile(resolve(output, 'case-' + [size,clients,+stagger].join('-') + '.json'), JSON.stringify(result, null, 2))
  assert.equal(accepted, attempted)
  assert.equal(errors, 0)
}
if (process.env.TV_CLIENTS != null) await measure()
await configure(false)
assert.equal((await fetch(apiOrigin + '/api/v1' + publicPath)).status, 404)
