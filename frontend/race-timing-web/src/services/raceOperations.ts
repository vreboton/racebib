import { api } from './api'
import type { EventStatus } from './events'

export interface OperationsCounts {
  registered: number
  confirmed: number
  eligibleStarters: number
  started: number
  active: number
  finishers: number
  dns: number
  dnf: number
  dq: number
  recordedFinishes: number
}

export interface OperationsExceptions {
  unresolved: number
  rejected: number
  suspiciousClock: number
  ambiguous: number
  missingExpectedSplits: number
}

export interface OperationsCheckpoint {
  physicalCheckpointName?: string | null
  unresolvedObservations?: number | null
  timing: {
    occurrenceId: string
    checkpointId: string
    sequence: number
    name: string
    distanceKm?: number | null
    cutoffDurationSeconds?: number | null
    eligibleRunners?: number | null
    acceptedRunners?: number | null
    expectedFromPrevious?: number | null
    stillExpected?: number | null
    withdrawnBefore?: number | null
    excludedBefore?: number | null
    missingSplits?: number | null
    latestCrossingAtUtc?: string | null
  }
}

export interface OperationsRace {
  raceId: string
  name: string
  distanceKm: number
  armed: boolean
  checkpoints: OperationsCheckpoint[]
  counts: OperationsCounts
  exceptions: OperationsExceptions
}

export interface OperationsSummary {
  eventId: string
  raceId: string | null
  eventStatus: EventStatus
  calculatedAtUtc: string
  counts: OperationsCounts
  exceptions: OperationsExceptions
  races: OperationsRace[]
}

export const raceOperationsApi = {
  async summary(eventId: string, raceId: string, signal: AbortSignal) {
    const { data } = await api.get<OperationsSummary>(`/events/${eventId}/timing/operations`, {
      params: raceId ? { raceId } : undefined,
      signal,
    })
    return data
  },
}

export interface RunnerVisit {
  occurrenceId: string
  sequence: number
  name: string
  crossingAtUtc: string | null
}
export interface RunnerProgress {
  registrationId: string
  bibNumber: string
  name: string
  raceId: string
  raceName: string
  waveId: string | null
  waveName: string | null
  classification: string
  registrationStatus: string
  started: boolean
  active: boolean
  last: RunnerVisit | null
  nextExpected: RunnerVisit | null
  officialGunAtUtc: string | null
  individualStartAtUtc: string | null
  elapsedMicroseconds: number | null
  resultsBasis: 'Gun' | 'Net'
  finishAtUtc: string | null
  missingOccurrenceIds: string[]
  unresolvedObservations: number
}
export interface RunnerHistory {
  eventId: string
  eventStatus: EventStatus
  registrationId: string
  calculatedAtUtc: string
  runner: RunnerProgress
  cutoffBasis: string
  unresolvedWithoutOccurrence: number
  visits: { unresolvedObservations: number; timing: RunnerVisit & {
    distanceKm: number
    gunElapsedMicroseconds: number | null
    netElapsedMicroseconds: number | null
    segmentMicroseconds: number | null
    cutoff: { limitSeconds: number; status: string } | null
  } }[]
}
export interface RunnerPage {
  eventId: string
  raceId: string | null
  eventStatus: EventStatus
  calculatedAtUtc: string
  total: number
  offset: number
  limit: number
  races: { raceId: string; name: string }[]
  items: RunnerProgress[]
}
export interface RunnerFilters {
  raceId?: string
  bib?: string
  search?: string
  status?: string
  offset: number
  limit: number
}
export const runnerOperationsApi = {
  async list(eventId: string, params: RunnerFilters, signal: AbortSignal) {
    const { data } = await api.get<RunnerPage>(`/events/${eventId}/timing/operations/runners`, { params, signal })
    return data
  },
  async detail(eventId: string, registrationId: string, signal: AbortSignal) {
    const { data } = await api.get<RunnerHistory>(`/events/${eventId}/timing/operations/runners/${registrationId}`, { signal })
    return data
  },
}
