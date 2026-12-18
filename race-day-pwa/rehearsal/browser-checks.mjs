import { sign } from 'node:crypto'
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import { chromium, devices, webkit } from 'playwright'

const signingKey = process.env.REHEARSAL_PERMIT_PRIVATE_KEY
assert.ok(signingKey, 'Build with a disposable public key and provide its private key to this fixture.')
const dist = new URL('../dist/', import.meta.url)
const files = new Map()
for (const file of await readdir(dist, { recursive: true })) {
  if (file === 'assets') continue
  const type = { html: 'text/html', js: 'text/javascript', css: 'text/css', png: 'image/png',
    webmanifest: 'application/manifest+json' }[file.split('.').at(-1)]
  if (type) files.set('/' + file.replaceAll('\\', '/'), [await readFile(new URL(file, dist)), type])
}

const assignment = { eventId: 'test-event', checkpointId: 'test-checkpoint', name: 'Aid',
  cutoffs: [{ raceName: 'Trail', sequence: 2, name: 'Aid', basis: 'Gun', cutoffDurationSeconds: 16200,
    starts: [{ gunUtc: '2026-12-17T10:30:00Z' }] }],
  eventName: 'Synthetic event', entryOpen: true, generation: 'test-grant', timeZoneId: 'UTC', offlinePolicyRevision: 'test-policy',
  operationalStartUtc: '2020-01-01T00:00:00Z', operationalEndUtc: '2099-01-01T00:00:00Z' }
const attempts = []
let blockedResponse
let workerVersion = 1
const server = createServer(async (request, response) => {
  const path = new URL(request.url, 'http://localhost').pathname
  function json(value) {
    if (response.destroyed) return
    response.setHeader('Content-Type', 'application/json')
    response.end(JSON.stringify(value))
  }
  if (path.endsWith('/auth/login')) {
    let body = ''
    for await (const chunk of request) body += chunk
    const accountId = JSON.parse(body).email.split('@')[0]
    return json({ accessToken: 'test-session', user: { id: accountId } })
  }
  if (path.endsWith('/auth/logout')) return response.writeHead(204).end()
  if (path.endsWith('/me/timing-clock')) return json({ serverUtc: new Date().toISOString() })
  if (path.endsWith('/me/timing-assignments')) return json([assignment])
  if (path.endsWith('/offline-permit')) {
    const issuedAt = Math.floor(Date.now() / 1000)
    const payload = Buffer.from(JSON.stringify({ id: 'test-permit', operatorId: 'operator', eventId: assignment.eventId,
      checkpointId: assignment.checkpointId, generation: assignment.generation, policyRevision: assignment.offlinePolicyRevision,
      issuedAt, expiresAt: issuedAt + 43200 }))
    return json({ payload: payload.toString('base64url'),
      signature: sign('sha256', payload, { key: signingKey, dsaEncoding: 'ieee-p1363' }).toString('base64url') })
  }
  if (path.endsWith('/registrations')) return json({ registrationId: 'runner', raceId: 'race',
    bibNumber: new URL(request.url, origin).searchParams.get('bib'), occurrences: [{ occurrenceId: 'visit' }] })
  if (path.endsWith('/observations')) {
    let body = ''
    for await (const chunk of request) body += chunk
    attempts.push({ body, key: request.headers['idempotency-key'] })
    if (attempts.length === 1) {
      await new Promise(resolve => { blockedResponse = resolve })
      response.destroy()
      return
    }
    return json({ observationId: JSON.parse(body).observationId, outcome: 'Accepted' })
  }
  const asset = files.get(path === '/' ? '/index.html' : path)
  if (!asset) {
    response.writeHead(404).end()
    return
  }
  response.setHeader('Content-Type', asset[1])
  response.setHeader('Cache-Control', 'no-cache')
  response.end(path === '/service-worker.js' ? asset[0].toString().replace(
    /^const SHELL_VERSION = "(.*?)"/m, (_, version) => 'const SHELL_VERSION = "' + version + '-' + workerVersion + '"'
  ) : asset[0])
})
const origin = await new Promise(resolve => server.listen(0, '127.0.0.1', () =>
  resolve('http://127.0.0.1:' + server.address().port)))
let browser
try {
  browser = await chromium.launch({ executablePath: process.env.REHEARSAL_BROWSER })
  const context = await browser.newContext({ ...devices['Pixel 5'], deviceScaleFactor: 1 })
  const first = await context.newPage()
  await first.goto(origin)
  await signIn(first)
  for (const viewport of [{ width: 360, height: 800 }, { width: 800, height: 360 }]) {
    await first.setViewportSize(viewport)
    await first.getByRole('button', { name: 'Checkpoint setup' }).tap()
    await first.getByRole('dialog').waitFor()
    assert.ok(await first.evaluate(() => document.documentElement.scrollWidth <= innerWidth &&
      document.querySelector('dialog').scrollWidth <= document.querySelector('dialog').clientWidth))
    await first.getByRole('button', { name: 'Done', exact: true }).tap()
    assert.ok(await first.evaluate(() => document.documentElement.scrollWidth <= innerWidth &&
      ['bib', 'capture-button', 'sync-now'].every(id => document.getElementById(id).getBoundingClientRect().height >= 48)))
  }
  await first.getByRole('button', { name: 'Checkpoint setup' }).tap()
  await first.getByRole('button', { name: 'Get offline permit' }).click()
  await first.getByText(/minutes remaining/).waitFor()
  await first.getByRole('button', { name: 'Done', exact: true }).tap()
  await first.waitForFunction(() => navigator.serviceWorker.controller !== null)
  await context.setOffline(true)
  await first.getByLabel('Runner bib').fill('0042')
  await first.getByRole('button', { name: 'Record crossing' }).click()
  await first.getByText(/0042 .* Saved locally/).waitFor()

  // Update while the old page and queued observation are still active.
  await first.evaluate(() => {
    window.workerController = navigator.serviceWorker.controller
    window.stationMarker = true
  })
  workerVersion += 1
  // Keep API access unavailable to the pages while allowing the worker update request.
  await context.route('**/api/**', route => route.abort())
  await context.setOffline(false)
  await first.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready
    await registration.update()
  })
  await first.waitForFunction(async () => (await navigator.serviceWorker.ready).waiting !== null)
  assert.equal(await first.evaluate(() => window.stationMarker &&
    window.workerController === navigator.serviceWorker.controller), true)
  await first.getByText(/0042 .* Saved locally/).waitFor()
  await first.close()

  const sending = await context.newPage()
  await sending.goto(origin)
  await sending.waitForFunction(async () => (await caches.keys()).some(key => key.endsWith('-2')))
  await sending.getByText(/1 pending/).waitFor()
  await sending.getByText(/Cached · Cutoff · Trail · 2. Aid · 2026-12-17 15:00 \(4hrs 30mins\)/).waitFor()
  await context.unroute('**/api/**')
  await sending.getByRole('button', { name: 'Sign in to sync' }).click()
  await signIn(sending)
  await sending.getByText(/0042 .* Synchronizing/).waitFor()
  await waitFor(() => attempts.length === 1)

  const competing = await context.newPage()
  await competing.goto(origin)
  await competing.getByRole('button', { name: 'Sign in to sync' }).click()
  await signIn(competing)
  await competing.getByRole('button', { name: 'Sync now' }).tap()
  await competing.getByText(/0042 .* Retry needed/).waitFor()
  assert.equal(attempts.length, 1)
  await sending.close()
  blockedResponse()
  await competing.waitForFunction(async () => (await navigator.locks.query()).held.length === 0)
  await competing.getByRole('button', { name: 'Sync now' }).tap()
  try {
    await competing.getByText(/0042 .* Recorded$/).waitFor({ timeout: 8000 })
  } catch (error) {
    throw new Error('Interrupted replay failed after ' + attempts.length + ' attempts: ' +
      await competing.locator('body').innerText(), { cause: error })
  }
  assert.ok(attempts.length >= 2)
  for (const attempt of attempts.slice(1)) assert.deepEqual(attempt, attempts[0])
  await context.setOffline(true)
  await competing.getByLabel('Runner bib').fill('0049')
  await competing.getByRole('button', { name: 'Record crossing' }).click()
  await competing.getByText(/0049 .* Saved locally/).waitFor()
  await competing.getByRole('button', { name: 'Checkpoint setup' }).tap()
  const dialog = competing.waitForEvent('dialog')
  void competing.getByRole('button', { name: 'Sign out' }).click()
  const warning = await dialog
  assert.match(warning.message(), /Unsynchronized captures/)
  await warning.accept()
  await competing.getByLabel('Account email').waitFor()
  await competing.reload()
  await competing.getByLabel('Account email').waitFor()
  assert.equal(await competing.getByText(/Bib 0049/).isVisible(), false)
  await context.setOffline(false)
  await signIn(competing, 'other@example.test')
  assert.equal(await competing.getByText(/Bib 0049/).isVisible(), false)
  console.log('Verified waiting service-worker update, durable queue, cross-tab lock, interrupted replay and account isolation.')

  // Simulate a transient capability failure without changing the actual upload lock.
  await competing.evaluate(() => {
    const request = navigator.locks.request.bind(navigator.locks)
    navigator.locks.request = () => {
      navigator.locks.request = request
      return Promise.reject(new DOMException('Transient denial', 'SecurityError'))
    }
  })
  const previousAttempts = attempts.length
  await competing.getByLabel('Runner bib').fill('0042')
  await competing.getByRole('button', { name: 'Record crossing' }).tap()
  await competing.locator('#sync-compatibility').waitFor()
  assert.equal(attempts.length, previousAttempts)
  assert.equal(await competing.locator('#synced-count').innerText(), '0')
  await competing.getByRole('button', { name: 'Sync now' }).tap()
  await competing.getByText(/0042 .* Recorded$/).waitFor({ timeout: 8000 })
  assert.equal(attempts.length, previousAttempts + 1)
  assert.equal(await competing.locator('#synced-count').innerText(), '1')
  assert.equal(await competing.locator('#pending-count').innerText(), '0')
  console.log('Verified touch Sync now recovery after a transient Web Lock denial in Pixel 5 emulation.')
  await checkKeyboard(browser, 'Desktop Chrome')
  await checkKeyboard(browser, 'Pixel 5')
  await checkHistory(browser)
  if (process.env.REHEARSAL_WEBKIT === 'true') {
    const safari = await webkit.launch()
    try { await checkKeyboard(safari, 'iPhone 13') } finally { await safari.close() }
  }
} finally {
  blockedResponse?.()
  await browser?.close()
  server.close()
}

async function checkHistory(engine) {
  const context = await engine.newContext(devices['Pixel 5'])
  try {
    const page = await context.newPage()
    page.setDefaultTimeout(15000)
    await page.goto(origin)
    await signIn(page)
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null)
    await context.setOffline(true)
    const firstAttempt = attempts.length
    let previous = 0
    for (const count of [0, 19, 20, 21, 50, 51, 1000, 5000, 10000]) {
      await page.evaluate(async ({ previous, count, assignment }) => {
        const db = await new Promise(resolve => {
          const request = indexedDB.open('racebib-checkpoint')
          request.onsuccess = () => resolve(request.result)
        })
        const tx = db.transaction('captures', 'readwrite')
        for (let i = previous; i < count; i++) {
          const observationId = crypto.randomUUID()
          const pending = i === 0 || i === 49 || i === 500
          tx.objectStore('captures').add({
            accountId: 'operator', assignment, observationId, key: crypto.randomUUID(), deviceId: 'fixture',
            revision: 1, retryCount: 0, bib: String(i).padStart(5, '0'),
            observedAtUtc: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString(),
            state: pending ? 'Saved locally' : 'Recorded',
            receipt: pending ? null : { observationId, outcome: 'Accepted' },
          })
        }
        await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onabort = reject })
        db.close()
      }, { count, previous, assignment })
      previous = count
      await page.reload()
      await page.waitForFunction(n => document.querySelector('#total-count')?.textContent === String(n) &&
        document.querySelector('#checkpoint-name')?.textContent === 'Aid', count, { polling: 10 })
      const metrics = await page.evaluate(() => {
        const load = performance.now()
        document.querySelector('#view-captures').click()
        const dialog = document.querySelector('#history')
        const open = performance.now()
        const fit = dialog.offsetWidth === innerWidth && Math.abs(dialog.offsetHeight - innerHeight) < 2 &&
          dialog.scrollWidth <= dialog.clientWidth
        const input = document.querySelector('#history-search')
        const begin = performance.now()
        input.value = '00001'
        input.dispatchEvent(new Event('input'))
        const matches = document.querySelectorAll('#history-list li[data-id]').length
        const search = performance.now() - begin
        input.value = ''
        input.dispatchEvent(new Event('input'))
        return { load: Math.round(load), open: Math.round(open - load), search: Math.round(search), fit, matches }
      })
      assert.ok(metrics.fit, 'Full-screen history must fit mobile viewport')
      assert.equal(metrics.matches, count ? 1 : 0)
      assert.equal(await page.locator('#captures li[data-id]').count(), Math.min(count, 20))
      assert.equal(await page.locator('#history-list li[data-id]').count(), Math.min(count, 50))
      const pending = [0, 49, 500].filter(i => i < count).length
      assert.equal(await page.locator('#pending-count').textContent(), String(pending))
      assert.equal(await page.locator('#synced-count').textContent(), String(count - pending))
      if (count) assert.ok((await page.locator('#captures strong').first().textContent()).includes(String(count - 1).padStart(5, '0')))
      assert.equal(await page.locator('#history-next').isDisabled(), count <= 50)
      if (count > 50) {
        await page.locator('#history-next').click()
        assert.equal(await page.locator('#history-list li[data-id]').count(), Math.min(count - 50, 50))
      }
      console.log('Device captures', count, 'reload/open/search ms', metrics.load, metrics.open, metrics.search)
      if (count !== 10000) await page.locator('#close-history').click()
    }
    await page.selectOption('#history-sort', 'oldest')
    assert.match(await page.locator('#history-list strong').first().textContent(), /Bib 00000/)
    await page.selectOption('#history-status', 'synced')
    await page.fill('#history-search', '09999')
    await page.locator('#close-history').click()
    await page.locator('#view-captures').click()
    assert.equal(await page.locator('#history-list li[data-id]').count(), 1)
    await context.setOffline(false)
    await page.waitForFunction(() => document.querySelector('#synced-count').textContent === '10000')
    assert.deepEqual(attempts.slice(firstAttempt).map(x => JSON.parse(x.body).bibNumber).sort(), ['00000', '00049', '00500'])
    assert.equal(await page.locator('#history-list li[data-id]').count(), 1)
    await page.locator('#close-history').click()
    let release
    const gate = new Promise(resolve => { release = resolve })
    await page.route('**/observations', async route => { await gate; await route.continue() }, { times: 1 })
    await page.fill('#bib', 'A-0042')
    await page.press('#bib', 'Enter')
    await page.locator('#view-captures').click()
    await page.fill('#history-search', 'a-0042')
    await page.selectOption('#history-status', 'pending')
    await page.locator('#history-list').getByText(/A-0042 .* Synchronizing/).waitFor()
    assert.equal(await page.locator('#pending-count').textContent(), '1')
    await page.locator('#close-history').click()
    await page.locator('#view-captures').click()
    release()
    await page.waitForFunction(() => document.querySelector('#synced-count').textContent === '10001')
    assert.equal(await page.locator('#history-list li[data-id]').count(), 0)
    await page.locator('#close-history').click()
    await page.waitForFunction(() => document.activeElement === document.querySelector('#bib'))
    assert.match(await page.locator('#captures strong').first().textContent(), /A-0042/)
    assert.equal(await page.locator('#captures li').count(), 20)
  } finally { await context.close() }
}

async function checkKeyboard(engine, profile) {
  const context = await engine.newContext(devices[profile])
  try {
    const page = await context.newPage()
    page.setDefaultTimeout(10000)
    await page.goto(origin)
    await signIn(page)
    assert.equal(await page.locator('#capture .keypad').count(), 0)
    await page.getByText(/Trail · 2. Aid · 2026-12-17 15:00/).waitFor()
    const input = page.getByLabel('Runner bib')
    const button = name => page.getByRole('button', { name, exact: true })
    const click = locator => devices[profile].hasTouch ? locator.tap() : locator.click()
    for (const [name, value] of Object.entries({ type: 'text', inputmode: 'numeric', enterkeyhint: 'done',
      autocomplete: 'off', autocorrect: 'off', spellcheck: 'false' })) {
      assert.equal(await input.getAttribute(name), value)
    }
    const start = attempts.length
    await click(input)
    await page.keyboard.type('0042')
    await page.keyboard.press('Enter')
    await page.getByText(/0042 .* Recorded$/).waitFor()
    assert.equal(await input.inputValue(), '')
    assert.ok(await input.evaluate(el => document.activeElement === el))
    assert.equal(JSON.parse(attempts[start].body).bibNumber, '0042')
    await click(button('Checkpoint setup'))
    await click(button('Get offline permit'))
    await page.getByText(/minutes remaining/).waitFor()
    await click(button('Done'))
    await context.setOffline(true)
    await page.getByText('Offline', { exact: true }).waitFor()
    await input.fill('00')
    await click(button('Use text keyboard'))
    assert.equal(await input.getAttribute('inputmode'), 'text')
    assert.equal(await input.inputValue(), '00')
    await page.keyboard.type('A-7')
    await click(button('Record crossing'))
    await page.getByText(/00A-7 .* Saved locally/).waitFor()
    assert.equal(await input.inputValue(), '')
    assert.ok(await input.evaluate(el => document.activeElement === el))
    await click(button('Use numeric keyboard'))
    assert.equal(await input.getAttribute('inputmode'), 'numeric')
    await page.keyboard.type('0009')
    await page.keyboard.press('Enter')
    await page.getByText(/0009 .* Saved locally/).waitFor()
    assert.equal(await page.locator('#total-count').innerText(), '3')
    assert.equal(attempts.length, start + 1)
    await context.setOffline(false)
    await page.getByText(/0009 .* Recorded$/).waitFor()
    assert.deepEqual(attempts.slice(start).map(x => JSON.parse(x.body).bibNumber).sort(), ['0009', '0042', '00A-7'])
    console.log('Verified online/offline keyboard capture and refocus:', profile)
  } finally { await context.close() }
}

async function signIn(page, email = 'operator@example.test') {
  await page.getByLabel('Account email').fill(email)
  await page.getByLabel('Password').fill('synthetic-password')
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await page.getByText(/^Online \|/).waitFor()
}

async function waitFor(condition) {
  const deadline = Date.now() + 5000
  while (!condition()) {
    assert.ok(Date.now() < deadline, 'Timed out waiting for the submission')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}
