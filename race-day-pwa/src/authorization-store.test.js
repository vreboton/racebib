import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { IDBFactory } from 'fake-indexeddb'
import { openCaptureStore, readCapture, saveCapture } from './capture-store.js'
import { authorizationRevision, confirmOnlineAuthorization, initialDenialFence, installAuthorization, invalidateAuthorization, readAuthorization,
  reconcileAuthorization, selectAuthorizationAccount, useAuthorization, useOnlineAuthorization } from './authorization-store.js'

const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
const pin = keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url')
const now = Math.floor(Date.now() / 1000) * 1000
const operator = 'operator'
const station = {
  eventId: 'event', checkpointId: 'ridge', generation: 'grant', offlinePolicyRevision: 'policy',
  entryOpen: true, operationalStartUtc: new Date(now - 86400000).toISOString(),
  operationalEndUtc: new Date(now + 86400000).toISOString(),
}
const another = { ...station, checkpointId: 'finish' }
const eligible = () => true

function envelope(id, assignment = station, issued = now, expires = issued + 43200000) {
  const bytes = Buffer.from(JSON.stringify({ id, operatorId: operator, eventId: assignment.eventId,
    checkpointId: assignment.checkpointId, generation: assignment.generation,
    policyRevision: assignment.offlinePolicyRevision, issuedAt: issued / 1000, expiresAt: expires / 1000 }))
  return { payload: bytes.toString('base64url'),
    signature: sign('sha256', bytes, { key: keys.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url') }
}

async function fixture(t) {
  globalThis.indexedDB = new IDBFactory()
  const one = await openCaptureStore()
  const two = await openCaptureStore()
  t.after(() => { one.close(); two.close() })
  await selectAuthorizationAccount(one, operator, { authenticated: true })
  await reconcileAuthorization(one, operator, [station, another], eligible)
  const install = async (db, signed, assignment = station, wall = now) =>
    installAuthorization(db, operator, assignment, signed, pin, await authorizationRevision(db, operator, eligible), eligible, wall, initialDenialFence)
  assert.equal(await install(one, envelope('initial')), true)
  return { one, two, install }
}

const read = (db, assignment = station) => readAuthorization(db, operator, assignment, pin, eligible)
const crossing = (id, assignment = station) => ({ accountId: operator, observationId: id,
  assignment, observedAtUtc: new Date(now + 1000).toISOString(), capturedOffline: true })
const clock = wall => () => [wall, 0]
const capture = (db, candidate, id, wall = now + 2000, active = eligible) =>
  useAuthorization(db, operator, station, candidate, active, crossing(id), clock(wall))

test('password reset policy rotation fences the old permit on reconnect and keeps pending captures', async t => {
  const { one, two } = await fixture(t)
  const previous = await read(one)
  await capture(one, previous, 'before-reset')
  const updated = { ...station, offlinePolicyRevision: 'after-reset' }
  await reconcileAuthorization(two, operator, [updated], eligible)
  assert.equal(await read(one, updated), null)
  assert.equal(await capture(one, previous, 'stale-after-sync'), null)
  assert.ok(await readCapture(two, operator, 'before-reset'))
})

test('two tabs cannot restore a revoked permit or lower another station watermark', async t => {
  const { one, two, install } = await fixture(t)
  await install(one, envelope('second', another), another)
  const sibling = await read(two, another)
  const left = await read(one)
  const right = await read(two)
  const revision = await authorizationRevision(two, operator, eligible)
  const revoke = invalidateAuthorization(one, operator, { station })
  const staleCapture = capture(two, right, 'stale')
  const unrelated = useAuthorization(two, operator, another, sibling, eligible, null, clock(now + 3000))
  await Promise.all([revoke, unrelated])
  assert.equal(await staleCapture, null)
  assert.equal(await readCapture(one, operator, 'stale'), undefined)
  assert.equal(await capture(one, left, 'old-view'), null)
  assert.equal(await installAuthorization(two, operator, station, envelope('response-in-flight'), pin, revision, eligible, now), false)
  const restart = await openCaptureStore()
  try {
    assert.equal(await read(restart), null)
    assert.equal((await read(restart, another)).lastWall, now + 3000)
    assert.equal(await install(restart, envelope('legitimate', station, now + 1000), station, now + 1000), true)
    assert.equal((await read(restart)).claims.id, 'legitimate')
  } finally { restart.close() }
})

test('overlapping watermark transactions cannot lower time, and expiry fences stale issuance', async t => {
  const { one, two, install } = await fixture(t)
  const candidate = await read(one)
  const other = await read(two)
  const advanced = capture(one, candidate, 'saved', now + 10000)
  const rollback = capture(two, other, 'rollback', now + 5000)
  assert.equal((await advanced).capture, true)
  assert.equal((await rollback).remaining, 0)
  assert.equal(await read(one), null)
  assert.equal(await capture(two, other, 'stale-after-rollback', now + 11000), null)
  assert.equal(await install(two, envelope('initial')), false)
  assert.ok(await readCapture(two, operator, 'saved'))
  assert.equal(await readCapture(one, operator, 'rollback'), undefined)

  assert.equal(await install(two, envelope('fresh', station, now + 12000), station, now + 12000), true)
  const fresh = await read(one)
  const issued = await authorizationRevision(two, operator, eligible)
  const expiry = useAuthorization(one, operator, station, fresh, eligible, null, clock(fresh.claims.expiresAt * 1000))
  const stale = capture(two, fresh, 'stale-after-expiry', now + 13000)
  assert.equal((await expiry).remaining, 0)
  assert.equal(await stale, null)
  assert.equal(await installAuthorization(two, operator, station, envelope('late-response'), pin, issued, eligible, now), false)
})

test('capture and denial commit in transaction order, and account switching fences pending work', async t => {
  const { one, two, install } = await fixture(t)
  const candidate = await read(one)
  const earlier = capture(one, candidate, 'earlier')
  const denied = invalidateAuthorization(two, operator, { station })
  const later = capture(one, candidate, 'later')
  await denied
  assert.equal((await earlier).capture, true)
  assert.equal(await later, null)

  await install(two, envelope('replacement', station, now + 1000), station, now + 1000)
  const replacement = await read(one)
  const revision = await authorizationRevision(one, operator, eligible)
  const switchAccount = selectAuthorizationAccount(two, 'other', { authenticated: true })
  const pending = capture(one, replacement, 'account-changed')
  await switchAccount
  assert.equal(await pending, null)
  assert.equal(await selectAuthorizationAccount(one, operator, { authenticated: true, initialize: true }), false)
  await selectAuthorizationAccount(two, operator, { authenticated: true })
  assert.equal(await installAuthorization(one, operator, station, envelope('in-flight'), pin, revision, eligible, now), false)
  assert.ok(await readCapture(two, operator, 'earlier'))
})

test('failed capture transaction rolls back its authorization watermark', async t => {
  const { one, two } = await fixture(t)
  const candidate = await read(one)
  await saveCapture(two, crossing('existing'))
  await assert.rejects(capture(one, candidate, 'existing', now + 9000))
  assert.equal((await read(two)).lastWall, now)
  assert.equal((await capture(one, candidate, 'next', now + 1000)).capture, true)
})

test('database version 1 capture evidence survives the authorization store upgrade', async () => {
  globalThis.indexedDB = new IDBFactory()
  const v1 = await new Promise((resolve, reject) => {
    const request = indexedDB.open('racebib-checkpoint', 1)
    request.onupgradeneeded = () => {
      const captures = request.result.createObjectStore('captures', { keyPath: ['accountId', 'observationId'] })
      captures.createIndex('account', 'accountId')
      captures.add(crossing('pre-upgrade'))
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  v1.close()
  const upgraded = await openCaptureStore()
  try {
    await selectAuthorizationAccount(upgraded, operator, { authenticated: true })
    assert.equal(await read(upgraded), null)
    assert.equal((await readCapture(upgraded, operator, 'pre-upgrade')).observationId, 'pre-upgrade')
  } finally { upgraded.close() }
})

test('a late denial for a previous assignment generation preserves the replacement', async t => {
  const { one, two, install } = await fixture(t)
  const replacement = { ...station, generation: 'new-grant' }
  await reconcileAuthorization(one, operator, [replacement, another], eligible)
  assert.equal(await install(two, envelope('new-generation', replacement), replacement), true)
  const revision = await authorizationRevision(two, operator, eligible)
  const lateDenial = invalidateAuthorization(one, operator, { station })
  assert.equal((await read(two, replacement)).claims.id, 'new-generation')
  await lateDenial
  assert.equal(await authorizationRevision(two, operator, eligible), revision)
})


test('online captures honor cross-tab denial before the transaction and after restart, until confirmed', async t => {
  const { one, two } = await fixture(t)
  let fence = initialDenialFence
  const onlineCapture = (db, id, assignment = station, readFence = () => fence) =>
    useOnlineAuthorization(db, operator, assignment, eligible, readFence,
      { ...crossing(id, assignment), capturedOffline: false })
  const revision = await authorizationRevision(one, operator, eligible)
  assert.equal(await onlineCapture(two, 'before'), true)
  fence = JSON.stringify([null, 'denial'])
  // The peer attempts a write before the denying tab has even started its IndexedDB transaction.
  assert.equal(await onlineCapture(two, 'before-denial-commit'), false)
  const revoke = invalidateAuthorization(one, operator, { station })
  const stale = onlineCapture(two, 'after-denial-commit', station, () => initialDenialFence)
  await revoke
  assert.equal(await stale, false)
  assert.equal(await confirmOnlineAuthorization(two, operator, station, revision, eligible, fence), false)

  const restart = await openCaptureStore()
  try {
    assert.equal(await onlineCapture(restart, 'restart'), false)
    assert.equal((await readCapture(restart, operator, 'before')).observationId, 'before')
    for (const id of ['before-denial-commit', 'after-denial-commit', 'restart']) {
      assert.equal(await readCapture(restart, operator, id), undefined)
    }
    const renewed = await authorizationRevision(restart, operator, eligible)
    assert.equal(await confirmOnlineAuthorization(restart, operator, station, renewed, eligible, fence), true)
    assert.equal(await onlineCapture(two, 'renewed'), true)

    const replacement = { ...station, generation: 'replacement' }
    await reconcileAuthorization(two, operator, [replacement], eligible)
    await invalidateAuthorization(one, operator, { station })
    assert.equal(await onlineCapture(two, 'new-generation', replacement, () => initialDenialFence), true)
    assert.equal(await onlineCapture(two, 'old-generation'), false)
  } finally { restart.close() }
})
