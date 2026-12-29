import { expect, it } from 'vitest'
import type { RunnerRow } from './raceControl'
import { duration, filename, matching, penalty, resultsCsv } from './runnerResults'

const rows = Array.from({ length: 32 }, (_, i) => ({
  runnerName: i === 31 ? 'Renée Stone' : 'Alex Test', raceId: i % 2 ? 'a' : 'b',
  raceName: 'Race, "A"\nTrail', team: '=1+2', reason: 'private', classification: i ? 'Finished' : 'Dnf',
  timing: { bibNumber: String(i).padStart(4, '0') }, overallRank: i || null,
  official: i ? 90001000000 : null, recorded: i ? 90000000000 : null, penaltySeconds: 1,
} as unknown as RunnerRow))

it.each(['0031', '031', 'Renée', 'stone', ' RENÉE   stOne ', 'née st'])('matches beyond page one for %s', term => {
  expect(matching(rows, term, 'a', 'Finished', 'bib', false)).toEqual([rows[31]])
  expect(matching(rows, term, 'b', '', 'bib', false)).toEqual([])
  expect(matching(rows, term, '', 'DNF', 'bib', false)).toEqual([])
})

it('exports the sorted full selection with fixed public columns and unchanged ranks', () => {
  const csv = resultsCsv(matching(rows, '', '', '', 'bib', true))
  expect(csv.startsWith('\uFEFF')).toBe(true)
  expect(csv.split('\r\n')).toHaveLength(34)
  expect(csv).toContain('"31","","","0031","Renée Stone","Race, ""A""\nTrail"')
  expect(csv).toContain("\"'=1+2\"")
  expect(csv).toContain('"25:00:00","00:00:01","25:00:01"')
  expect(csv).toContain('"","00:00:01","","DNF"')
  expect(csv).not.toContain('private')
  expect(csv.indexOf('0031')).toBeLessThan(csv.indexOf('0030'))
})

it('gates and sanitizes exports', () => {
  for (const status of ['Draft', 'Published', 'RegistrationOpen', 'RegistrationClosed', 'Ready', 'Cancelled'] as const)
    expect(filename('a', 'b', status, true)).toBe('')
  expect(filename('../Run', 'All Races', 'Live', true)).toBe('Run-All-Races-Provisional-Results.csv')
  expect(filename('Run', '60KM', 'Completed', false)).toContain('Provisional')
  expect(filename('Run', '60KM', 'Completed', true)).toContain('Official')
})

it('validates the entire cumulative duration', () => {
  for (const bad of ['', '-1', '1.1', '0x1', '1e2', '999999999'])
    expect(penalty([bad, '0', '0'])).toBeNull()
  expect(penalty(['0', '60', '0'])).toBeNull()
  expect(penalty(['0', '0', '60'])).toBeNull()
  expect(penalty(['25', '00', '01'])).toBe(90001)
  expect(duration(null)).toBe('')
})

it('exports every schema field for filtered races without decision metadata', () => {
  const selected = matching(rows, 'Alex', 'a', 'Finished', 'bib', true)
  const csv = resultsCsv(selected)
  expect(csv.split('\r\n')[0].split(',')).toHaveLength(13)
  expect(selected).toHaveLength(15)
  expect(csv).toContain('"29","","","0029"')
  expect(csv).not.toContain('"0031"')
  expect(csv).not.toContain('"0028"')
  expect(csv).not.toContain('private')
  for (const prefix of ['=', '+', '-', '@', '  =', '\t']) {
    const encoded = resultsCsv([{ ...rows[1], team: prefix + 'unsafe' }])
    expect(encoded).toContain("'" + prefix + 'unsafe')
  }
})
