import { permitMatchesAssignment, permitTime, verifyStationPermit } from './station-permit.js'

export const stationKey = assignment => assignment.eventId + ':' + assignment.checkpointId

// A write transaction owns the profile marker, account fence and permit watermarks.
function transact(db, account, apply, capture = false) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(capture ? ['authorization', 'captures'] : ['authorization'], 'readwrite',
      { durability: 'strict' })
    const store = tx.objectStore('authorization')
    const profile = store.get('profile')
    const key = ['account', account]
    const request = store.get(key)
    let result
    let failure
    tx.oncomplete = () => resolve(result)
    tx.onabort = () => reject(failure ?? tx.error ?? new Error('Offline authorization storage was interrupted.'))
    request.onsuccess = () => {
      try {
        const state = request.result ?? { revision: 0, permits: {}, assignments: {}, retired: {} }
        result = apply(state, profile.result, {
          save: () => store.put(state, key),
          activate: id => store.put({ account: id }, 'profile'),
          capture: row => tx.objectStore('captures').add(row),
        })
      } catch (error) {
        failure = error
        tx.abort()
      }
    }
  })
}

export function selectAuthorizationAccount(db, account, { authenticated = false, initialize = false, eligible = () => true } = {}) {
  return transact(db, account, (state, profile, { activate, save }) => {
    if (!eligible()) return false
    if (profile?.account === account) return true
    if (!authenticated || (profile && initialize)) return false
    state.revision += 1
    save()
    activate(account)
    return true
  })
}

function clear(state, station) {
  for (const key of station ? [stationKey(station)] : Object.keys(state.permits)) {
    const active = state.permits[key]
    if (active) state.retired[key] = { id: active.claims.id, issuedAt: active.claims.issuedAt }
    delete state.permits[key]
  }
  state.revision += 1
}

export function invalidateAuthorization(db, account, { station, signOut = false } = {}) {
  return transact(db, account, (state, profile, { save, activate }) => {
    if (station) {
      const key = stationKey(station)
      const known = state.assignments[key]
      const permit = state.permits[key]
      if ((known && known.generation !== station.generation) ||
        (permit && permit.claims.generation !== station.generation)) return
    }
    if (!signOut) markOnlineDenied(state, station)
    clear(state, station)
    save()
    if (signOut && profile?.account === account) activate(null)
  })
}

function markOnlineDenied(state, station) {
  const online = state.online ??= { accountDenied: false, stations: {} }
  if (station) online.stations[stationKey(station)] = { generation: station.generation }
  else {
    online.accountDenied = true
    online.stations = {}
  }
}

export function reconcileAuthorization(db, account, assignments, eligible) {
  const next = Object.fromEntries(assignments.map(station => [stationKey(station), {
    eventId: station.eventId, checkpointId: station.checkpointId, entryOpen: station.entryOpen,
    generation: station.generation, offlinePolicyRevision: station.offlinePolicyRevision,
    operationalStartUtc: station.operationalStartUtc, operationalEndUtc: station.operationalEndUtc,
  }]))
  return transact(db, account, (state, profile, { save }) => {
    if (profile?.account !== account || !eligible()) return false
    // A changed feed also fences pending issuance, even if there is no permit yet.
    let changed = JSON.stringify(state.assignments) !== JSON.stringify(next)
    for (const [key, record] of Object.entries(state.permits)) {
      if (!permitMatchesAssignment(record.claims, account, next[key])) {
        clear(state, record.claims)
        changed = true
      }
    }
    if (changed) {
      state.revision += 1
      state.assignments = next
      save()
    }
    return true
  })
}

export function authorizationRevision(db, account, eligible) {
  return transact(db, account, (state, profile) =>
    profile?.account === account && eligible() ? state.revision : null)
}

export async function installAuthorization(db, account, station, envelope, pin, revision, eligible, wall = Date.now(), denialFence = null, onlineFence = denialFence) {
  const claims = await verifyStationPermit(envelope, pin, account, station)
  if (!claims) throw new Error('The station could not verify the offline permit.')
  if (wall >= claims.expiresAt * 1000 || Math.abs(wall - claims.issuedAt * 1000) > 120_000) {
    throw new Error('Correct the device clock before enabling offline capture.')
  }
  return transact(db, account, (state, profile, { save }) => {
    const key = stationKey(station)
    if (profile?.account !== account || state.revision !== revision || !eligible() ||
      !permitMatchesAssignment(claims, account, state.assignments[key])) return false
    const previous = state.permits[key]?.claims ?? state.retired[key]
    if (previous && (claims.id === previous.id || claims.issuedAt < previous.issuedAt)) return false
    authorizeOnline(state, station, onlineFence)
    state.permits[key] = { envelope, claims, denialFence, lastWall: wall, lastVerifiedTime: Math.max(wall, claims.issuedAt * 1000) }
    state.revision += 1
    save()
    return true
  })
}

function authorizeOnline(state, station, fence) {
  const online = state.online ??= { accountDenied: false, stations: {} }
  online.stations[stationKey(station)] = { generation: station.generation, fence }
}

export function confirmOnlineAuthorization(db, account, station, revision, eligible, fence) {
  return transact(db, account, (state, profile, { save }) => {
    if (profile?.account !== account || state.revision !== revision || !eligible() ||
      !currentStation(state, station)) return false
    authorizeOnline(state, station, fence)
    save()
    return true
  })
}

function currentStation(state, station) {
  const current = state.assignments[stationKey(station)]
  return current?.entryOpen === true && current.generation === station.generation
}

export const initialDenialFence = JSON.stringify([null, null])

export function useOnlineAuthorization(db, account, station, eligible, readFence, row) {
  return transact(db, account, (state, profile, { capture }) => {
    if (profile?.account !== account || !eligible() || !currentStation(state, station)) return false
    const record = state.online?.stations[stationKey(station)]
    const current = record?.generation === station.generation ? record : undefined
    const fence = readFence()
    const allowed = current || state.online?.accountDenied
      ? current?.fence === fence
      : fence === initialDenialFence
    if (!allowed) return false
    if (row) {
      if (row.accountId !== account || row.capturedOffline || stationKey(row.assignment) !== stationKey(station) ||
        row.assignment.generation !== station.generation) return false
      capture({ ...row, revision: 1 })
    }
    return true
  }, Boolean(row))
}

export async function readAuthorization(db, account, station, pin, eligible, candidate) {
  const result = await transact(db, account, (state, profile) =>
    profile?.account === account && eligible() ? state.permits[stationKey(station)] : undefined)
  if (!result) return null
  const same = candidate?.envelope.payload === result.envelope.payload &&
    candidate.envelope.signature === result.envelope.signature
  const claims = same ? candidate.claims : await verifyStationPermit(result.envelope, pin, account, station)
  if (!claims || !eligible()) return null
  return { ...result, claims, anchorWall: same ? candidate.anchorWall : result.lastWall,
    anchorTime: same ? candidate.anchorTime : Math.max(result.lastVerifiedTime, Date.now(), claims.issuedAt * 1000),
    anchorMonotonic: same ? candidate.anchorMonotonic : performance.now() }
}

// The UI candidate was signature-verified. The transaction checks that the exact
// envelope is still authoritative, then evaluates time and writes both stores.
export function useAuthorization(db, account, station, candidate, eligible, row, clock = () => [Date.now(), performance.now()]) {
  if (!candidate) return Promise.resolve(null)
  return transact(db, account, (state, profile, { save, capture }) => {
    const key = stationKey(station)
    const current = state.permits[key]
    if (!current || profile?.account !== account || !eligible() ||
      current.envelope.payload !== candidate.envelope.payload || current.envelope.signature !== candidate.envelope.signature ||
      !permitMatchesAssignment(candidate.claims, account, state.assignments[key])) return null

    const [wall, monotonic] = clock()
    const time = permitTime({ ...candidate,
      lastWall: current.lastWall, lastVerifiedTime: current.lastVerifiedTime,
    }, wall, monotonic)
    const expiry = candidate.claims.expiresAt * 1000
    if (time >= expiry) {
      clear(state, station)
      save()
      return { remaining: 0 }
    }
    if (row) {
      const observed = Date.parse(row.observedAtUtc)
      if (row.accountId !== account || stationKey(row.assignment) !== key ||
        !permitMatchesAssignment(candidate.claims, account, row.assignment) ||
        !Number.isFinite(observed) || observed >= expiry) return null
      capture({ ...row, offlinePermitId: candidate.claims.id, revision: 1 })
    }
    current.lastWall = Math.max(current.lastWall, wall)
    current.lastVerifiedTime = Math.max(current.lastVerifiedTime, time)
    save()
    return { remaining: expiry - time, capture: Boolean(row) }
  }, Boolean(row))
}
