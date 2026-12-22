import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { chromium } from '../../../race-day-pwa/node_modules/playwright/index.mjs'

const apiOrigin = process.env.REHEARSAL_API_ORIGIN || 'http://127.0.0.1:16242'
const webOrigin = process.env.REHEARSAL_ADMIN_ORIGIN || 'http://127.0.0.1:16244'
const checkpointOrigin = process.env.REHEARSAL_CHECKPOINT_ORIGIN || 'http://127.0.0.1:16245'
const adminEmail = process.env.REHEARSAL_EMAIL || 'director@rehearsal.example.test'
const password = process.env.REHEARSAL_PASSWORD
assert.ok(password, 'Set disposable rehearsal credentials')
for (const origin of [apiOrigin, webOrigin, checkpointOrigin]) {
  assert.ok(['127.0.0.1', 'localhost'].includes(new URL(origin).hostname), 'Rehearsal requires loopback origins')
}
const output = resolve(process.env.REHEARSAL_OUTPUT || 'm94-evidence')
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
for (const [index, name] of ['Start', 'Ridge Aid', 'River Aid', 'Finish'].entries()) {
  checkpoints.push(await post(timing + '/checkpoints', { name, code: 'C' + index }))
}
const races = []
for (const km of [30, 60]) {
  const course = await post(base + '/courses', { name: `${km}K course`, distanceKm: km })
  await put(base + '/courses/' + course.id + '/checkpoints', { distanceKm: km,
    checkpoints: [0, 1, 2, 1, 3].map((station, index) => ({ name: checkpoints[station].name, code: 'P' + index, sequence: index + 1,
      distanceFromStartKm: km * index / 4, isStart: index === 0, isFinish: index === 4, isMandatory: true,
      hasCutoff: index === 3, cutoffDurationSeconds: index === 3 ? 14400 : null })) })
  const race = await post(base + '/races', { name: `${km}K`, courseId: course.id,
    startAt: iso(Date.now() - 1_800_000), ensureRegistrationCategory: true })
  const configuration = await api(base + '/configuration')
  const points = configuration.courses.find(row => row.id === course.id).checkpoints
  for (const [index, point] of points.entries()) {
    await put(timing + '/courses/' + course.id + '/occurrences/' + point.id + '/checkpoint', { checkpointId: checkpoints[[0, 1, 2, 1, 3][index]].id })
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
const requests = []
const pending = new Map()
const tracking = /\/timing\/operations\/runners(?:\/|\?|$)/
page.on('request', request => { if (tracking.test(request.url())) pending.set(request, performance.now()) })
page.on('response', response => {
  const at = pending.get(response.request())
  if (at == null) return
  requests.push({ at, ms: performance.now() - at, status: response.status(),
    detail: /\/runners\/[a-f0-9-]+$/.test(new URL(response.url()).pathname) })
  pending.delete(response.request())
})
const view = page => page.getByRole('region', { name: 'Runner tracking' })
const refresh = page => view(page).getByRole('button', { name: 'Refresh', exact: true }).click()
const visits = page => view(page).locator('.visits li')
const target = id => webOrigin + '/events/' + id + '?tab=race-control'
async function signIn(page, email, url, label) {
  await page.goto(url)
  await page.getByLabel(label).fill(email)
  await page.getByLabel('Password').fill(password)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
}
async function enter(page, id) {
  await page.goto(target(id))
  await page.getByRole('tab', { name: 'Runner Tracking', exact: true }).click()
}
async function option(page, label, value) {
  const field = view(page).getByLabel(label)
  await field.press('ArrowDown')
  const listId = await field.getAttribute('aria-controls')
  await page.locator('#' + listId).getByRole('option', { name: value, exact: true }).click()
}
const stationIndices = [0, 1, 2, 1, 3]
function crossing(row, index, visitIndex) {
  const runner = row.runners[index]
  const checkpoint = checkpoints[stationIndices[visitIndex]]
  return { path: stationPath(checkpoint) + '/observations', key: randomUUID(), body: {
    observationId: randomUUID(), registrationId: runner.id, raceId: row.race.id, bibNumber: runner.bibNumber,
    occurrenceId: row.points[visitIndex].id, observedAtUtc: iso(Date.now() - (5 - visitIndex) * 60_000),
    deviceId: randomUUID(), assignmentGeneration: checkpoint.generation, source: 'Manual',
  } }
}
const submit = input => api(input.path, 'POST', input.body, marshal.accessToken, input.key)
const accept = async input => { const receipt = await submit(input); assert.equal(receipt.outcome, 'Accepted'); return receipt }
const detail = id => api(timing + '/operations/runners/' + id)
async function compareHistory(page, data) {
  await view(page).getByRole('heading', { name: new RegExp('Bib ' + data.runner.bibNumber + ' ·') }).waitFor()
  for (const [index, row] of data.visits.entries()) {
    const item = visits(page).nth(index)
    await item.getByText(row.timing.sequence + ' · ' + row.timing.name, { exact: true }).waitFor()
    const label = row.timing.crossingAtUtc ? /^Accepted ·/ :
      data.runner.missingOccurrenceIds.includes(row.timing.occurrenceId) ? /^Missing earlier split$/ :
        data.runner.nextExpected && row.timing.sequence >= data.runner.nextExpected.sequence ?
          /^Ahead of recorded progress$/ : /^No accepted crossing$/
    await item.getByText(label).waitFor()
  }
  assert.equal(await visits(page).count(), data.visits.length)
}
const first = races[0].runners[0]
try {
  await signIn(page, director.email, webOrigin + '/login', 'Email address')
  await page.waitForURL(url => url.pathname !== '/login')
  await enter(page, event.id)
  await view(page).getByText('1–15 of 100').waitFor()
  const initial = requests.at(-1).at
  await accept(crossing(races[0], 0, 0))
  await page.waitForResponse(response => tracking.test(response.url()) && response.status() === 200)
  const cadenceMs = requests.at(-1).at - initial
  assert.ok(cadenceMs > 14_000 && cadenceMs < 20_000)
  await view(page).getByRole('button', { name: 'Next', exact: true }).click()
  await view(page).getByText('16–30 of 100').waitFor()
  await view(page).getByLabel('Runner name').fill('Runner 1001')
  await view(page).getByText('1–1 of 1').waitFor()
  await view(page).getByLabel('Runner name').clear()
  const bibResponse = page.waitForResponse(response => new URL(response.url()).searchParams.get('bib') === first.bibNumber)
  await view(page).getByLabel('Exact bib').fill(first.bibNumber)
  await bibResponse
  await view(page).getByText('1–1 of 1').waitFor()
  await view(page).locator('.runner-button').click()
  await compareHistory(page, await detail(first.id))

  const stationContext = await browser.newContext()
  const station = await stationContext.newPage()
  await signIn(station, marshal.email, checkpointOrigin, 'Account email')
  await station.getByText(/^Online \|/).waitFor()
  await station.getByLabel('Assigned Event').selectOption(event.id)
  await station.getByLabel('Assigned Checkpoint').selectOption(checkpoints[2].id)
  await station.getByRole('button', { name: 'Get offline permit' }).click()
  await station.getByText(/minutes remaining/).waitFor()
  await stationContext.setOffline(true)
  await station.getByLabel('Runner bib').fill(first.bibNumber)
  await station.getByLabel('Runner bib').press('Enter')
  await station.waitForFunction(() => document.getElementById('bib').value === '')
  await stationContext.setOffline(false)
  await station.getByText(/0 pending/).waitFor()
  await stationContext.close()
  await refresh(page)
  const afterOffline = await detail(first.id)
  assert.ok(afterOffline.visits[2].timing.crossingAtUtc)
  assert.ok(afterOffline.runner.missingOccurrenceIds.includes(races[0].points[1].id))
  await compareHistory(page, afterOffline)

  const repeated = crossing(races[0], 0, 3)
  // The prior visit was just synchronized. Use the current crossing timestamp.
  repeated.body.observedAtUtc = iso(Date.now())
  const receipt = await accept(repeated)
  assert.deepEqual(await submit(repeated), receipt)
  await refresh(page)
  await compareHistory(page, await detail(first.id))
  await post(timing + '/observations/' + repeated.body.observationId + '/resolve',
    { expectedRevision: 1, reason: 'Synthetic adjudication' })
  await refresh(page)
  await compareHistory(page, await detail(first.id))

  const classify = (row, index, classification) => post(timing + '/control/races/' + row.race.id +
    '/runners/' + row.runners[index].id + '/classification', { classification, expectedRevision: 0, reason: 'Synthetic decision' })
  await classify(races[0], 0, 'Dnf')
  await classify(races[0], 1, 'Dq')
  await classify(races[1], 0, 'Dns')
  await refresh(page)
  await view(page).locator('.history').getByText('DNF', { exact: true }).waitFor()
  await compareHistory(page, await detail(first.id))
  await page.mouse.move(0, 0)
  await page.screenshot({ path: resolve(output, 'runner-tracking-desktop.png'), fullPage: true, animations: 'disabled' })
  for (const [name, width, height] of [['tablet', 768, 1024], ['mobile', 390, 844]]) {
    await page.setViewportSize({ width, height })
    await page.waitForFunction(() => document.querySelector('.v-navigation-drawer--temporary')?.getBoundingClientRect().right <= 0)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${name} page overflow`)
    await page.screenshot({ path: resolve(output, `runner-tracking-${name}.png`), fullPage: true, animations: 'disabled' })
  }

  await view(page).getByLabel('Exact bib').clear()
  await option(page, 'Official classification', 'DQ')
  await view(page).getByText('1–1 of 1').waitFor()
  await view(page).locator('.runner-button').getByText(/Official DQ/).waitFor()
  await option(page, 'Official classification', 'All classifications')
  await option(page, 'Race / distance', '60K')
  await view(page).getByText('1–15 of 50').waitFor()
  await desktop.setOffline(true)
  await refresh(page)
  await view(page).getByText('Stale data', { exact: true }).waitFor()
  await view(page).getByText('1–15 of 50').waitFor()
  await desktop.setOffline(false)
  await refresh(page)
  await view(page).getByText('Last updated', { exact: true }).waitFor()
  await api(base + '/status', 'PATCH', { status: 'Completed' })
  await refresh(page)
  await view(page).getByText('Completed', { exact: false }).first().waitFor()
  await page.setViewportSize({ width: 1440, height: 1000 })
  await enter(page, empty.id)
  await view(page).getByText('No frozen registrations match these filters.').waitFor()
  await enter(page, event.id)
  await view(page).getByText('1–15 of 100').waitFor()
  await put('/platform/organizers/' + organizer.id + '/status', { status: 'Suspended' })
  await refresh(page)
  await view(page).getByText('You do not have permission to track runners.').waitFor()
  assert.equal(await view(page).locator('.runner-button').count(), 0)
  const sample = detail => {
    const values = requests.filter(row => row.status === 200 && row.detail === detail).map(row => row.ms).sort((a, b) => a - b)
    return { count: values.length, medianMs: values[Math.floor(values.length / 2)], maxMs: values.at(-1) }
  }
  const evidence = { runners: 100, races: 2, occurrencesPerRace: 5, cadenceMs, list: sample(false), detail: sample(true) }
  console.log(JSON.stringify(evidence))
  await writeFile(resolve(output, 'runner-tracking-evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
} finally {
  await browser.close()
}
