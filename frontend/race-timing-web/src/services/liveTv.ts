import axios from 'axios'

export const labels = {
  overview: 'Race overview', finishers: 'Latest finishers', leaderboard: 'Live leaderboard',
  checkpoints: 'Checkpoint updates', announcements: 'Race announcements',
}
export type Mode = keyof typeof labels
export interface TvSettings {
  order: Mode[]; enabled: Mode[]; races: string[]; rotationSeconds: number; refreshSeconds: number
  theme: 'dark' | 'light'; automatic: boolean; highlights: boolean; priority: boolean; branding: boolean
}
export interface Message {
  id: string; title: string; message: string; priority: 'Normal' | 'Important' | 'Emergency'
  revision: number; raceId: string | null; expiresUtc: string | null
}
export interface ManagedMessage extends Message {
  active: boolean; startsUtc: string | null; createdUtc: string; modifiedUtc: string; createdBy: string; modifiedBy: string
}
export interface TvConfig {
  revision: number; publicEnabled: boolean; settings: TvSettings; defaults: TvSettings
  races: { id: string; name: string }[]; messages: ManagedMessage[]
}
export interface Finish {
  key: string; name: string; bib: string; category: string; division: string
  finish: string; elapsed: number | null; official: boolean
}
export interface Counts {
  registered: number; checkedIn: number; started: number; onCourse: number
  finished: number; official: number; dns: number; dnf: number; dq: number
}
export interface TvRace extends Counts {
  distanceKm?: number; scheduledGunUtc?: string | null
  id: string; name: string; basis: string; cutoffBasis: string; starts: { name: string; at: string }[]
  updates?: { finish: Finish; at: string; replacement: boolean }[]
  latest: Finish[]; boards: { division: string; rows: Finish[]; standings?: (Omit<Finish, "finish"> & { rank: number; checkpoint: string })[] }[]
  checkpoints: { sequence: number; name: string; distanceKm: number; passed: number
    latest: string | null; cutoffDurationSeconds: number | null
    arrivals: { at: string; bib: string; name: string }[] }[]
}
export interface Snapshot {
  name: string; organizer: string; zone: string; settings: TvSettings; serverUtc: string; generated: string
  races: TvRace[]; messages: Message[]
}
export const tvPath = (id: string) => '/events/' + id + '/timing/live-tv'
export async function readScreen(id: string, publicView: boolean, token: string | null, signal: AbortSignal) {
  const baseURL = import.meta.env.VITE_API_BASE_URL || '/api/v1'
  const key = 'tv-view:' + id
  let grant = !publicView && sessionStorage.getItem(key)
  // A pasted private URL requires sign-in first. Inline previews keep using the admin session.
  if (!publicView && !grant && token && location.pathname === '/tv/' + id) {
    const issued = await axios.post<{ secret: string }>(tvPath(id) + '/session', null, {
      baseURL, timeout: 12000, signal, headers: { Authorization: 'Bearer ' + token },
    })
    grant = issued.data.secret
    sessionStorage.setItem(key, grant)
  }
  return axios.get<Snapshot>(publicView ? '/public/events/' + id + '/live-tv' : tvPath(id) + (grant ? '/session/snapshot' : '/snapshot'), {
    baseURL, timeout: 12000, signal,
    headers: publicView ? {} : { Authorization: grant ? 'TV ' + grant : 'Bearer ' + token },
  })
}
export function modes(s: TvSettings) { return s.order.filter(m => s.enabled.includes(m)) }
export function elapsed(us: number | null) {
  if (us == null || us < 0) return '—'
  const seconds = Math.floor(us / 1000000)
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(n => String(n).padStart(2, '0')).join(':')
}
export function activeMessages(messages: Message[], now: number) {
  return messages.filter(m => !m.expiresUtc || Date.parse(m.expiresUtc) > now)
}
export function totals(races: TvRace[]) {
  const counts: Counts = { registered: 0, checkedIn: 0, started: 0, onCourse: 0, finished: 0, official: 0, dns: 0, dnf: 0, dq: 0 }
  for (const race of races) for (const key of Object.keys(counts) as (keyof Counts)[]) counts[key] += race[key]
  return counts
}
export type Spotlight = { at?: string; replacement?: boolean; race: string; finish: Finish }
export function latest(races: TvRace[]): Spotlight[] {
  return races.flatMap(r => r.latest.map(finish => ({ race: r.name, finish })))
    .sort((a, b) => Date.parse(b.finish.finish) - Date.parse(a.finish.finish) || a.finish.key.localeCompare(b.finish.key))
}
// Session-local. A first or recovered snapshot establishes a baseline. A correction
// replaces the queued version, while a withdrawn finish disappears from the queue.
export class Highlights {
  private seen = new Set<string>()
  private watermark = -Infinity
  private initialized = false
  keys: string[] = []
  update(rows: Spotlight[], allow: boolean) {
    const current = new Set(rows.map(r => r.finish.key))
    this.keys = allow ? this.keys.filter(key => current.has(key)) : []
    let newest = this.watermark
    for (const { finish, at, replacement } of rows.slice().reverse()) {
      const stamp = at ? Date.parse(at) : Infinity
      if (this.initialized && allow && !replacement && stamp >= this.watermark && !this.seen.has(finish.key))
        this.keys.push(finish.key)
      if (at) newest = Math.max(newest, stamp)
      this.seen.add(finish.key)
    }
    // A retired slot can expose older decisions again. Never move the cursor backwards.
    this.watermark = newest
    while (this.seen.size > 256) this.seen.delete(this.seen.values().next().value!)
    this.initialized = true
    this.keys = this.keys.slice(-30)
  }
}
export function retryMs(failures: number) {
  const base = 15000 * 2 ** Math.min(2, Math.max(0, failures - 1))
  return base - Math.floor(Math.random() * base * 0.2)
}
