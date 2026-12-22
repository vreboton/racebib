import test from 'node:test'
import assert from 'node:assert/strict'
import { createSign, generateKeyPairSync, randomUUID, webcrypto } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { IDBFactory } from 'fake-indexeddb'
import { loadAccountCaptures } from '../src/capture-store.js'
import { JSDOM } from 'jsdom'
import { build } from 'vite'

async function waitFor(condition) {
  const timeout = Date.now() + 2000
  while (!condition()) {
    assert.ok(Date.now() < timeout, 'Timed out waiting for the checkpoint UI')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}
const json = data => new Response(JSON.stringify(data))
const permitKeys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
const publicKey = permitKeys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url')
const assignment = { eventId: 'e', checkpointId: 'cp', generation: 'grant', eventName: 'Trail race', timeZoneId: 'Asia/Manila', name: 'Aid', entryOpen: true,
  offlinePolicyRevision: 'policy', operationalStartUtc: '2020-01-01T00:00:00Z', operationalEndUtc: '2099-01-01T00:00:00Z' }

async function operatorFixture(pin = publicKey) {
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8')
  const output = await build({ define: { 'import.meta.env.VITE_OFFLINE_PERMIT_PUBLIC_KEY': JSON.stringify(pin) }, logLevel: 'silent', build: { write: false } })
  const bundle = output.output.find(item => item.type === 'chunk' && item.isEntry)
  const dom = new JSDOM(html, { url: 'http://localhost:5174/', runScripts: 'outside-only', pretendToBeVisual: true })
  const window = dom.window
  const get = id => window.document.getElementById(id)
  Object.defineProperty(window.crypto, 'randomUUID', { value: randomUUID })
  Object.defineProperty(window.crypto, 'subtle', { value: webcrypto.subtle })
  window.TextDecoder = TextDecoder
  let transport
  Object.defineProperty(window, 'fetch', {
    set: handler => { transport = handler },
    get: () => (url, options) => {
      const match = /events\/([^/]+)\/timing\/checkpoints\/([^/]+)\/offline-permit$/.exec(url)
      if (!match) return transport(url, options)
      if (window.offlinePermitResponse) return Promise.resolve(window.offlinePermitResponse)
      if (window.denyOfflinePermit?.()) return Promise.resolve(new Response(
        JSON.stringify({ title: 'Window is closed', code: 'offline_window_closed' }), { status: 409 }))
      const issuedAt = Math.floor(window.Date.now() / 1000)
      const bytes = Buffer.from(JSON.stringify({ id: randomUUID(), operatorId: 'u', eventId: match[1], checkpointId: match[2],
        generation: assignment.generation, policyRevision: assignment.offlinePolicyRevision, issuedAt, expiresAt: issuedAt + 43200 }))
      const signature = createSign('SHA256').update(bytes).sign({ key: permitKeys.privateKey, dsaEncoding: 'ieee-p1363' })
      return Promise.resolve(json({ payload: bytes.toString('base64url'), signature: signature.toString('base64url') }))
    },
  })
  window.indexedDB = new IDBFactory()
  const held = new Set()
  window.navigator.locks = { async request(name, _options, callback) {
    if (held.has(name)) return callback(null)
    held.add(name)
    try { return await callback({ name }) } finally { held.delete(name) }
  } }
  window.confirm = () => true
  window.AbortSignal = AbortSignal
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
  window.sessionStorage.setItem('racebib.checkpoint.session', JSON.stringify({ accessToken: 'test', user: { id: 'u' } }))
  async function enableOffline() {
    get('offline-permit').click()
    await waitFor(() => get('permit-status').textContent.includes('minutes remaining'))
  }
  return { window, get, enableOffline, start: () => window.eval(bundle.code) }
}
test('captures on Enter before either lookup returns and retries an uncertain receipt unchanged', async () => {
  const { window, get, enableOffline, start } = await operatorFixture()
  const pendingLookup = new Map()
  const submissions = []
  let expired = false
  let wall = Date.parse('2026-11-24T05:00:00Z')
  window.Date.now = () => wall
  window.fetch = async (url, options) => {
    if (url.endsWith('/timing-clock')) return json({ serverUtc: new Date(wall).toISOString() })
    if (url.endsWith('/timing-assignments')) return json([assignment])
    if (url.includes('/registrations?bib=')) {
      if (expired) return new Response('{}', { status: 401 })
      return new Promise(resolve => pendingLookup.set(new URL(url, window.location).searchParams.get('bib'), resolve))
    }
    if (url.endsWith('/observations')) {
      const body = JSON.parse(options.body)
      submissions.push({ body, key: options.headers['Idempotency-Key'] })
      if (body.bibNumber === '0042' && submissions.filter(x => x.body.bibNumber === '0042').length === 1)
        throw new Error('Connection dropped after send')
      if (body.bibNumber === '0043') return json({
        observationId: body.observationId, outcome: 'SuspiciousClock',
        diagnostic: { code: 'observed_after_timing_window', observedAtUtc: body.observedAtUtc,
          boundaryAtUtc: '2026-11-24T04:59:59.000Z' },
      })
      return json({ observationId: body.observationId, outcome: 'Accepted' })
    }
    throw new Error('Unexpected request ' + url)
  }
  try {
    start()
    await waitFor(() => !get('capture-button').disabled)
    await enableOffline()
    function capture(bib) {
      get('bib').value = bib
      get('capture').dispatchEvent(new window.Event('submit', { cancelable: true }))
    }
    assert.equal(get('capture').querySelector('.keypad'), null)
    capture('0042')
    wall += 250
    capture('0043')
    await waitFor(() => pendingLookup.size === 2)
    assert.equal(get('setup').open, false)
    get('settings').click()
    assert.equal(get('setup').open, true)
    assert.equal(get('total-count').textContent, '2')
    assert.equal(get('synced-count').textContent, '0')
    assert.equal(get('pending-count').textContent, '2')
    assert.match(get('latest').textContent, /0043/)
    assert.deepEqual([...pendingLookup.keys()], ['0042', '0043'])
    assert.equal(submissions.length, 0)
    const runner = bib => json({ registrationId: 'r' + bib, raceId: 'race', bibNumber: bib,
      occurrences: [{ occurrenceId: 'visit', sequence: 1, name: 'Aid', distanceKm: 12 }] })
    pendingLookup.get('0043')(runner('0043'))
    await waitFor(() => get('captures').textContent.includes('0043 \u00b7 Recorded'))
    pendingLookup.get('0042')(runner('0042'))
    await waitFor(() => get('captures').textContent.includes('0042 \u00b7 Retry needed'))
    assert.equal(submissions[0].body.observedAtUtc, '2026-11-24T05:00:00.250Z')
    assert.equal(get('synced-count').textContent, '1')
    assert.equal(get('pending-count').textContent, '1')
    get('done').click()
    assert.equal(get('setup').open, false)
    assert.equal(submissions[1].body.observedAtUtc, '2026-11-24T05:00:00.000Z')
    assert.match(get('captures').textContent, /0042 · Retry needed/)
    assert.match(get('captures').textContent, /0043 · Recorded · needs review/)
    assert.match(get('captures').textContent, /after the frozen window ends.*boundary.*12:59:59/)
    const crossing = get('captures').querySelector('[title="2026-11-24T05:00:00.250Z"]')
    assert.match(crossing.textContent, /(?:1|13):00:00.*Asia\/Manila/)
    const retry = [...get('captures').querySelectorAll('button')].find(button => button.textContent === 'Retry capture')
    retry.click()
    await waitFor(() => get('captures').textContent.includes('0042 \u00b7 Recorded'))
    assert.deepEqual(submissions[2], submissions[1])
    assert.equal(get('synced-count').textContent, '2')
    assert.match(get('captures').textContent, /0042 · Recorded/)
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false })
    window.dispatchEvent(new window.Event('offline'))
    assert.equal(get('capture-button').disabled, false)
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: true })
    get('refresh').click()
    await waitFor(() => !get('capture-button').disabled)
    expired = true
    capture('0044')
    await waitFor(() => !get('signin-required').hidden)
    assert.equal(get('login').hidden, true)
    assert.match(get('notice').textContent, /Session expired/)
    const db = await new Promise((resolve, reject) => {
      const request = window.indexedDB.open('racebib-checkpoint')
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const saved = await loadAccountCaptures(db, 'u', window.sessionStorage)
    assert.equal(saved.find(row => row.bib === '0044').state, 'Retry needed')
    db.close()
    window.dispatchEvent(new window.Event('offline'))
    assert.equal(get('capture-button').disabled, false)
  } finally {
    window.close()
  }
});

test('scopes checkpoint choices to the selected event and clears them after event changes and completion', async () => {
  const { window, get, start } = await operatorFixture()
  const first = { ...assignment, eventStatus: 'Live' }
  const second = { ...first, checkpointId: 'cp2', name: 'Finish' }
  const other = { ...first, eventId: 'other', eventName: 'Other race', checkpointId: 'cp3', name: 'Summit' }
  const archived = { ...first, eventId: 'archived', eventName: 'Previous race', checkpointId: 'old', eventStatus: 'Completed', entryOpen: false }
  let available = [first, second, other, archived]
  let pollAssignments
  const setInterval = window.setInterval.bind(window)
  window.setInterval = (callback, interval) => {
    if (interval === 15_000) pollAssignments = callback
    return setInterval(callback, interval)
  }
  window.fetch = async url => url.endsWith('/timing-clock')
    ? json({ serverUtc: new Date().toISOString() })
    : json(available)

  try {
    start()
    await waitFor(() => window.localStorage.getItem('racebib.checkpoint.snapshot.u'))
    const events = get('assigned-event')
    const stations = get('assigned-checkpoint')
    const ids = select => Array.from(select.options, x => x.value)
    function select(input, value) {
      input.value = value
      input.dispatchEvent(new window.Event('change'))
    }
    assert.deepEqual(ids(events), ['', 'e', 'other'])
    assert.equal(get('setup').open, true)
    assert.equal(get('server').textContent, 'http://localhost:5174/api/v1')
    assert.equal(stations.disabled, true)
    select(events, 'e')
    assert.deepEqual(ids(stations), ['', 'cp', 'cp2'])
    select(stations, 'cp')
    assert.equal(get('capture-button').disabled, false)
    select(events, 'other')
    assert.deepEqual(ids(stations), ['', 'cp3'])
    assert.equal(stations.value, '')
    assert.equal(get('capture-button').disabled, true)
    select(stations, 'cp3')
    get('done').click()
    get('bib').value = '0021'
    get('settings').click()
    get('done').click()
    assert.equal(get('bib').value, '0021')
    available = [first, second, { ...other, eventName: 'Other race updated' }, archived]
    const snapshotKey = 'racebib.checkpoint.snapshot.u'
    pollAssignments()
    await waitFor(() => window.localStorage.getItem(snapshotKey)?.includes('Other race updated'))
    assert.equal(stations.value, 'cp3')
    available = [first, second]
    pollAssignments()
    await waitFor(() => get('assigned-event').options.length === 2)
    assert.deepEqual(ids(events), ['', 'e'])
    assert.equal(events.value, '')
    assert.equal(get('setup').open, true)
    assert.deepEqual(ids(stations), [''])
    assert.equal(get('capture-button').disabled, true)
  } finally {
    window.close()
  }
})


test('saves consecutive offline crossings and automatically resolves them after reconnect', async () => {
  const { window, get, enableOffline, start } = await operatorFixture()
  let grants = [assignment, { ...assignment, eventId: 'revoked' }, { ...assignment, eventId: 'completed' }]
  const submitted = []
  const lookups = []
  window.fetch = async (url, options) => {
    if (url.endsWith('/timing-clock')) return json({ serverUtc: new Date().toISOString() })
    if (url.endsWith('/timing-assignments')) return json(grants)
    if (url.includes('/registrations?bib=')) {
      const bib = new URL(url, window.location).searchParams.get('bib')
      lookups.push(bib)
      if (bib === '9999') return new Response(null, { status: 404 })
      return json({ registrationId: 'runner', raceId: 'race', bibNumber: bib,
        occurrences: [{ occurrenceId: 'first' }, { occurrenceId: 'second' }] })
    }
    const body = JSON.parse(options.body)
    submitted.push(body)
    return json({ observationId: body.observationId, outcome: 'AmbiguousOccurrence' })
  }
  const connectivity = online => {
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: online })
    window.dispatchEvent(new window.Event(online ? 'online' : 'offline'))
  }
  function select(id, value) {
    get(id).value = value
    get(id).dispatchEvent(new window.Event('change'))
  }
  async function capture(bib) {
    await waitFor(() => !get('capture-button').disabled)
    get('bib').value = bib
    get('capture').dispatchEvent(new window.Event('submit', { cancelable: true }))
    await waitFor(() => get('bib').value === '')
  }
  try {
    start()
    await waitFor(() => get('assigned-event').options.length === 4)
    for (const grant of grants) {
      select('assigned-event', grant.eventId)
      select('assigned-checkpoint', 'cp')
      await enableOffline()
    }
    connectivity(false)
    for (const [eventId, bib] of [['e', '0042'], ['e', '9999'], ['revoked', '0043'], ['completed', '0044']]) {
      select('assigned-event', eventId)
      select('assigned-checkpoint', 'cp')
      await capture(bib)
    }
    assert.equal(lookups.length, 0)
    assert.match(get('queue-summary').textContent, /4 pending/)
    grants = [assignment, { ...grants[2], eventStatus: 'Completed', entryOpen: false }]
    connectivity(true)
    await waitFor(() => get('queue-summary').textContent.includes('3 pending | 1 recorded | 4 require attention'))
    assert.deepEqual(lookups.sort(), ['0042', '9999'])
    assert.equal(submitted.length, 1)
    assert.equal(submitted[0].occurrenceId, null)
    assert.equal(submitted[0].assignmentGeneration, assignment.generation)
    assert.equal(get('assigned-event').options.length, 2)
    get('sync-now').click()
    await new Promise(resolve => setTimeout(resolve, 70))
    assert.deepEqual(lookups, ['0042', '9999'])
    assert.equal(submitted.length, 1)
  } finally {
    window.close()
  }
})

test('rechecks a legacy lookup miss only by request and keeps its identity across arming', async () => {
  const { window, get, start } = await operatorFixture()
  const original = {
    bib: '2001', assignment, observationId: randomUUID(), key: randomUUID(), deviceId: randomUUID(),
    observedAtUtc: '2026-12-22T02:18:24.012Z', capturedOffline: true, state: 'Rejected', retryCount: 0,
    message: 'Bib was not found at this checkpoint. Ask Race Control to reconcile the locally saved capture.',
  }
  window.sessionStorage.setItem('racebib.checkpoint.captures.u', JSON.stringify([original,
    { ...original, observationId: randomUUID(), bib: '2002', message: 'Checkpoint access changed.' },
    { ...original, observationId: randomUUID(), bib: '2011', body: { observationId: 'prior' } },
  ]))
  const posts = []
  let lookups = 0
  window.fetch = async (url, options) => {
    if (url.endsWith('/timing-clock')) return json({ serverUtc: new Date().toISOString() })
    if (url.endsWith('/timing-assignments')) return json([assignment])
    if (url.endsWith('/checkpoints/cp/registrations?bib=2001')) {
      if (++lookups === 1) return new Response(JSON.stringify({ code: 'checkpoint_not_armed' }), { status: 404 })
      return json({ registrationId: 'runner', raceId: 'race', bibNumber: '2001',
        occurrences: [{ occurrenceId: 'start' }, { occurrenceId: 'finish' }] })
    }
    posts.push({ body: JSON.parse(options.body), key: options.headers['Idempotency-Key'] })
    return json({ observationId: original.observationId, outcome: 'AmbiguousOccurrence' })
  }
  const buttons = () => [...get('captures').querySelectorAll('button')].filter(b => b.textContent === 'Recheck saved bib')
  try {
    start()
    await waitFor(() => buttons().length === 1 && !buttons()[0].disabled)
    assert.equal(lookups, 0)
    buttons()[0].click()
    await waitFor(() => get('captures').textContent.includes('No armed timing visits'))
    assert.equal(posts.length, 0)
    const recheck = buttons()[0]
    recheck.click()
    recheck.click()
    await waitFor(() => get('queue-summary').textContent.includes('1 recorded'))
    get('sync-now').click()
    await new Promise(resolve => setTimeout(resolve, 70))
    assert.equal(lookups, 2)
    assert.equal(posts.length, 1)
    assert.equal(posts[0].key, original.key)
    assert.equal(posts[0].body.observationId, original.observationId)
    assert.equal(posts[0].body.deviceId, original.deviceId)
    assert.equal(posts[0].body.observedAtUtc, original.observedAtUtc)
    assert.equal(posts[0].body.assignmentGeneration, assignment.generation)
    assert.equal(posts[0].body.occurrenceId, null)
    assert.equal(buttons().length, 0)
  } finally {
    window.close()
  }
})

test('an expired permit pauses offline entry and leaves the original station on a pending crossing', async () => {
  const { window, get, start, enableOffline } = await operatorFixture()
  const other = { ...assignment, checkpointId: 'next', name: 'Next aid' }
  let wall = Date.now()
  window.Date.now = () => wall
  const posted = []
  window.fetch = async (url, options) => {
    if (url.endsWith('/timing-clock')) return json({ serverUtc: new Date(wall).toISOString() })
    if (url.endsWith('/timing-assignments')) return json([assignment, other])
    if (url.includes('/registrations?')) return json({ registrationId: 'r', raceId: 'race',
      bibNumber: '0142', occurrences: [{ occurrenceId: 'visit' }] })
    const body = JSON.parse(options.body)
    posted.push({ url, body })
    return json({ observationId: body.observationId, outcome: 'Accepted' })
  }
  function select(id, value) {
    get(id).value = value
    get(id).dispatchEvent(new window.Event('change'))
  }
  function connect(online) {
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: online })
    window.dispatchEvent(new window.Event(online ? 'online' : 'offline'))
  }
  try {
    start()
    await waitFor(() => get('setup').open)
    select('assigned-event', 'e')
    select('assigned-checkpoint', 'cp')
    await enableOffline()
    assert.equal(get('offline-permit').textContent, 'Renew offline permit')
    get('done').click()
    connect(false)
    get('bib').value = '0142'
    const original = new Date(wall).toISOString()
    get('capture').dispatchEvent(new window.Event('submit', { cancelable: true }))
    await waitFor(() => get('pending-count').textContent === '1')
    wall += 13 * 60 * 60 * 1000
    connect(false)
    assert.equal(get('capture-button').disabled, true)
    assert.match(get('permit-badge').textContent, /expired/)
    get('settings').click()
    select('assigned-checkpoint', 'next')
    assert.equal(get('checkpoint-name').textContent, other.name)
    connect(true)
    await waitFor(() => get('synced-count').textContent === '1')
    assert.equal(posted.length, 1)
    assert.match(posted[0].url, /checkpoints\/cp\/observations$/)
    assert.equal(posted[0].body.observedAtUtc, original)
    assert.equal(get('setup').open, true)
  } finally {
    window.close()
  }
})

test('overlapping submits save one crossing without suppressing a subsequent visit or clearing new input', async () => {
  const { window, get, start, enableOffline } = await operatorFixture()
  window.fetch = async url => url.endsWith('/timing-clock')
    ? json({ serverUtc: new Date().toISOString() }) : json([assignment])
  try {
    start()
    await waitFor(() => !get('capture-button').disabled)
    await enableOffline()
    Object.defineProperty(window.navigator, 'onLine', { value: false })
    window.dispatchEvent(new window.Event('offline'))
    const input = get('bib')
    const submit = () => get('capture').dispatchEvent(new window.Event('submit', { cancelable: true }))
    input.value = 'A 7'
    submit()
    assert.equal(input.value, 'A 7')
    assert.equal(get('total-count').textContent, '0')
    input.value = '00_A-7'
    submit()
    submit()
    input.value = '008'
    await waitFor(() => get('total-count').textContent === '1')
    assert.equal(input.value, '008')
    input.value = '00_A-7'
    submit()
    await waitFor(() => input.value === '')
    assert.equal(get('pending-count').textContent, '2')
    assert.equal(window.document.activeElement, input)
  } finally { window.close() }
})

test('leaves the entered bib in place if its IndexedDB write fails', async () => {
  const { window, get, start } = await operatorFixture()
  let lookups = 0
  window.fetch = async url => {
    if (url.endsWith('/timing-clock')) return json({ serverUtc: new Date().toISOString() })
    if (url.endsWith('/timing-assignments')) return json([assignment])
    lookups += 1
    throw new Error('Unexpected lookup')
  }
  try {
    start()
    await waitFor(() => !get('capture-button').disabled)
    const database = await new Promise(resolve => {
      const request = window.indexedDB.open('racebib-checkpoint')
      request.onsuccess = () => resolve(request.result)
    })
    const prototype = Object.getPrototypeOf(database)
    const createTransaction = prototype.transaction
    prototype.transaction = function (store, mode, options) {
      if (mode === 'readwrite') throw new Error('Synthetic storage failure')
      return createTransaction.call(this, store, mode, options)
    }
    try {
      get('bib').value = '0042'
      get('capture').dispatchEvent(new window.Event('submit', { cancelable: true }))
      await waitFor(() => get('storage-status').textContent.includes('Synthetic storage failure'))
      assert.equal(get('bib').value, '0042')
      assert.equal(get('capture-button').disabled, true)
      assert.equal(lookups, 0)
    } finally {
      prototype.transaction = createTransaction
      database.close()
    }
  } finally {
    window.close()
  }
})

test('an explicit access denial clears offline authorization while retaining captures', async () => {
  const { window, get, enableOffline, start } = await operatorFixture()
  let denied = false
  window.fetch = async url => {
    if (url.endsWith('/timing-clock')) return denied ? new Response(null, { status: 403 }) :
      json({ serverUtc: new Date().toISOString() })
    if (url.endsWith('/timing-assignments')) return json([assignment])
    throw new Error('Unexpected capture upload')
  }
  const connectivity = online => {
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: online })
    window.dispatchEvent(new window.Event(online ? 'online' : 'offline'))
  }
  try {
    start()
    await waitFor(() => !get('capture-button').disabled)
    await enableOffline()
    connectivity(false)
    get('bib').value = '0042'
    get('capture').dispatchEvent(new window.Event('submit', { cancelable: true }))
    await waitFor(() => get('bib').value === '')
    denied = true
    connectivity(true)
    await waitFor(() => get('notice').textContent.includes('denied checkpoint access'))
    assert.equal(window.localStorage.getItem('racebib.checkpoint.snapshot.u'), null)
    connectivity(false)
    assert.equal(get('capture-button').disabled, true)
    assert.equal(get('assigned-event').value, '')
    assert.match(get('captures').textContent, /Bib 0042/)
  } finally {
    window.close()
  }
})

test('a capture read completing after logout never restores the previous account rows', async () => {
  const { window, get, enableOffline, start } = await operatorFixture()
  let capturedRequests = 0
  window.fetch = async url => {
    if (url.endsWith('/timing-clock')) return json({ serverUtc: new Date().toISOString() })
    if (url.endsWith('/timing-assignments')) return json([assignment])
    if (url.endsWith('/auth/logout')) return new Response(null, { status: 204 })
    capturedRequests += 1
    throw new Error('Unexpected capture upload after logout')
  }
  try {
    start()
    await waitFor(() => !get('capture-button').disabled)
    await enableOffline()
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false })
    window.dispatchEvent(new window.Event('offline'))
    get('bib').value = '0042'
    get('capture').dispatchEvent(new window.Event('submit', { cancelable: true }))
    await waitFor(() => get('bib').value === '')

    const db = await new Promise(resolve => {
      const request = window.indexedDB.open('racebib-checkpoint')
      request.onsuccess = () => resolve(request.result)
    })
    const read = db.transaction('captures').objectStore('captures')
    const storePrototype = Object.getPrototypeOf(read)
    const originalGet = storePrototype.get
    let switched = false
    storePrototype.get = function (key) {
      const request = originalGet.call(this, key)
      request.addEventListener('success', () => {
        if (!switched) {
          switched = true
          get('logout').click()
        }
      })
      return request
    }
    try {
      Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: true })
      window.dispatchEvent(new window.Event('online'))
      await waitFor(() => switched)
      await new Promise(resolve => setTimeout(resolve, 40))
      assert.equal(get('station').hidden, true)
      assert.doesNotMatch(get('captures').textContent, /Bib 0042/)
      assert.equal(capturedRequests, 0)
    } finally {
      storePrototype.get = originalGet
      db.close()
    }
  } finally {
    window.close()
  }
})

test('missing or denied Web Locks pauses sync while allowing consecutive durable captures', async t => {
  for (const capability of ['missing', 'denied']) {
    await t.test(capability, async () => {
      const { window, get, start } = await operatorFixture()
      const locks = window.navigator.locks
      window.navigator.locks = capability === 'missing' ? undefined : {
        async request() { throw new window.DOMException('Locks denied', 'SecurityError') },
      }
      const requests = []
      window.fetch = async url => {
        if (url.endsWith('/timing-clock')) return json({ serverUtc: new Date().toISOString() })
        if (url.endsWith('/timing-assignments')) return json([assignment])
        requests.push(url)
        throw new Error('Unexpected timing request')
      }
      try {
        start()
        await waitFor(() => !get('capture-button').disabled)
        for (const bib of ['0042', '0043', '0044']) {
          get('bib').value = bib
          get('capture').dispatchEvent(new window.Event('submit', { cancelable: true }))
          await waitFor(() => get('bib').value === '')
        }
        await waitFor(() => !get('sync-compatibility').hidden)
        assert.match(get('sync-compatibility').textContent, /Pending observations cannot synchronize/)
        assert.match(get('queue-summary').textContent, /3 pending/)
        assert.equal(get('sync-now').disabled, capability === 'missing')
        if (capability === 'denied') {
          get('sync-now').click()
          await waitFor(() => get('sync-status').textContent.includes('Web Locks unavailable'))
        }
        assert.equal(get('capture-button').disabled, false)
        assert.doesNotMatch(get('storage-status').textContent, /storage failed/i)
        assert.deepEqual(requests, [])
        window.navigator.locks = locks
        window.fetch = async (url, options) => {
          if (url.endsWith('/timing-clock')) return json({ serverUtc: new Date().toISOString() })
          if (url.endsWith('/timing-assignments')) return json([assignment])
          if (url.includes('/registrations?bib=')) return json({
            registrationId: 'runner', raceId: 'race', bibNumber: new URL(url, window.location).searchParams.get('bib'),
            occurrences: [{ occurrenceId: 'visit' }],
          })
          return json({ observationId: JSON.parse(options.body).observationId, outcome: 'Accepted' })
        }
        if (capability === 'missing') get('refresh').click()
        else get('sync-now').click()
        await waitFor(() => get('queue-summary').textContent.includes('0 pending | 3 recorded'))
        assert.equal(get('sync-compatibility').hidden, true)
      } finally {
        window.close()
      }
    })
  }
})

test('legacy permits require explicit reissuance, and closed-window denial survives immediate disconnect', async () => {
  const { window, get, enableOffline, start } = await operatorFixture()
  let denied = false
  let unavailable = false
  window.navigator.locks = undefined
  const storageKey = 'racebib.checkpoint.permits.u'
  window.localStorage.setItem(storageKey, '[["e:cp",{"envelope":{"payload":"old","signature":"old"}}]]')
  window.fetch = async url => {
    if (unavailable) throw new TypeError('Network request failed')
    if (url.endsWith('/timing-clock')) return json({ serverUtc: new Date().toISOString() })
    if (url.endsWith('/timing-assignments')) return json([assignment])
    throw new Error('Unexpected timing request')
  }
  window.denyOfflinePermit = () => denied
  try {
    start()
    await waitFor(() => !get('capture-button').disabled)
    assert.equal(window.localStorage.getItem(storageKey), null)
    assert.match(get('permit-status').textContent, /No offline permit/)
    await enableOffline()
    unavailable = true
    get('refresh').click()
    await waitFor(() => get('notice').textContent.includes('Network request failed'))
    assert.equal(window.navigator.onLine, true)
    get('bib').value = '0040'
    get('capture').dispatchEvent(new window.Event('submit', { cancelable: true }))
    await waitFor(() => get('captures').textContent.includes('Bib 0040'))
    unavailable = false
    get('refresh').click()
    await waitFor(() => !get('offline-permit').disabled)
    denied = true
    get('offline-permit').click()
    await waitFor(() => get('notice').textContent.includes('Window is closed'))
    assert.equal(window.navigator.onLine, true)
    assert.equal(get('capture-button').disabled, true)
    get('bib').value = '0041'
    get('capture').dispatchEvent(new window.Event('submit', { cancelable: true }))
    assert.equal(get('bib').value, '0041')
    assert.doesNotMatch(get('captures').textContent, /Bib 0041/)
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false })
    window.dispatchEvent(new window.Event('offline'))
    assert.equal(get('capture-button').disabled, true)
    get('bib').value = '0042'
    get('capture').dispatchEvent(new window.Event('submit', { cancelable: true }))
    assert.equal(get('bib').value, '0042')
    assert.doesNotMatch(get('captures').textContent, /Bib 0042/)
    assert.match(get('captures').textContent, /Bib 0040/)

    denied = false
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: true })
    window.dispatchEvent(new window.Event('online'))
    await waitFor(() => !get('offline-permit').disabled)
    assert.equal(get('capture-button').disabled, true)
    await enableOffline()
    await waitFor(() => !get('capture-button').disabled)
    get('capture').dispatchEvent(new window.Event('submit', { cancelable: true }))
    await waitFor(() => get('captures').textContent.includes('Bib 0042'))
  } finally {
    window.close()
  }
})


test('definitive denial headers revoke authority before a stalled body is consumed', async t => {
  for (const status of [403, 409]) {
    await t.test(String(status), async () => {
      const { window, get, enableOffline, start } = await operatorFixture()
      window.fetch = async url => {
        if (url.endsWith('/timing-clock')) return json({ serverUtc: new Date().toISOString() })
        if (url.endsWith('/timing-assignments')) return json([assignment])
        throw new Error('Unexpected timing request')
      }
      let stream
      try {
        start()
        await waitFor(() => !get('capture-button').disabled)
        await enableOffline()
        window.offlinePermitResponse = new Response(new ReadableStream({
          start(controller) { stream = controller },
        }), { status, headers: status === 409 ? { 'RaceBib-Authorization-Denial': 'offline_window_closed' } : {} })
        get('offline-permit').click()
        const marker = 'racebib.checkpoint.denial-fence.' + JSON.stringify(['u', 'e:cp', 'grant'])
        await waitFor(() => window.localStorage.getItem(marker))
        Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false })
        window.dispatchEvent(new window.Event('offline'))
        get('bib').value = '0042'
        get('capture').dispatchEvent(new window.Event('submit', { cancelable: true }))
        assert.equal(get('capture-button').disabled, true)
        assert.equal(get('bib').value, '0042')
        assert.doesNotMatch(get('captures').textContent, /Bib 0042/)
      } finally {
        if (stream) {
          stream.close()
          await waitFor(() => get('notice').textContent.includes('HTTP ' + status))
        }
        window.close()
      }
    })
  }
})


test('a build without a pin can recheck online authorization without granting offline capture', async () => {
  const { window, get, start } = await operatorFixture('')
  window.navigator.locks = undefined
  let generation = 'older'
  window.localStorage.setItem('racebib.checkpoint.denial-fence.' + JSON.stringify(['u', 'e:cp', 'grant']), 'denied')
  window.fetch = async url => {
    if (url.endsWith('/timing-clock')) return json({ serverUtc: new Date().toISOString() })
    if (url.endsWith('/timing-assignments')) return json([assignment])
    if (url.endsWith('/offline-permit?verifyOnly=true')) return json({ generation })
    throw new Error('Unexpected timing request')
  }
  try {
    start()
    await waitFor(() => get('offline-permit').textContent === 'Recheck station access')
    assert.equal(get('capture-button').disabled, true)
    get('offline-permit').click()
    await waitFor(() => get('notice').textContent.includes('authorization changed'))
    assert.equal(get('capture-button').disabled, true)
    generation = assignment.generation
    get('offline-permit').click()
    await waitFor(() => !get('capture-button').disabled)
    assert.match(get('permit-status').textContent, /unavailable/)
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false })
    window.dispatchEvent(new window.Event('offline'))
    assert.equal(get('capture-button').disabled, true)
  } finally {
    window.close()
  }
})


test('ordinary sign-out revokes the offline permit while a server account denial survives reauthentication', async () => {
  const { window, get, enableOffline, start } = await operatorFixture()
  window.navigator.locks = undefined
  let denied = false
  let logouts = 0
  window.fetch = async url => {
    if (url.endsWith('/timing-clock')) return denied ? new Response(null, { status: 403 }) :
      json({ serverUtc: new Date().toISOString() })
    if (url.endsWith('/timing-assignments')) return json([assignment])
    if (url.endsWith('/auth/login')) return json({ accessToken: 'test', user: { id: 'u' } })
    if (url.endsWith('/auth/logout')) { logouts += 1; return new Response(null, { status: 204 }) }
    throw new Error('Unexpected timing request')
  }
  const signOut = async () => {
    const expected = logouts + 1
    get('logout').click()
    await waitFor(() => logouts === expected)
  }
  const signIn = () => {
    get('login').dispatchEvent(new window.Event('submit', { cancelable: true }))
  }
  try {
    start()
    await waitFor(() => !get('capture-button').disabled)
    await enableOffline()
    await signOut()
    signIn()
    await waitFor(() => !get('login').querySelector('button').disabled &&
      !get('capture-button').disabled && get('permit-status').textContent.includes('No offline permit'))
    denied = true
    get('refresh').click()
    await waitFor(() => get('notice').textContent.includes('denied checkpoint access'))
    await signOut()
    denied = false
    signIn()
    await waitFor(() => get('clock').textContent.includes('RaceBib denied station access'))
    assert.equal(get('capture-button').disabled, true)
    await enableOffline()
    await waitFor(() => !get('capture-button').disabled)
  } finally {
    window.close()
  }
})
