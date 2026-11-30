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

export interface OperationsRace {
  raceId: string
  name: string
  distanceKm: number
  armed: boolean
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
