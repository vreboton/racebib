import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { chromium } from '../../../race-day-pwa/node_modules/playwright/index.mjs'

const apiOrigin = process.env.REHEARSAL_API_ORIGIN || 'http://127.0.0.1:16232'
const webOrigin = process.env.REHEARSAL_ADMIN_ORIGIN || 'http://127.0.0.1:16234'
const checkpointOrigin = process.env.REHEARSAL_CHECKPOINT_ORIGIN || 'http://127.0.0.1:16235'
const adminEmail = process.env.REHEARSAL_EMAIL || 'director@rehearsal.example.test'
const password = process.env.REHEARSAL_PASSWORD
assert.ok(password, 'Set disposable rehearsal credentials')
for (const origin of [apiOrigin, webOrigin, checkpointOrigin]) {
  assert.ok(['127.0.0.1', 'localhost'].includes(new URL(origin).hostname), 'Rehearsal requires loopback origins')
}
const output = resolve(process.env.REHEARSAL_OUTPUT || 'm93-evidence')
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
const operations = /\/timing\/operations(?:\?|$)/
const started = new Map()
const requests = []
page.on('request', req => { if (operations.test(req.url())) started.set(req, performance.now()) })
page.on('response', response => {
  const at = started.get(response.request())
  if (at != null) { requests.push({ at, ms: performance.now() - at, status: response.status() }); started.delete(response.request()) }
})
const target = id => webOrigin + '/events/' + id + '?tab=race-control'
const monitor = page => page.getByRole('region', { name: 'Aid station monitoring' })
const refresh = page => monitor(page).getByRole('button', { name: 'Refresh', exact: true }).click()
const rows = page => monitor(page).locator('tbody tr')
async function signIn(page, email, url, label) {
  await page.goto(url)
  await page.getByLabel(label).fill(email)
  await page.getByLabel('Password').fill(password)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
}
async function enter(page, eventId) {
  await page.goto(target(eventId))
  await page.getByRole('tab', { name: 'Aid Stations', exact: true }).click()
}
async function select(page, label, value) {
  await monitor(page).getByLabel(label).press('ArrowDown')
  await page.getByRole('option', { name: value, exact: typeof value === 'string' }).click()
}
const stationIndices = [0, 1, 2, 1, 3]
function input(row, runnerIndex, visitIndex) {
  const runner = row.runners[runnerIndex]
  const station = checkpoints[stationIndices[visitIndex]]
  return { path: stationPath(station) + '/observations', body: {
    observationId: randomUUID(), registrationId: runner.id, raceId: row.race.id, bibNumber: runner.bibNumber,
    occurrenceId: row.points[visitIndex].id, observedAtUtc: iso(Date.now() - (5 - visitIndex) * 60_000),
    deviceId: randomUUID(), assignmentGeneration: station.generation, source: 'Manual',
  }, key: randomUUID() }
}
const send = x => api(x.path, 'POST', x.body, marshal.accessToken, x.key)
async function checkCounts(page, races) {
  const expected = races.flatMap(race => race.checkpoints)
  await page.waitForFunction(count => document.querySelectorAll('.station-table tbody tr').length === count, expected.length)
  for (const [index, occurrence] of expected.entries()) {
    const cells = rows(page).nth(index).locator('td')
    const metrics = [occurrence.timing.eligibleRunners, occurrence.timing.acceptedRunners, occurrence.timing.stillExpected,
      occurrence.timing.withdrawnBefore, occurrence.timing.missingSplits, occurrence.unresolvedObservations]
    for (const [column, value] of metrics.entries()) {
      await cells.nth(column).locator('span').last().getByText(String(value), { exact: true }).waitFor()
    }
  }
}
try {
  await signIn(page, director.email, webOrigin + '/login', 'Email address')
  await page.waitForURL(url => url.pathname !== '/login')
  await enter(page, event.id)
  await checkCounts(page, (await api(timing + '/operations')).races)
  const first = requests.at(-1)
  const repeated = input(races[0], 0, 1)
  assert.equal((await send(input(races[0], 0, 0))).outcome, 'Accepted')
  const accepted = await send(repeated)
  assert.equal(accepted.outcome, 'Accepted')
  assert.deepEqual(await send(repeated), accepted)
  await page.waitForResponse(response => operations.test(response.url()) && response.status() === 200)
  await checkCounts(page, (await api(timing + '/operations')).races)
  const cadenceMs = requests.at(-1).at - first.at
  assert.ok(cadenceMs > 14_000 && cadenceMs < 20_000)

  const checkpointContext = await browser.newContext()
  const checkpointPage = await checkpointContext.newPage()
  await signIn(checkpointPage, marshal.email, checkpointOrigin, 'Account email')
  await checkpointPage.getByText(/^Online \|/).waitFor()
  await checkpointPage.getByLabel('Assigned Event').selectOption(event.id)
  await checkpointPage.getByLabel('Assigned Checkpoint').selectOption(checkpoints[2].id)
  await checkpointPage.getByRole('button', { name: 'Get offline permit' }).click()
  await checkpointPage.getByText(/minutes remaining/).waitFor()
  await checkpointContext.setOffline(true)
  const bib = checkpointPage.getByLabel('Runner bib')
  await bib.fill(races[1].runners[0].bibNumber)
  await bib.press('Enter')
  await checkpointPage.waitForFunction(() => document.getElementById('bib').value === '')
  await checkpointContext.setOffline(false)
  await checkpointPage.getByText(/0 pending/).waitFor()
  await checkpointContext.close()
  await refresh(page)
  await checkCounts(page, (await api(timing + '/operations')).races)

  for (let i = 1; i <= 5; i++) {
    for (const row of races) {
      assert.equal((await send(input(row, i, 0))).outcome, 'Accepted')
      if (i < 5) assert.equal((await send(input(row, i, 1))).outcome, 'Accepted')
      if (i < 4) assert.equal((await send(input(row, i, 2))).outcome, 'Accepted')
      if (i < 3) assert.equal((await send(input(row, i, 3))).outcome, 'Accepted')
    }
  }
  for (const [index, classification] of [[4, 'Dnf'], [5, 'Dq']]) {
    await post(timing + '/control/races/' + races[0].race.id + '/runners/' + races[0].runners[index].id + '/classification',
      { classification, expectedRevision: 0, reason: 'Synthetic race decision' })
  }
  await refresh(page)
  await checkCounts(page, (await api(timing + '/operations')).races)
  await post(timing + '/observations/' + repeated.body.observationId + '/resolve', { expectedRevision: 1, reason: 'Synthetic adjudication' })
  await refresh(page)
  const summary = await api(timing + '/operations')
  assert.equal(summary.races.flatMap(row => row.checkpoints).length, 10)
  assert.ok(summary.exceptions.missingExpectedSplits > 0)
  await checkCounts(page, summary.races)
  await select(page, 'Physical checkpoint', 'Ridge Aid')
  const scoped = summary.races.map(race => ({ ...race, checkpoints: race.checkpoints.filter(row => row.timing.checkpointId === checkpoints[1].id) }))
  await checkCounts(page, scoped)
  await monitor(page).getByRole('heading', { name: 'Ridge Aid', exact: true }).waitFor()
  await monitor(page).getByText('Zero incoming does not clear', { exact: false }).waitFor()
  await monitor(page).getByRole('button', { name: 'Refresh', exact: true }).waitFor()
  await page.mouse.move(0, 0)
  await page.screenshot({ path: resolve(output, 'aid-stations-desktop.png'), fullPage: true, animations: 'disabled' })
  for (const [name, width, height] of [['tablet', 768, 1024], ['mobile', 390, 844]]) {
    await page.setViewportSize({ width, height })
    await page.waitForFunction(() => document.querySelector('.v-navigation-drawer--temporary')?.getBoundingClientRect().right <= 0)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${name} has horizontal overflow`)
    await page.screenshot({ path: resolve(output, `aid-stations-${name}.png`), fullPage: true, animations: 'disabled' })
  }
  await select(page, 'Race occurrence', /30K · Visit 4/)
  await checkCounts(page, [{ checkpoints: [scoped[0].checkpoints[1]] }])
  await select(page, 'Race / distance', '60K')
  await checkCounts(page, (await api(timing + '/operations?raceId=' + races[1].race.id)).races)
  await desktop.setOffline(true)
  await refresh(page)
  await monitor(page).getByText('Stale data', { exact: true }).waitFor()
  assert.equal(await rows(page).count(), 5)
  await desktop.setOffline(false)
  await refresh(page)
  await monitor(page).getByText('Last updated', { exact: true }).waitFor()
  await api(base + '/status', 'PATCH', { status: 'Completed' })
  await refresh(page)
  await monitor(page).getByText('Completed', { exact: true }).waitFor()
  const completed = await api(timing + '/operations?raceId=' + races[1].race.id)
  assert.ok(completed.races[0].checkpoints.every(row => row.timing.stillExpected === 0))
  await checkCounts(page, completed.races)
  await page.setViewportSize({ width: 1440, height: 1000 })
  await enter(page, empty.id)
  await monitor(page).getByText('No frozen checkpoint occurrences match this selection.').waitFor()
  await enter(page, event.id)
  await page.waitForFunction(() => document.querySelectorAll('.station-table tbody tr').length === 10)
  await put('/platform/organizers/' + organizer.id + '/status', { status: 'Suspended' })
  await refresh(page)
  await monitor(page).getByText('You do not have permission to monitor checkpoints.').waitFor()
  assert.equal(await rows(page).count(), 0)
  const times = requests.filter(row => row.status === 200).map(row => row.ms).sort((a, b) => a - b)
  const evidence = { runners: 100, races: 2, occurrencesPerRace: 5, cadenceMs, samples: times.length,
    medianMs: times[Math.floor(times.length / 2)], maxMs: times.at(-1) }
  console.log(JSON.stringify(evidence))
  await writeFile(resolve(output, 'aid-stations-evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
} finally {
  await browser.close()
}
