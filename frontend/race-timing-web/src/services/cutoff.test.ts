import { describe, expect, it } from 'vitest'
import { durationInput, durationSeconds, formatCutoff, runnerCutoff, stationCutoff } from './cutoff'

describe('cutoff display', () => {
  const start = '2026-12-17T02:30:00Z'
  it('uses event time and a 24-hour clock', () => {
    expect(formatCutoff(16200, start, 'Asia/Manila')).toBe('2026-12-17 15:00 (4hrs 30mins)')
    expect(formatCutoff(16200, start, 'America/Los_Angeles')).toBe('2026-12-16 23:00 (4hrs 30mins)')
  })
  it('adds elapsed time across midnight, multi-day events and daylight savings', () => {
    expect(formatCutoff(3600, '2026-12-31T15:00:00', 'Asia/Manila')).toBe('2027-01-01 00:00 (1hr)')
    expect(formatCutoff(172861, start, 'UTC')).toBe('2026-12-19 02:31 (48hrs 1min 1sec)')
    expect(formatCutoff(3600, '2026-03-08T06:30:00Z', 'America/New_York')).toBe('2026-03-08 03:30 (1hr)')
  })
  it('distinguishes an absent cutoff from an unknown start', () => {
    for (const n of [null, undefined, 0]) expect(formatCutoff(n, start, 'UTC')).toBe('No cutoff')
    expect(formatCutoff(30, null, 'UTC')).toBe('Start pending (30secs)')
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
    expect(stationCutoff(3600, 'a', data, 'UTC')).toBe('First · 2026-12-17 03:30 (1hr) / Next · Gun pending (1hr)')
    data.setups[0]!.cutoffBasis = 1
    expect(stationCutoff(3600, 'a', data, 'UTC')).toBe('Individual start (1hr)')
  })
})
