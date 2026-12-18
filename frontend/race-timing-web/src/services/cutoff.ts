import { localTime, utcTimestamp } from './eventTime'

export function durationInput(seconds?: number | null) {
  if (!seconds) return ''
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(n => String(n).padStart(2, '0')).join(':')
}

export function durationSeconds(value: string) {
  if (!value) return null
  if (!/^\d+:[0-5]\d(?::[0-5]\d)?$/.test(value)) return NaN
  const [hours = 0, minutes = 0, seconds = 0] = value.split(':').map(Number)
  const total = hours * 3600 + minutes * 60 + seconds
  return total > 0 && total <= 2147483647 ? total : NaN
}

export function formatCutoff(seconds: number | null | undefined, start: string | null | undefined,
  zone: string, pending = 'Start pending') {
  if (seconds == null || seconds === 0) return 'No cutoff'
  if (!Number.isInteger(seconds) || seconds < 0) return 'Invalid duration'
  const duration = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map((n, i) => n ? String(n) + ['hr', 'min', 'sec'][i] + (n === 1 ? '' : 's') : '')
    .filter(Boolean).join(' ')
  const instant = new Date((start ? Date.parse(utcTimestamp(start)) : NaN) + seconds * 1000)
  const time = Number.isFinite(instant.getTime()) ? localTime(instant, zone).slice(0, 16).replace('T', ' ') : pending
  return time + ' (' + duration + ')'
}

export function runnerCutoff(seconds: number | null | undefined, basis: string | undefined,
  runner: { officialGunAtUtc?: string | null; individualStartAtUtc?: string | null }, zone: string) {
  return formatCutoff(seconds, basis === 'Net' ? runner.individualStartAtUtc :
    basis === 'Gun' ? runner.officialGunAtUtc : null, zone)
}

export interface TimingStarts {
  races: { id: string; waves: { id: string; name: string }[] }[]
  setups: { raceId: string; cutoffBasis: number | string }[]
  guns: { raceId: string; waveId: string | null; gunAtUtc: string }[]
}

export function stationCutoff(seconds: number | null | undefined, raceId: string, data: TimingStarts | undefined, zone: string) {
  const basis = data?.setups.find(s => s.raceId === raceId)?.cutoffBasis
  if (basis === 1 || basis === 'Net') return formatCutoff(seconds, null, zone, 'Individual start')
  if (!seconds || !data || (basis !== 0 && basis !== 'Gun')) return formatCutoff(seconds, null, zone)
  const guns = data.guns.filter(g => g.raceId === raceId)
  const display = (id: string | null) => {
    const current = guns.filter(g => g.waveId === id)
    return formatCutoff(seconds, current.length === 1 ? current[0]?.gunAtUtc : null, zone, 'Gun pending')
  }
  const waves = data.races.find(r => r.id === raceId)?.waves ?? []
  if (!waves.length) return display(null)
  const labels = waves.map(w => w.name + ' · ' + display(w.id))
  if (guns.some(g => !g.waveId)) labels.unshift('Race · ' + display(null))
  return labels.join(' / ')
}
