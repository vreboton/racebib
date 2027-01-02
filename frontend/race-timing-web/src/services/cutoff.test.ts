import { describe, expect, it } from 'vitest'
import { measuredDuration, clockDuration, durationInput, durationSeconds, formatCutoff, runnerCutoff, stationCutoff } from './cutoff'

it('uses the day boundary at the precision displayed', () => {
  expect(measuredDuration(0)).toBe('00:00:00.000')
  expect(measuredDuration(86399999999)).toBe('23:59:59.999')
  expect(measuredDuration(86400000000)).toBe('24:00:00.000')
  expect(measuredDuration(86400001000)).toBe('1d 00:00:00.001')
  expect(measuredDuration(86400001999)).toBe('1d 00:00:00.001')
  expect(measuredDuration(172800000000)).toBe('2d 00:00:00.000')
  expect(measuredDuration(172800001999)).toBe('2d 00:00:00.001')
  expect(clockDuration(86400)).toBe('24:00:00')
  expect(clockDuration(86400.999)).toBe('24:00:00')
  expect(clockDuration(86401)).toBe('1d 00:00:01')
  expect(durationInput(90000)).toBe('25:00:00')
})

it('keeps every sub-millisecond offset above 24 hours in the same displayed millisecond', () => {
  // Raw microseconds must not change the prefix before the first visible millisecond.
  for (let offset = 1; offset <= 999; offset++) {
    expect(measuredDuration(86400000000 + offset)).toBe('24:00:00.000')
  }
})

it('distinguishes unavailable durations from zero', () => {
  for (const invalid of [NaN, Infinity, -Infinity, -1, null, undefined]) {
    expect(measuredDuration(invalid)).toBe('—')
    expect(clockDuration(invalid)).toBe('—')
  }
  expect(clockDuration(0)).toBe('00:00:00')
  expect(measuredDuration(0)).toBe('00:00:00.000')
  expect(formatCutoff(NaN, null, 'UTC')).toBe('—')
})

describe('cutoff display', () => {
  const start = '2026-12-17T02:30:00Z'
  it('uses event time and a 24-hour clock', () => {
    expect(formatCutoff(16200, start, 'Asia/Manila')).toBe('2026-12-17 15:00 (04:30:00)')
    expect(formatCutoff(16200, start, 'America/Los_Angeles')).toBe('2026-12-16 23:00 (04:30:00)')
  })
  it('adds elapsed time across midnight, multi-day events and daylight savings', () => {
    expect(formatCutoff(3600, '2026-12-31T15:00:00', 'Asia/Manila')).toBe('2027-01-01 00:00 (01:00:00)')
    expect(formatCutoff(172861, start, 'UTC')).toBe('2026-12-19 02:31 (2d 00:01:01)')
    expect(formatCutoff(3600, '2026-03-08T06:30:00Z', 'America/New_York')).toBe('2026-03-08 03:30 (01:00:00)')
  })
  it('distinguishes an absent cutoff from an unknown start', () => {
    for (const n of [null, undefined, 0]) expect(formatCutoff(n, start, 'UTC')).toBe('No cutoff')
    expect(formatCutoff(30, null, 'UTC')).toBe('Start pending (00:00:30)')
  })
  it('preserves exact stored seconds when editing', () => {
    for (const n of [1, 60, 3599, 16200, 180059, null]) expect(durationSeconds(durationInput(n))).toBe(n)
    for (const invalid of ['01:60', '-1:10', '00:00:00', '04:30:60']) expect(durationSeconds(invalid)).toBeNaN()
  })
  it('resolves official gun and individual bases independently', () => {
    const runner = { officialGunAtUtc: start, individualStartAtUtc: '2026-12-17T02:45:00Z' }
    expect(runnerCutoff(60, 'Gun', runner, 'UTC')).toContain('02:31')
    expect(runnerCutoff(60, 'Net', runner, 'UTC')).toContain('02:46')
    expect(runnerCutoff(60, 'Net', { officialGunAtUtc: start }, 'UTC')).toContain('Start pending')
  })
  it('keeps race and wave declarations scoped and net starts individual', () => {
    const data = { races: [{ id: 'a', waves: [{ id: '1', name: 'First' }, { id: '2', name: 'Next' }] }],
      setups: [{ raceId: 'a', cutoffBasis: 0 }],
      guns: [{ raceId: 'a', waveId: '1', gunAtUtc: start }, { raceId: 'b', waveId: '2', gunAtUtc: start }] }
    expect(stationCutoff(3600, 'a', data, 'UTC')).toBe('First · 2026-12-17 03:30 (01:00:00) / Next · Gun pending (01:00:00)')
    data.setups[0]!.cutoffBasis = 1
    expect(stationCutoff(3600, 'a', data, 'UTC')).toBe('Individual start (01:00:00)')
  })
})
