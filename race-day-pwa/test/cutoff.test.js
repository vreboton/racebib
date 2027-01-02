import test from 'node:test'
import assert from 'node:assert/strict'
import { stationCutoffs } from '../src/cutoff.js'
import { createCapture } from '../src/capture.js'

const visit = { raceName: 'Trail', sequence: 2, name: 'Ridge', basis: 'Gun', cutoffDurationSeconds: 16200,
  starts: [{ gunUtc: '2026-12-17T02:30:00Z', scheduledUtc: '2026-12-17T02:00:00Z' },
    { waveName: 'B', scheduledUtc: '2026-12-17T15:00:00Z' }] }
const station = { timeZoneId: 'Asia/Manila', cutoffs: [visit] }

test('keeps exactly 24 hours and rolls the next second into days', () => {
  const cutoffs = [86400, 86401].map(cutoffDurationSeconds => ({ ...visit, basis: 'Net', cutoffDurationSeconds }))
  assert.deepEqual(stationCutoffs({ ...station, cutoffs }), [
    'Trail · 2. Ridge · Individual start (24:00:00)',
    'Trail · 2. Ridge · Individual start (1d 00:00:01)',
  ])
})

test('marks invalid station and finish durations unavailable before computing deadlines', () => {
  for (const value of [NaN, Infinity, -Infinity, -1, 0.5]) {
    const cutoffs = [{ ...visit, cutoffDurationSeconds: value, finishLimit: value }]
    assert.deepEqual(stationCutoffs({ ...station, cutoffs }), [
      'Trail · 2. Ridge · —', 'Trail · 2. Ridge · Race finish · —',
    ])
  }
})

test('uses the scoped official gun and labels a pending wave schedule across midnight', () => {
  assert.deepEqual(stationCutoffs(station), [
    'Trail · 2. Ridge · Race · 2026-12-17 15:00 (04:30:00)',
    'Trail · 2. Ridge · B · Scheduled · 2026-12-18 03:30 (04:30:00)',
  ])
})

test('distinguishes repeat visits, net limits, absent limits and old snapshots', () => {
  assert.deepEqual(stationCutoffs({ ...station, cutoffs: [
    { ...visit, basis: 'Net', cutoffDurationSeconds: 176461 },
    { ...visit, sequence: 4, cutoffDurationSeconds: null },
  ] }), ['Trail · 2. Ridge · Individual start (2d 01:01:01)', 'Trail · 4. Ridge · No cutoff'])
  assert.match(stationCutoffs({})[0], /unavailable/)
  assert.deepEqual(stationCutoffs({ cutoffs: [] }), ['No cutoff'])
})

test('does not attach cached schedules to pending observations', () => {
  const saved = createCapture(station, '0042', 'device', { uuid: () => 'id' })
  assert.equal(saved.assignment.cutoffs, undefined)
  assert.equal(station.cutoffs.length, 1)
})
