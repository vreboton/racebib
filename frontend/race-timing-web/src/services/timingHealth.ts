import { api } from './api'

export interface TimingHealthFilters {
  raceId?: string
  checkpointId?: string
  occurrenceId?: string
  outcome?: string
  resolved?: boolean
  offset: number
  limit: number
}

export interface TimingHealthSnapshot {
  eventId: string
  raceId: string | null
  checkpointId: string | null
  occurrenceId: string | null
  calculatedAtUtc: string
  races: { raceId: string; name: string }[]
  stations: { checkpointId: string; name: string }[]
  visits: { raceId: string; checkpointId: string; occurrenceId: string; sequence: number; name: string }[]
  received: number
  acceptedObservations: number
  acceptedSlots: number
  unresolved: number
  resolved: number
  decisions: Record<string, number>
  activity: { checkpointId: string; name: string; raceIds: string[]; received: number; acceptedSlots: number;
    unresolved: number; latestReceiptUtc: string | null; latestCrossingUtc: string | null;
    receiptDelaySeconds: number | null; latestReceiptObservationId: string | null; lastKnownDeviceId: string | null }[]
  total: number
  offset: number
  limit: number
  items: { observationId: string; bibNumber: string; name: string | null; raceId: string; checkpointId: string;
    occurrenceId: string | null; observedAtUtc: string; receivedAtUtc: string; outcome: string; reason: string; resolved: boolean }[]
}

export async function getTimingHealth(eventId: string, params: TimingHealthFilters, signal: AbortSignal) {
  const { data } = await api.get<TimingHealthSnapshot>(`/events/${eventId}/timing/operations/timing-health`, { params, signal })
  return data
}
