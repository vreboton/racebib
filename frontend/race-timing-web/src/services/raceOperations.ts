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
