import test from 'node:test'
import assert from 'node:assert/strict'
import { stationCutoffs } from '../src/cutoff.js'
import { createCapture } from '../src/capture.js'

const visit = { raceName: 'Trail', sequence: 2, name: 'Ridge', basis: 'Gun', cutoffDurationSeconds: 16200,
  starts: [{ gunUtc: '2026-12-17T02:30:00Z', scheduledUtc: '2026-12-17T02:00:00Z' },
    { waveName: 'B', scheduledUtc: '2026-12-17T15:00:00Z' }] }
const station = { timeZoneId: 'Asia/Manila', cutoffs: [visit] }

test('uses the scoped official gun and labels a pending wave schedule across midnight', () => {
  assert.deepEqual(stationCutoffs(station), [
    'Trail · 2. Ridge · Race · 2026-12-17 15:00 (4hrs 30mins)',
    'Trail · 2. Ridge · B · Scheduled · 2026-12-18 03:30 (4hrs 30mins)',
  ])
})

test('distinguishes repeat visits, net limits, absent limits and old snapshots', () => {
  assert.deepEqual(stationCutoffs({ ...station, cutoffs: [
    { ...visit, basis: 'Net', cutoffDurationSeconds: 176461 },
    { ...visit, sequence: 4, cutoffDurationSeconds: null },
  ] }), ['Trail · 2. Ridge · Individual start (49hrs 1min 1sec)', 'Trail · 4. Ridge · No cutoff'])
  assert.match(stationCutoffs({})[0], /unavailable/)
  assert.deepEqual(stationCutoffs({ cutoffs: [] }), ['No cutoff'])
})

test('does not attach cached schedules to pending observations', () => {
  const saved = createCapture(station, '0042', 'device', { uuid: () => 'id' })
  assert.equal(saved.assignment.cutoffs, undefined)
  assert.equal(station.cutoffs.length, 1)
})
