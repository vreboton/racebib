import { clockDuration, measuredDuration } from './cutoff'
import type { RunnerRow } from './raceControl'
import type { EventStatus } from './events'

export function resultsVisible(id: string, status?: EventStatus) {
  return !!id && (status === 'Ready' || status === 'Live' || status === 'Completed')
}

export function penalty(parts: string[]) {
  if (parts.length !== 3 || parts.some(part => !/^\d+$/.test(part))) return null
  const [h, m, s] = parts.map(Number)
  const total = h * 3600 + m * 60 + s
  return m < 60 && s < 60 && total <= 2147483647 ? total : null
}

export function duration(us?: number | null) {
  if (us == null) return ''
  const s = Math.floor(us / 1e6)
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60]
    .map(n => String(n).padStart(2, '0')).join(':') +
    (us % 1e6 ? '.' + String(us % 1e6).padStart(6, '0').replace(/0+$/, '') : '')
}

export const columns = [
  ['Overall rank', 'overallRank'], ['Gender rank', 'genderRank'], ['Age-group rank', 'ageGroupRank'],
  ['Bib number', 'bib'], ['Runner name', 'runnerName'], ['Race / distance', 'raceName'],
  ['Gender', 'gender'], ['Age group', 'ageGroup'], ['Team', 'team'], ['Recorded elapsed time', 'recorded'],
  ['Time penalty', 'penaltySeconds'], ['Official elapsed time', 'official'], ['Official classification', 'classification'],
] as const
export type ResultKey = typeof columns[number][1]

function value(row: RunnerRow, key: ResultKey) {
  return key === 'bib' ? row.timing.bibNumber : row[key]
}

export function cell(row: RunnerRow, key: ResultKey) {
  if (key === 'penaltySeconds') return clockDuration(row.penaltySeconds)
  if (key === 'recorded' || key === 'official') return measuredDuration(row[key])
  return csvCell(row, key)
}

function csvCell(row: RunnerRow, key: ResultKey) {
  if (key === 'penaltySeconds') return duration(row.penaltySeconds * 1e6)
  if (key === 'recorded' || key === 'official') return duration(row[key])
  if (key === 'classification' && row.classification.startsWith('D')) return row.classification.toUpperCase()
  return String(value(row, key) ?? '')
}

const normalize = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase()
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
export function matching(rows: RunnerRow[], query: string, race: string, classification: string, key: ResultKey, desc: boolean) {
  const term = normalize(query)
  return rows.filter(row => (!race || row.raceId === race) &&
    (!classification || row.classification.toLowerCase() === classification.toLowerCase()) &&
    (!term || normalize(row.timing.bibNumber).includes(term) || normalize(row.runnerName).includes(term)))
    .sort((a, b) => {
      const x = value(a, key), y = value(b, key)
      if (x == null || y == null) return Number(x == null) - Number(y == null)
      return (desc ? -1 : 1) * (typeof x === 'number' && typeof y === 'number' ? x - y : collator.compare(String(x), String(y)))
    })
}

function quote(s: string) {
  const safe = /^[\s\u0000-\u001f]*[=+@\-＝＋＠－]|^[\t\r\n]/u.test(s) ? "'" + s : s
  return '"' + safe.replace(/"/g, '""') + '"'
}
export function resultsCsv(rows: RunnerRow[]) {
  const lines = [columns.map(([title]) => quote(title)).join(',')]
  for (const row of rows) lines.push(columns.map(([, key]) => quote(csvCell(row, key))).join(','))
  return '\uFEFF' + lines.join('\r\n') + '\r\n'
}

export function filename(slug: string, race: string, status: EventStatus, validated: boolean) {
  if (status !== 'Live' && status !== 'Completed') return ''
  const clean = (s: string) => s.replace(/[^\p{L}\p{N}]+/gu, '-').slice(0, 72).replace(/^-|-$/g, '') || 'Race'
  const label = status === 'Completed' && validated ? 'Official' : 'Provisional'
  return clean(slug) + '-' + clean(race) + '-' + label + '-Results.csv'
}
