import assert from 'node:assert/strict'
import test from 'node:test'
import { IDBFactory } from 'fake-indexeddb'
import { openCaptureStore, loadAccountCaptures, saveCapture } from '../src/capture-store.js'
import { historyPage, newest } from '../src/history.js'

const fixture = i => ({
  accountId: 'marshal', observationId: String(i).padStart(5, '0'), bib: 'A-' + i,
  assignment: { name: 'Ridge', eventName: 'Long Trail' }, state: 'Saved locally',
  observedAtUtc: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString(),
})

for (const size of [0, 19, 20, 21, 50, 51, 1000, 5000, 10000]) {
  test('every record appears once across pages at size ' + size, () => {
    const rows = Array.from({ length: size }, (_, i) => fixture(i)).reverse()
    for (const order of ['oldest', 'newest']) {
      const seen = []
      const pages = Math.max(1, Math.ceil(size / 50))
      for (let page = 1; page <= pages; page++) {
        const result = historyPage(rows, '', '', order, page)
        assert.equal(result.pages, pages)
        assert.ok(result.items.length <= 50)
        seen.push(...result.items.map(row => row.bib))
      }
      assert.deepEqual(seen, Array.from({ length: size }, (_, i) => 'A-' + (order === 'oldest' ? i : size - 1 - i)))
    }
  })
}

test('stable ties and natural bib sort leave the sync queue untouched', () => {
  const a = fixture(10)
  const b = { ...fixture(2), observedAtUtc: a.observedAtUtc }
  const rows = [a, b]
  assert.deepEqual(rows.slice().sort(newest), [b, a])
  assert.deepEqual(historyPage(rows, 'a-', '', 'bib', 1).items, [b, a])
  assert.deepEqual(rows, [a, b])
  assert.equal(historyPage(rows, '00010', '', 'newest', 1).total, 0)
})

test('receipt updates clamp filtered pages and preserve review and rejected statuses', () => {
  const rows = Array.from({ length: 51 }, (_, i) => fixture(i)).reverse()
  rows[0].state = 'Rejected'
  const pending = () => historyPage(rows, ' rIDGe ', 'pending', 'newest', 2)
  assert.equal(pending().items.length, 1)
  rows[1].receipt = { outcome: 'AmbiguousOccurrence' }
  assert.equal(pending().page, 1)
  assert.equal(pending().total, 50)
  assert.equal(historyPage(rows, 'trail', 'synced', 'newest', 1).total, 1)
  assert.equal(historyPage(rows, '', 'attention', 'newest', 1).total, 2)
  assert.equal(historyPage(rows, '', 'Rejected', 'newest', 1).total, 1)
})

test('indexed refresh sees peer receipts and new rows, never limits the pending backlog', async () => {
  globalThis.indexedDB = new IDBFactory()
  const db = await openCaptureStore()
  const storage = { getItem: () => null }
  const read = known => loadAccountCaptures(db, 'marshal', storage, known)
  try {
    const rows = Array.from({ length: 201 }, (_, i) => fixture(i))
    await Promise.all(rows.map(row => saveCapture(db, row)))
    await saveCapture(db, { ...fixture(500), accountId: 'other' })
    assert.equal((await read({ total: 201, pending: rows.map(row => row.observationId) })).length, 201)
    const peer = { ...rows[0], receipt: { outcome: 'Accepted' } }
    await saveCapture(db, peer)
    const known = { total: 201, pending: [peer.observationId] }
    assert.deepEqual(await read(known), [peer])
    await saveCapture(db, fixture(300))
    const all = await read(known)
    assert.equal(all.length, 202)
    assert.equal(all[0].bib, 'A-300')
    assert.equal(all.at(-1).observedAtUtc, rows[0].observedAtUtc)
  } finally { db.close() }
})
