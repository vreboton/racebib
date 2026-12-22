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
const output = resolve(process.env.REHEARSAL_OUTPUT || 'm92-evidence')
await mkdir(output, { recursive: true })
let adminToken
async function api(path, method = 'GET', body, token = adminToken, key) {
  const response = await fetch(apiOrigin + '/api/v1' + path, {
    method, headers: { 'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(key ? { 'Idempotency-Key': key } : {}) },
    body: JSON.stringify(body),
  })
  const value = await response.text()
  assert.ok(response.ok, `${method} ${path}: ${response.status} ${value}`)
  return value ? JSON.parse(value) : null
}
const post = (path, body) => api(path, 'POST', body)
const put = (path, body) => api(path, 'PUT', body)
const iso = ms => new Date(ms).toISOString()
const suffix = randomUUID().slice(0, 8)
const login = email => api('/auth/login', 'POST', { email, password }, null)
adminToken = (await login(adminEmail)).accessToken
const organizer = await post('/organizers', { name: `Trail Operations ${suffix}`, slug: `operations-${suffix}` })
function eventBody(name, slug) {
  return { organizerId: organizer.id, name, slug: slug + '-' + suffix,
    organizerName: organizer.name, timeZoneId: 'Asia/Manila',
    startDateUtc: iso(Date.now() - 3_600_000), endDateUtc: iso(Date.now() + 86_400_000) }
}
const event = await post('/events', eventBody('Mountain Trail Challenge', 'mountain-trail'))
const empty = await post('/events', eventBody('Training Event', 'training'))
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
      distanceFromStartKm: km * index / 2, isStart: index === 0, isFinish: index === 2, isMandatory: true })) })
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
for (let index = 0; index < 100; index++) {
  const row = races[Math.floor(index / 50)]
  const bib = String(1001 + index)
  const runner = await post('/organizers/' + organizer.id + '/runners', { firstName: 'Synthetic', lastName: 'Runner ' + bib })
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

const browser = await chromium.launch({ executablePath: process.env.REHEARSAL_BROWSER, headless: true })
const desktop = await browser.newContext({ viewport: { width: 1440, height: 1000 } })
const page = await desktop.newPage()
const operations = /\/timing\/operations(?:\?|$)/
const requests = []
const pending = new Map()
page.on('request', req => { if (operations.test(req.url())) pending.set(req, performance.now()) })
page.on('response', response => {
  if (pending.has(response.request())) {
    const at = performance.now()
    requests.push({ at, ms: at - pending.get(response.request()), status: response.status() })
    pending.delete(response.request())
  }
})
const target = id => webOrigin + '/events/' + id + '?tab=race-control'
async function signIn(page, email, origin, label) {
  await page.goto(origin)
  await page.getByLabel(label).fill(email)
  await page.getByLabel('Password').fill(password)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
}
const overview = page => page.getByRole('region', { name: 'Live overview' })
const refresh = page => overview(page).getByRole('button', { name: 'Refresh', exact: true }).click()
async function checkMetric(page, label, expected) {
  await overview(page).locator('.metrics div').filter({ has: page.getByText(label, { exact: true }) })
    .locator('dd').getByText(String(expected), { exact: true }).waitFor()
}
async function checkException(page, label, expected) {
  await overview(page).locator('.exceptions dl div').filter({ has: page.getByText(label, { exact: true }) })
    .locator('dd').getByText(String(expected), { exact: true }).waitFor()
}
async function crossing(row, index, visitIndex) {
  const runner = row.runners[index]
  const checkpoint = checkpoints[visitIndex]
  return api(stationPath(checkpoint) + '/observations', 'POST', {
    observationId: randomUUID(), registrationId: runner.id, raceId: row.race.id, bibNumber: runner.bibNumber,
    occurrenceId: row.points[visitIndex].id, observedAtUtc: iso(Date.now() - (3 - visitIndex) * 60_000),
    deviceId: randomUUID(), assignmentGeneration: checkpoint.generation, source: 'Manual',
  }, marshal.accessToken, randomUUID())
}

try {
  await signIn(page, director.email, webOrigin + '/login', 'Email address')
  await page.waitForURL(url => url.pathname !== '/login')
  await page.goto(target(event.id))
  await checkMetric(page, 'Registered', 100)
  await checkMetric(page, 'Started', 0)
  const cadenceStart = requests.at(-1).at
  const poll = page.waitForResponse(response => operations.test(response.url()) && response.status() === 200)
  const first = await crossing(races[0], 0, 0)
  assert.equal(first.outcome, 'Accepted')
  await poll
  await checkMetric(page, 'Started', 1)
  const cadenceMs = requests.at(-1).at - cadenceStart
  assert.ok(cadenceMs >= 14_000 && cadenceMs <= 20_000, `Unexpected poll cadence ${cadenceMs}`)

  const stationContext = await browser.newContext()
  const station = await stationContext.newPage()
  await signIn(station, marshal.email, checkpointOrigin, 'Account email')
  await station.getByText(/^Online \|/).waitFor()
  await station.getByLabel('Assigned Event').selectOption(event.id)
  await station.getByLabel('Assigned Checkpoint').selectOption(checkpoints[1].id)
  await station.getByRole('button', { name: 'Get offline permit' }).click()
  await station.getByText(/minutes remaining/).waitFor()
  await stationContext.setOffline(true)
  const bib = station.getByLabel('Runner bib')
  await bib.fill(races[1].runners[0].bibNumber)
  await bib.press('Enter')
  await station.waitForFunction(() => document.getElementById('bib').value === '')
  await checkMetric(page, 'Started', 1)
  await stationContext.setOffline(false)
  await station.getByText(/0 pending/).waitFor()
  await refresh(page)
  await checkMetric(page, 'Started', 2)
  await stationContext.close()

  await post(timing + '/observations/' + first.observationId + '/resolve',
    { expectedRevision: 1, reason: 'Synthetic adjudication' })
  await refresh(page)
  await checkMetric(page, 'Started', 1)
  await checkException(page, 'Rejected observations', 1)

  for (const row of races) {
    for (let i = 1; i <= 9; i++) {
      assert.equal((await crossing(row, i, 0)).outcome, 'Accepted')
      if (i <= 4) {
        assert.equal((await crossing(row, i, 2)).outcome, 'Accepted')
        await post(timing + '/control/races/' + row.race.id + '/runners/' + row.runners[i].id + '/classification',
          { classification: 'Finished', expectedRevision: 0, reason: 'Synthetic finish confirmation' })
      }
    }
  }
  const summary = await api(timing + '/operations')
  for (const [label, key] of [['Registered', 'registered'], ['Eligible starters', 'eligibleStarters'], ['Started', 'started'],
    ['Official finishers', 'finishers'], ['Inferred on course', 'active']]) {
    await refresh(page)
    await checkMetric(page, label, summary.counts[key])
  }
  await overview(page).getByLabel('Race / distance').press('ArrowDown')
  await page.getByRole('option', { name: /60K/ }).click()
  const selected = await api(timing + '/operations?raceId=' + races[1].race.id)
  await checkMetric(page, 'Registered', selected.counts.registered)
  await checkMetric(page, 'Official finishers', selected.counts.finishers)
  assert.equal(await overview(page).getByRole('heading', { name: /30K/ }).count(), 0)
  await overview(page).getByLabel('Race / distance').press('ArrowDown')
  await page.getByRole('option', { name: 'All races' }).click()
  await checkMetric(page, 'Registered', 100)
  await desktop.setOffline(true)
  await refresh(page)
  await overview(page).getByText('Stale data', { exact: true }).waitFor()
  await checkMetric(page, 'Registered', 100)
  await desktop.setOffline(false)
  await refresh(page)
  await overview(page).getByText('Last updated', { exact: true }).waitFor()
  await page.mouse.move(0, 0)
  await page.screenshot({ path: resolve(output, 'command-center-desktop.png'), fullPage: true, animations: 'disabled' })

  for (const [name, width, height] of [['tablet', 768, 1024], ['mobile', 390, 844]]) {
    await page.setViewportSize({ width, height })
    await page.waitForFunction(() => {
      const drawer = document.querySelector('.v-navigation-drawer--temporary')
      return drawer && drawer.getBoundingClientRect().right <= 0
    })
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${name} has horizontal overflow`)
    await page.screenshot({ path: resolve(output, `command-center-${name}.png`), fullPage: true, animations: 'disabled' })
  }

  await page.goto(target(empty.id))
  await overview(page).getByText('No races have been configured for this event.').waitFor()
  await page.goto(target(event.id))
  await checkMetric(page, 'Registered', 100)
  await api(base + '/status', 'PATCH', { status: 'Completed' })
  await refresh(page)
  await overview(page).getByText('Completed', { exact: true }).waitFor()
  await checkMetric(page, 'Inferred on course', 0)
  await checkMetric(page, 'Official finishers', summary.counts.finishers)
  await put('/platform/organizers/' + organizer.id + '/status', { status: 'Suspended' })
  await refresh(page)
  await overview(page).getByText('You do not have permission to view race operations.').waitFor()
  assert.equal(await overview(page).getByRole('heading', { name: 'Operational summary' }).count(), 0)

  const samples = requests.filter(row => row.status === 200).map(row => row.ms).sort((a, b) => a - b)
  const evidence = { runners: 100, races: 2, cadenceMs, successfulRequests: samples.length,
    medianMs: samples[Math.floor(samples.length / 2)], maxMs: samples.at(-1),
    checked: ['accepted crossing', 'offline capture and sync', 'adjudication', 'race and event selection', 'stale recovery',
      'completion snapshot', 'server access denial', 'desktop/tablet/mobile overflow', 'API reconciliation'] }
  await writeFile(resolve(output, 'command-center-evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
  console.log(JSON.stringify(evidence))
} finally {
  await browser.close()
}
