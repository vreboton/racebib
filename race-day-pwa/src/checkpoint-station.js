import { permitMatchesAssignment, permitTime } from './station-permit.js'
import { stationCutoffs } from './cutoff.js'
import { historyPage, needsAttention, newest } from './history.js'
import { authorizationRevision, confirmOnlineAuthorization, installAuthorization, invalidateAuthorization, readAuthorization,
  reconcileAuthorization, selectAuthorizationAccount, stationKey, useAuthorization, useOnlineAuthorization } from './authorization-store.js'
import { clockSample, clockWarning, createCapture, prepareSubmission } from './capture.js'
import { loadAccountCaptures, openCaptureStore, readCapture, saveCapture } from './capture-store.js'
import { captureLockName, retryDelay } from './offline-policy.js'

export function startCheckpoint() {
  const el = id => document.getElementById(id)
  const sessionKey = 'racebib.checkpoint.session'
  const selector = () => document.cookie.match(/(?:^|; )rb-station=([^;]+)/)?.[1]
  const mark = id => { document.cookie = 'rb-station=' + id + '; Path=/; Max-Age=2592000; SameSite=Strict; Secure' }
  let restoring = false
  const deviceKey = 'racebib.checkpoint.device'
  const offlineAccountKey = 'racebib.checkpoint.offline-account'
  const snapshotKey = accountId => 'racebib.checkpoint.snapshot.' + accountId
  const legacyPermitKey = accountId => 'racebib.checkpoint.permits.' + accountId
  const verificationKey = import.meta.env.VITE_OFFLINE_PERMIT_PUBLIC_KEY
  let deniedStationKey
  let permitView
  let refreshingPermit = false
  let clearingAuthorization = 0
  let issuingPermit = false
  const maximumPending = 200
  const probeLifetime = 45_000
  let session
  let assignments = []
  let assignmentsLoaded = false
  let rows = []
  const history = el('history')
  let page = 1
  let database
  let savingCaptures = 0
  const savingBibs = new Set()
  const savingSelections = new Set()
  let storageReady = false
  let storageFailed = false
  let sample
  let lastProbe = -Infinity
  let connected = false
  let probing = false
  let deviceId
  let snapshot
  let syncTimer
  const processing = new Set()
  let forceRequested = false
  let lockRequestFailed = false
  let draining = false
  let showSyncResult = false
  let prompted = false
  const setup = el('setup')
  el('server').textContent = new URL('/api/v1', location.origin).href
  function openSetup() {
    if (setup.open || !session) return
    if (setup.showModal) setup.showModal()
    else setup.setAttribute('open', '')
  }
  function closeSetup() {
    if (!setup.open) return
    if (setup.close) setup.close()
    else setup.removeAttribute('open')
  }
  function checkSetup() {
    if (selectedAssignment()) prompted = false
    else if (!prompted && session?.accessToken) {
      prompted = true
      openSetup()
    }
  }
  el('settings').addEventListener('click', openSetup)
  el('done').addEventListener('click', closeSetup)

  const syncSupported = () => !lockRequestFailed && typeof navigator.locks?.request === 'function'
  const canSync = () => syncSupported() && storageReady && !storageFailed && onlineReady()

  function onlineReady() {
    return Boolean(session?.accessToken && navigator.onLine && connected &&
      performance.now() - lastProbe < probeLifetime)
  }

  function rememberStation() {
    snapshot.eventId = el('assigned-event').value
    snapshot.checkpointId = el('assigned-checkpoint').value
    persistSnapshot()
  }

  function persistSnapshot() {
    try {
      localStorage.setItem(snapshotKey(session.user.id), JSON.stringify(snapshot))
    } catch (error) {
      storageFailure(session, error)
    }
  }

  const denialFenceKey = (operator, station) => 'racebib.checkpoint.denial-fence.' +
    JSON.stringify([operator.user.id, station ? stationKey(station) : null, station?.generation ?? null])
  const signOutFenceKey = operator => denialFenceKey(operator) + '.sign-out'
  const onlineDenialFence = (operator, station) => JSON.stringify([
    localStorage.getItem(denialFenceKey(operator)),
    localStorage.getItem(denialFenceKey(operator, station)),
  ])

  const denialFence = (operator, station, onlineFence = onlineDenialFence(operator, station)) => {
    const signOut = localStorage.getItem(signOutFenceKey(operator))
    return signOut ? JSON.stringify([onlineFence, signOut]) : onlineFence
  }

  const stationDenied = (station = selectedAssignment()) =>
    Boolean(session && station && deniedStationKey === denialFenceKey(session, station))

  function eligible(operator) {
    return Boolean(document) && session === operator && clearingAuthorization === 0
  }

  function selectedPermit() {
    const station = selectedAssignment()
    return permitMatchesAssignment(permitView?.claims, session?.user.id, station) ? permitView : undefined
  }

  async function refreshPermit() {
    const operator = session
    const station = selectedAssignment()
    if (!operator || !station || !storageReady || storageFailed || !eligible(operator) || refreshingPermit) return
    refreshingPermit = true
    try {
      const db = await database
      const valid = () => eligible(operator) && selectedAssignment() === station
      const allowed = await useOnlineAuthorization(db, operator.user.id, station, valid, () => onlineDenialFence(operator, station))
      if (!valid()) return
      deniedStationKey = allowed || !station.entryOpen ? undefined : denialFenceKey(operator, station)
      updateStatus()
      if (!verificationKey) return
      const previous = selectedPermit()
      const candidate = await readAuthorization(db, operator.user.id, station, verificationKey,
        () => eligible(operator) && selectedAssignment() === station, previous)
      const checked = await useAuthorization(db, operator.user.id, station, candidate,
        () => eligible(operator) && selectedAssignment() === station && candidate.denialFence === denialFence(operator, station))
      if (eligible(operator) && selectedAssignment() === station) {
        if (checked?.remaining > 0) permitView = candidate
        else if (candidate || previous) {
          const expired = candidate ?? previous
          permitView = { ...expired, lastVerifiedTime: expired.claims.expiresAt * 1000 }
        } else permitView = undefined
        updateStatus()
      }
    } catch (error) {
      storageFailure(operator, error)
    } finally {
      refreshingPermit = false
    }
  }

  async function denyAuthorization(operator, options = {}) {
    const active = session === operator
    if (active) {
      const selected = selectedAssignment()
      if (!options.signOut && selected && (!options.station || (stationKey(selected) === stationKey(options.station) &&
        selected.generation === options.station.generation))) deniedStationKey = denialFenceKey(operator, selected)
      clearingAuthorization += 1
      if (!options.station || (permitView?.claims.generation === options.station.generation &&
        stationKey(permitView.claims) === stationKey(options.station))) permitView = undefined
      updateStatus()
    }
    // A negative-only marker closes the gap before the denial transaction,
    // including when that transaction fails. It cannot establish authority.
    try {
      const key = options.signOut ? signOutFenceKey(operator) : denialFenceKey(operator, options.station)
      localStorage.setItem(key, crypto.randomUUID())
    }
    catch (error) { storageFailure(operator, error) }
    try {
      await invalidateAuthorization(await database, operator.user.id, options)
    } catch (error) {
      storageFailure(operator, error)
    } finally {
      if (active) clearingAuthorization -= 1
      if (session === operator) updateStatus()
    }
  }

  async function issuePermit() {
    const operator = session
    const assignment = selectedAssignment()
    if (!onlineReady() || !assignment?.entryOpen || issuingPermit || (!verificationKey && !stationDenied(assignment)) || storageFailed) return
    issuingPermit = true
    updateStatus()
    try {
      const db = await database
      const onlineFence = onlineDenialFence(operator, assignment)
      const fence = denialFence(operator, assignment, onlineFence)
      const revision = await authorizationRevision(db, operator.user.id, () => eligible(operator))
      if (revision === null) return
      const eligibleResponse = () => eligible(operator) && Boolean(operator.accessToken) && fence === denialFence(operator, assignment)
      const path = checkpointPath(assignment) + '/offline-permit'
      const result = await api(path + (verificationKey ? '' : '?verifyOnly=true'), { operator, body: {}, denialStation: assignment })
      const installed = verificationKey
        ? await installAuthorization(db, operator.user.id, assignment, result, verificationKey, revision, eligibleResponse, Date.now(), fence, onlineFence)
        : result?.generation === assignment.generation &&
          await confirmOnlineAuthorization(db, operator.user.id, assignment, revision, eligibleResponse, onlineFence)
      if (!installed) throw new Error('Offline authorization changed during issuance. Refresh assignments and request a new permit.')
      if (session === operator) {
        permitView = undefined
        await refreshPermit()
        notice()
      }
    } catch (error) {
      if (session === operator) {
        if (error.status === 401) requireAuthentication(operator)
        notice(error.message)
      }
    } finally {
      issuingPermit = false
      updateStatus()
    }
  }

  function checkpointPath(assignment) {
    return `/events/${assignment.eventId}/timing/checkpoints/${assignment.checkpointId}`
  }

  function notice(message = '') {
    for (const id of ['notice', 'setup-notice']) {
      el(id).textContent = message
      el(id).hidden = !message
    }
  }

  async function api(path, { body, key, operator = session, denialStation, accountProbe = false } = {}) {
    const headers = { Accept: 'application/json' }
    if (path.startsWith('/auth/')) headers['X-RaceBib-App'] = 'checkpoint'
    if (operator) headers.Authorization = 'Bearer ' + operator.accessToken
    if (body) headers['Content-Type'] = 'application/json'
    if (key) headers['Idempotency-Key'] = key
    const response = await fetch('/api/v1' + path, {
      headers, cache: 'no-store', signal: AbortSignal.timeout(10_000),
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    })
    const closesStation = code => ['offline_window_closed', 'capture_closed', 'event_completed'].includes(code)
    const deniedByHeaders = response.status === 403 ||
      (response.status === 409 && closesStation(response.headers.get('RaceBib-Authorization-Denial')))
    if (deniedByHeaders && denialStation) await denyAuthorization(operator, { station: denialStation })
    if (response.status === 403 && accountProbe) {
      if (session === operator) clearAssignments(operator)
      await denyAuthorization(operator)
    }
    const payload = response.status === 204 ? null : await response.json().catch(() => null)
    if (!response.ok) {
      if (!deniedByHeaders && response.status === 409 && denialStation && closesStation(payload?.code)) {
        await denyAuthorization(operator, { station: denialStation })
      }
      const error = new Error(payload?.title || payload?.message || `RaceBib returned HTTP ${response.status}.`)
      error.status = response.status
      error.code = payload?.code
      throw error
    }
    if (response.status !== 204 && payload === null) throw new Error('RaceBib did not return a receipt.')
    return payload
  }

  function storageFailure(operator, error) {
    if (!document || session !== operator) return
    storageFailed = true
    el('storage-status').textContent = 'Capture storage failed. Reload before recording or retrying. ' + error.message
    render()
  }

  async function persist(operator, row) {
    try {
      await saveCapture(await database, row)
      return true
    } catch (error) {
      storageFailure(operator, error)
      return false
    }
  }

  async function setSession(operator, authenticated = false) {
    closeSetup()
    prompted = false
    showSyncResult = false
    el('sync-status').textContent = ''
    storageReady = false
    storageFailed = false
    el('bib').value = ''
    connected = false
    lastProbe = -Infinity
    sample = undefined
    probing = false
    assignments = []
    assignmentsLoaded = false
    snapshot = undefined
    permitView = undefined
    forceRequested = false
    clearTimeout(syncTimer)
    renderAssignments('', '')
    session = operator
    rows = []
    if (history.open) history.close()
    el('history-list').replaceChildren()
    el('history-range').textContent = ''
    el('history-search').value = el('history-status').value = ''
    el('history-sort').value = 'newest'
    page = 1
    el('login').hidden = Boolean(operator)
    el('station').hidden = !operator
    el('signin-required').hidden = !operator || Boolean(operator.accessToken)
    el('storage-status').textContent = 'Opening capture storage.'
    render()
    if (!operator) return
    try {
      database ??= openCaptureStore()
      const db = await database
      const selected = await selectAuthorizationAccount(db, operator.user.id, {
        authenticated: authenticated || Boolean(operator.accessToken), initialize: !authenticated,
        eligible: () => session === operator,
      })
      if (session !== operator) return
      if (!selected) { expireSession(); return }
      if (operator.accessToken) localStorage.setItem(offlineAccountKey, operator.user.id)
      localStorage.removeItem(legacyPermitKey(operator.user.id))
      const saved = await loadAccountCaptures(db, operator.user.id, sessionStorage)
      if (session !== operator) return
      rows = saved
      snapshot = JSON.parse(localStorage.getItem(snapshotKey(operator.user.id)) || 'null')
      if (snapshot) {
        assignments = snapshot.assignments.filter(assignment => assignment.eventStatus !== 'Completed')
        assignmentsLoaded = true
        renderAssignments(snapshot.eventId, snapshot.checkpointId)
      }
      storageReady = true
      el('storage-status').textContent = 'Captures are stored on this device. Clearing site data removes them. The browser may also reclaim storage.'
      render()
      await refreshPermit()
      if (session === operator && !navigator.onLine) checkSetup()
      void requestPersistence(operator)
    } catch (error) {
      storageFailure(operator, error)
    }
  }

  async function requestPersistence(operator) {
    try {
      const storage = navigator.storage
      const persistent = await storage?.persisted?.() || await storage?.persist?.()
      if (persistent && session === operator && !storageFailed) {
        el('storage-status').textContent = 'Persistent storage is active. Clearing site data or removing the browser profile still removes captures.'
      }
    } catch {
      // Browsers can deny the request. The storage warning remains visible.
    }
  }

  function selectedAssignment() {
    const eventId = el('assigned-event').value
    const checkpointId = el('assigned-checkpoint').value
    return assignments.find(assignment => assignment.eventId === eventId && assignment.checkpointId === checkpointId)
  }

  function renderCheckpoints(preferredCheckpoint = '') {
    const eventId = el('assigned-event').value
    const checkpoint = el('assigned-checkpoint')
    const stations = assignments.filter(assignment => assignment.eventId === eventId)
    checkpoint.replaceChildren(new Option('Choose checkpoint', ''), ...stations.map(assignment =>
      new Option(assignment.name + (assignment.entryOpen ? '' : ' (closed)'), assignment.checkpointId)))
    checkpoint.disabled = !eventId || !stations.length
    if (stations.some(assignment => assignment.checkpointId === preferredCheckpoint)) {
      checkpoint.value = preferredCheckpoint
    }
  }

  function renderAssignments(previousEvent, previousCheckpoint) {
    const eventSelect = el('assigned-event')
    const events = new Map(assignments.map(assignment => [assignment.eventId, assignment.eventName]))
    eventSelect.replaceChildren(new Option('Choose event', ''), ...Array.from(events, ([id, name]) => new Option(name, id)))
    eventSelect.disabled = !events.size
    if (events.has(previousEvent)) eventSelect.value = previousEvent
    renderCheckpoints(eventSelect.value === previousEvent ? previousCheckpoint : '')
  }

  const queueFull = () => {
    let count = savingCaptures
    for (const row of rows) if (!row.receipt && row.state !== 'Rejected' && ++count >= maximumPending) return true
    return count >= maximumPending
  }
  function remainingPermitTime(permit = selectedPermit()) {
    return permit ? permit.claims.expiresAt * 1000 - permitTime(permit, Date.now(), performance.now()) : 0
  }

  const offlineAllowed = () => clearingAuthorization === 0 && remainingPermitTime() > 0
  const canCapture = () => storageReady && !storageFailed && clearingAuthorization === 0 &&
    !stationDenied() && (onlineReady() || offlineAllowed()) &&
    selectedAssignment()?.entryOpen === true && !queueFull()

  const stationTimeFormatters = new Map()

  function formatStationTime(date, zone, includeDate = false) {
    try {
      const key = includeDate ? zone + ':date-time' : zone + ':time'
      let formatter = stationTimeFormatters.get(key)
      if (!formatter) {
        formatter = new Intl.DateTimeFormat(undefined, {
          ...(includeDate ? { dateStyle: 'medium' } : {}),
          timeStyle: 'medium',
          timeZone: zone,
        })
        stationTimeFormatters.set(key, formatter)
      }
      return formatter.format(date)
    } catch {
      return date.toISOString()
    }
  }

  function receiptMessage(receipt, zone) {
    const diagnostic = receipt.diagnostic
    if (!diagnostic) return receipt.outcome.replace(/([a-z])([A-Z])/g, '$1 $2')
    const explanations = {
      observed_before_timing_window: 'Crossing is before the frozen window starts. Check the device clock and ask race control to verify the timing window.',
      observed_after_timing_window: 'Crossing is after the frozen window ends. Ask race control to check the frozen window.',
      observed_ahead_of_server_clock: 'Crossing is ahead of the server clock tolerance. Enable automatic date and time, then check the connection and device clock.',
    }
    const observed = formatStationTime(new Date(diagnostic.observedAtUtc), zone, true)
    const boundary = formatStationTime(new Date(diagnostic.boundaryAtUtc), zone, true)
    return (explanations[diagnostic.code] ?? 'Timing evidence needs review.') +
      ` Observed ${observed}; boundary ${boundary} (${zone}).`
  }

  function updateStationTime() {
    const date = new Date()
    const zone = selectedAssignment()?.timeZoneId
    const local = date.toLocaleTimeString()
    const eventTime = zone ? formatStationTime(date, zone) + ' · ' + zone : ''
    el('station-time').textContent = 'Device ' + local + (eventTime ? ' | Event ' + eventTime : '')
  }

  let lastCutoffStation
  let lastCutoffOnline
  function renderCutoffs(station, online) {
    if (lastCutoffStation === station && lastCutoffOnline === online) return
    const panel = el('cutoff-panel')
    if (lastCutoffStation?.checkpointId !== station?.checkpointId) panel.open = false
    lastCutoffStation = station
    lastCutoffOnline = online
    const line = el('single-cutoff')
    panel.hidden = line.hidden = true
    line.textContent = el('cutoff-list').textContent = ''
    if (!station) return
    let rows
    try { rows = stationCutoffs(station) } catch { rows = ['Cutoff unavailable'] }
    const single = rows.length === 1
    panel.hidden = single
    line.hidden = !single
    const prefix = online ? '' : 'Cached · '
    if (!single) el('cutoff-summary').textContent = prefix + 'Checkpoint cutoffs (' + rows.length + ')'
    const target = single ? line : el('cutoff-list')
    if (single) target.append(prefix + 'Cutoff · ')
    rows.forEach((row, index) => {
      if (index) target.append('\n')
      const duration = /\((?:\d+d )?\d{2}:\d{2}:\d{2}\)$/.exec(row)
      if (!duration) return target.append(row)
      const span = document.createElement('span')
      span.className = 'cutoff-duration'
      span.textContent = duration[0]
      target.append(row.slice(0, duration.index), span)
    })
  }

  function updateStatus() {
    if (!document || !el('station-time')) return
    updateStationTime()
    el('capture-button').disabled = !canCapture()
    const online = onlineReady()
    const connection = online ? 'Online' : navigator.onLine && session?.accessToken ? 'Reconnecting' : 'Offline'
    const station = selectedAssignment()
    el('event-name').textContent = station?.eventName || 'No active station'
    el('checkpoint-name').textContent = station?.name || 'Choose a checkpoint in settings'
    renderCutoffs(stationDenied(station) ? undefined : station, online)
    el('connection').textContent = connection
    el('connection').classList.toggle('valid', online)
    let detail = canCapture() ? 'Capture enabled' : 'Capture paused'
    if (queueFull()) detail = syncSupported()
      ? 'Queue full. Sync pending captures to continue.'
      : 'Queue full. Restore Web Locks support to synchronize and continue.'
    else if (stationDenied()) detail = 'RaceBib denied station access. Saved captures remain on this device. Recheck station access online'
    else if (storageReady && !storageFailed && !online && !offlineAllowed()) detail = 'Connect, sign in and get an offline permit to capture without a connection.'
    const quality = online ? clockWarning(sample) || 'Device clock checked.' :
      'Clock check is stale or unavailable. Captures use the current device time.'
    el('clock').textContent = connection + ' | ' + detail + '. ' + quality
    el('clock').classList.toggle('warning', !online || Boolean(clockWarning(sample)))
    el('assignment-freshness').textContent = snapshot
      ? (online ? 'Assignments checked ' : 'Cached assignments checked ') + new Date(snapshot.verifiedAt).toLocaleString()
      : 'No verified assignments on this device.'
    const permit = selectedPermit()
    const remaining = remainingPermitTime(permit)
    el('permit-badge').textContent = remaining > 0 ? 'Permit · ' + Math.ceil(remaining / 60_000) + ' min'
      : permit ? 'Permit expired' : 'No offline permit'
    el('permit-badge').classList.toggle('valid', remaining > 0)
    el('permit-status').textContent = !verificationKey ? 'Offline permits are unavailable in this app build.' : permit
      ? 'Offline permit expires ' + formatStationTime(new Date(permit.claims.expiresAt * 1000), 'UTC', true) + ' UTC. ' +
        (remaining > 0 ? Math.ceil(remaining / 60_000) + ' minutes remaining.' :
          'Offline capture unavailable. Check the device clock and request a new permit online.')
      : 'No offline permit for this station. Request one online before disconnecting.'
    const denied = stationDenied()
    el('offline-permit').textContent = denied && !verificationKey ? 'Recheck station access'
      : remaining > 0 ? 'Renew offline permit' : 'Get offline permit'
    el('offline-permit').disabled = (!verificationKey && !denied) || !online || issuingPermit || storageFailed || !selectedAssignment()?.entryOpen
    el('reauthenticate').disabled = !navigator.onLine
    el('sync-compatibility').hidden = syncSupported()
    el('sync-now').disabled = typeof navigator.locks?.request !== 'function' || !session?.accessToken ||
      !navigator.onLine || !storageReady || storageFailed

  }

  async function probe(loadAssignments = false, forceSync = false) {
    if (!navigator.onLine || restoring) return
    const id = selector()
    if (id && /^[a-f0-9]{32}$/.test(id) && (!session?.accessToken ||
        (session.rememberId === id && Date.parse(session.expiresAtUtc) <= Date.now() + 30000))) {
      const previous = session
      restoring = true
      try {
        const restored = await api('/auth/remember', { body: { id }, operator: null })
        if (session !== previous || selector() !== id || restored.rememberId !== id ||
            (previous && previous.user.id !== restored.user.id)) return
        sessionStorage.setItem(sessionKey, JSON.stringify(restored))
        if (previous) Object.assign(previous, restored)
        else await setSession(restored, true)
        el('signin-required').hidden = true
        loadAssignments = true
      } catch (error) {
        if (error.status === 401 && selector() === id) {
          mark('standard')
          notice('Remembered sign-in expired. Sign in again to synchronize.')
        }
        return
      } finally { restoring = false }
    }
    if (!session?.accessToken) return
    forceRequested ||= forceSync
    if (probing) return
    const operator = session
    probing = true
    try {
      const wall = Date.now()
      const start = performance.now()
      const result = await api('/me/timing-clock', { operator, accountProbe: true })
      const elapsed = performance.now() - start
      const next = clockSample(wall, Date.now(), elapsed, result.serverUtc)
      const available = loadAssignments ? await api('/me/timing-assignments', { operator, accountProbe: true }) : null
      if (session !== operator) return
      sample = next
      lastProbe = performance.now()
      connected = true
      if (available) {
        const previousEvent = el('assigned-event').value
        const previousCheckpoint = el('assigned-checkpoint').value
        assignments = available.filter(assignment => assignment.eventStatus !== 'Completed')
        const single = !assignmentsLoaded && assignments.length === 1 ? assignments[0] : null
        renderAssignments(single?.eventId ?? previousEvent, single?.checkpointId ?? previousCheckpoint)
        assignmentsLoaded = true
        snapshot = { assignments, verifiedAt: Date.now(), eventId: '', checkpointId: '' }
        checkSetup()
        updateStatus()
        const stored = await reconcileAuthorization(await database, operator.user.id, assignments, () => eligible(operator))
        if (!stored || session !== operator) return
        void refreshPermit()
        rememberStation()
        if (!assignments.length) notice('No checkpoint assignments. Ask race control for access.')
      }
    } catch (error) {
      if (session === operator) {
        connected = false
        sample = undefined
        notice(error.status === 401 ? 'Session expired. Sign in again to continue pending captures.' : error.message)
        if (error.status === 401) requireAuthentication(operator)
        if (forceRequested) el('sync-status').textContent = 'Connection check failed. Captures remain on this device.'
        if (!snapshot) checkSetup()
        if (error.status === 403) {
          notice('RaceBib denied checkpoint access. Contact Race Control. Saved captures remain on this device.')
        }
      }
    } finally {
      if (session === operator) {
        probing = false
        updateStatus()
        if (onlineReady()) {
          const force = forceRequested
          forceRequested = false
          void drain(force)
        }
      }
    }
  }

  function expireSession() {
    try { sessionStorage.removeItem(sessionKey) } catch { /* Close the station even without storage. */ }
    void setSession(undefined)
  }

  function clearAssignments(operator) {
    snapshot = undefined
    permitView = undefined
    assignments = []
    assignmentsLoaded = false
    connected = false
    renderAssignments('', '')
    try {
      localStorage.removeItem(snapshotKey(operator.user.id))
    } catch (error) {
      storageFailure(operator, error)
    }
  }

  function requireAuthentication(operator) {
    closeSetup()
    sessionStorage.removeItem(sessionKey)
    delete operator.accessToken
    connected = false
    el('signin-required').hidden = false
    notice('Session expired. Sign in again to synchronize pending captures.')
    updateStatus()
  }

  function recordFailure(operator, row, error, phase) {
    const uncertain = !error.status || error.status >= 500 || error.code === 'timing_write_conflict' ||
      error.status === 401 || error.status === 429
    row.nextAttemptAt = uncertain ? Date.now() + retryDelay(row.retryCount + 1) : null
    row.state = uncertain ? 'Retry needed' : 'Rejected'
    row.message = (uncertain && phase === 'submit' ? 'Receipt uncertain. Retry the same capture. ' : '') + error.message
    if (phase === 'submit' && row.body && error.status === 403) {
      row.state = 'Rejected'
      row.message = 'Access denied. Race control must verify whether this capture was recorded.'
    }
    if (error.status === 403 && phase === 'lookup') {
      row.message = 'Checkpoint access changed. Ask Race Control to review this locally saved capture.'
    }
    if (error.status === 404 && phase === 'lookup') {
      row.lookupMiss = true
      row.message = error.code === 'checkpoint_not_armed'
        ? 'No armed timing visits here. Ask Race Control to arm timing, then recheck this saved bib.'
        : 'Bib missing from this checkpoint roster. Verify the bib and race with Race Control before rechecking.'
    }
    row.lastSyncError = row.message
    if (session === operator && !navigator.onLine) connected = false
    if (session === operator && error.status === 401) {
      row.nextAttemptAt = null
      requireAuthentication(operator)
    }
  }

  // Earlier builds persisted only this message for a failed lookup.
  const legacyLookupMiss = 'Bib was not found at this checkpoint. Ask Race Control to reconcile the locally saved capture.'
  function canRecheck(row) {
    return row.state === 'Rejected' && !row.receipt && !row.body && !row.registration &&
      (row.lookupMiss === true || row.message === legacyLookupMiss)
  }

  async function lookup(operator, row) {
    delete row.lookupMiss
    row.state = 'Looking up bib'
    row.message = ''
    render()
    if (!await persist(operator, row) || session !== operator) return
    if (assignmentsLoaded && !assignments.some(assignment => assignment.eventId === row.assignment.eventId &&
      assignment.checkpointId === row.assignment.checkpointId &&
      assignment.generation === row.assignment.generation && assignment.entryOpen)) {
      row.state = 'Rejected'
      row.lastSyncError = row.message = 'The event is closed or this checkpoint assignment changed. Ask Race Control to review this locally saved capture.'
      await saveAndRender(operator, row)
      return
    }
    try {
      const result = await api(checkpointPath(row.assignment) + '/registrations?bib=' + encodeURIComponent(row.bib), { operator, denialStation: row.assignment })
      if (session !== operator) {
        row.state = 'Retry needed'
        await saveAndRender(operator, row)
        return
      }
      row.registration = { registrationId: result.registrationId, raceId: result.raceId, bibNumber: result.bibNumber }
      if (!Array.isArray(result.occurrences)) throw new Error('RaceBib did not return checkpoint visits.')
      row.occurrences = result.occurrences
    } catch (error) {
      recordFailure(operator, row, error, 'lookup')
      await saveAndRender(operator, row)
      return
    }
    if (row.occurrences.length === 1) {
      await submit(operator, row, row.occurrences[0].occurrenceId)
      return
    }
    if (row.capturedOffline && !row.selectedOccurrenceId) {
      await submit(operator, row, null)
      return
    }
    row.state = 'Choose visit'
    await saveAndRender(operator, row)
  }

  async function submit(operator, row, occurrenceId) {
    if (session !== operator || storageFailed || row.receipt) return
    if (!onlineReady()) {
      row.state = 'Retry needed'
      row.lastSyncError = row.message = 'Reconnect before retrying this capture.'
      await saveAndRender(operator, row)
      return
    }
    row.state = 'Submitting'
    row.message = ''
    render()
    try {
      const body = prepareSubmission(row, row.registration, occurrenceId)
      row.selectedOccurrenceId = body.occurrenceId
      if (!await persist(operator, row)) return
      if (session !== operator) {
        row.state = 'Retry needed'
        return
      }
      const receipt = await api(checkpointPath(row.assignment) + '/observations', { operator, body, key: row.key, denialStation: row.assignment })
      if (receipt?.observationId !== row.observationId || typeof receipt.outcome !== 'string') {
        throw new Error('RaceBib returned an unexpected receipt.')
      }
      row.receipt = receipt
      row.lastSyncError = null
      row.nextAttemptAt = null
      row.syncedAt = Date.now()
      row.state = receipt.outcome === 'Accepted' ? 'Recorded' : 'Recorded · needs review'
      row.message = receipt.outcome === 'Accepted' ? '' : receiptMessage(receipt, row.assignment.timeZoneId ?? 'UTC')
    } catch (error) {
      recordFailure(operator, row, error, 'submit')
    }
    await saveAndRender(operator, row)
  }

  async function saveAndRender(operator, row) {
    if (await persist(operator, row) && session === operator) render()
  }

  async function processCapture(operator, candidate, { force = false, visit, recheck = false } = {}) {
    if (!canSync() || session !== operator || processing.has(candidate.observationId)) return
    const locks = navigator.locks
    processing.add(candidate.observationId)
    try {
      const process = async lock => {
        if (!lock || !canSync() || session !== operator) return
        let row
        try {
          row = await readCapture(await database, operator.user.id, candidate.observationId)
        } catch (error) {
          storageFailure(operator, error)
          return
        }
        if (session !== operator || !canSync() || !row || row.receipt ||
          (recheck ? !canRecheck(row) || !assignmentsLoaded : row.state === 'Rejected') ||
          (row.state === 'Choose visit' && visit === undefined) ||
          (!force && row.nextAttemptAt > Date.now())) return

        const index = rows.findIndex(entry => entry.observationId === row.observationId)
        if (index < 0) rows.unshift(row)
        else rows[index] = row
        if (row.state !== 'Saved locally' && row.state !== 'Choose visit') row.retryCount += 1
        if (row.body || visit !== undefined) await submit(operator, row, visit ?? null)
        else await lookup(operator, row)
      }
      await locks.request(captureLockName(candidate), { ifAvailable: true }, process)
    } catch {
      lockRequestFailed = true
      if (session === operator) render()
    } finally {
      processing.delete(candidate.observationId)
      scheduleSync()
    }
  }

  function scheduleSync() {
    clearTimeout(syncTimer)
    if (!canSync()) return
    const due = rows.filter(row => row.state === 'Retry needed' && row.nextAttemptAt > Date.now())
      .map(row => row.nextAttemptAt)
    if (due.length) syncTimer = setTimeout(() => void drain(), Math.min(...due) - Date.now())
  }

  async function drain(force = false) {
    if (draining) {
      forceRequested ||= force
      return
    }
    if (!canSync()) return
    const operator = session
    draining = true
    try {
      const db = await database
      if (session !== operator) return
      const saved = await loadAccountCaptures(db, operator.user.id, sessionStorage, {
        total: rows.length, pending: rows.filter(row => !row.receipt).map(row => row.observationId),
      })
      if (session !== operator) return
      // Merge one account snapshot before awaiting network I/O. A capture may
      // have committed while the read was in flight, or be mid-selection.
      if (saved.length) {
        const byId = new Map(rows.map(row => [row.observationId, row]))
        for (const row of saved) {
          const local = byId.get(row.observationId)
          if (!local || (!processing.has(row.observationId) && !savingSelections.has(local) &&
            row.revision > local.revision)) byId.set(row.observationId, row)
        }
        rows = [...byId.values()].sort(newest)
      }
      for (const row of saved.reverse()) {
        if (session !== operator || !canSync()) break
        if (!row.receipt && ['Saved locally', 'Retry needed'].includes(row.state)) await processCapture(operator, row, { force })
      }
      if (session === operator) {
        showSyncResult ||= force
        render()
      }
    } catch (error) {
      storageFailure(operator, error)
    } finally {
      draining = false
      if (forceRequested && canSync()) {
        forceRequested = false
        void drain(true)
      } else scheduleSync()
    }
  }

  function appendButton(parent, label, action) {
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = label
    button.disabled = !canSync()
    button.addEventListener('click', action)
    parent.append(button)
    return button
  }

  function render() {
    updateStatus()
    const root = el('captures')
    let recorded = 0
    let lastSync = 0
    let attention = 0
    for (const row of rows) {
      if (needsAttention(row)) attention++
      if (row.receipt) {
        recorded++
        lastSync = Math.max(lastSync, row.syncedAt || 0)
      }
    }
    el('total-count').textContent = rows.length
    el('synced-count').textContent = recorded
    el('pending-count').textContent = rows.length - recorded
    if (showSyncResult) {
      el('sync-status').textContent = !syncSupported() ? 'Synchronization blocked. Check Web Locks access.'
        : recorded < rows.length ? 'Some captures are still pending. Check View All Captures.'
        : rows.length ? 'All captures acknowledged.' : 'No captures to synchronize.'
    }
    const latest = rows[0]
    el('latest').textContent = latest
      ? '#' + latest.bib + ' · ' + formatStationTime(new Date(latest.observedAtUtc), latest.assignment.timeZoneId ?? 'UTC', true) +
        ' · ' + latest.assignment.eventName + ' / ' + latest.assignment.name
      : 'No crossings yet'
    el('queue-summary').textContent = rows.length - recorded + ' pending | ' +
      recorded + ' recorded | ' + attention + ' require attention' +
      (lastSync ? ' | Last synchronized ' + new Date(lastSync).toLocaleString() : '')

    renderList(root, rows.slice(0, 20), 'No captures stored for this account.')
    if (history.open) renderHistory()
  }

  function renderHistory() {
    const result = historyPage(rows, el('history-search').value, el('history-status').value, el('history-sort').value, page)
    page = result.page
    el('history-prev').disabled = page === 1
    el('history-next').disabled = page === result.pages
    el('history-range').textContent = result.total
      ? (result.offset + 1) + '–' + (result.offset + result.items.length) + ' of ' + result.total
      : '0 captures'
    renderList(el('history-list'), result.items, rows.length ? 'No matching captures.' : 'No captures stored for this account.')
  }

  function changePage(next) {
    page = next
    renderHistory()
    history.scrollTop = 0
  }
  el('view-captures').addEventListener('click', () => {
    renderHistory()
    history.showModal()
    el('close-history').focus()
  })
  el('close-history').addEventListener('click', () => history.close())
  history.addEventListener('close', () => {
    if (history.open) return
    el('history-list').replaceChildren()
    if (session && !setup.open) el('bib').focus({ preventScroll: true })
  })
  el('history-prev').addEventListener('click', () => changePage(page - 1))
  el('history-next').addEventListener('click', () => changePage(page + 1))
  el('history-search').addEventListener('input', () => changePage(1))
  for (const id of ['history-status', 'history-sort']) el(id).addEventListener('change', () => changePage(1))

  function renderList(root, visible, emptyText) {
    if (!visible.length) {
      const item = document.createElement('li')
      item.textContent = emptyText
      root.replaceChildren(item)
      return
    }
    const operator = session
    const existing = new Map(Array.from(root.children, node => [node.dataset.id, node]))
    let index = 0
    for (const row of visible) {
      const previous = existing.get(row.observationId)
      const signature = JSON.stringify([row.revision, row.state, row.message, row.selectedOccurrenceId,
        savingSelections.has(row), canSync(), storageFailed])
      if (previous?.dataset.signature === signature) {
        if (root.children[index] !== previous) root.insertBefore(previous, root.children[index] ?? null)
        index++
        continue
      }
      const item = document.createElement('li')
      item.dataset.id = row.observationId
      item.dataset.signature = signature
      const title = document.createElement('strong')
      const labels = { Rejected: 'Requires operator action', 'Looking up bib': 'Awaiting bib lookup',
        Submitting: 'Synchronizing', 'Choose visit': 'Choose visit to continue' }
      title.textContent = `Bib ${row.bib} · ${labels[row.state] ?? row.state}`
      const details = document.createElement('p')
      const zone = row.assignment.timeZoneId ?? 'UTC'
      const localObserved = formatStationTime(new Date(row.observedAtUtc), zone, true)
      details.textContent = `${row.assignment.eventName} · ${row.assignment.name} · ${localObserved} (${zone})`
      details.title = row.observedAtUtc
      item.append(title, details)
      if (row.message) {
        const message = document.createElement('p')
        message.textContent = row.message
        item.append(message)
      }
      if (row.state === 'Rejected' || row.state === 'Retry needed' ||
        (row.receipt && row.receipt.outcome !== 'Accepted')) {
        const evidence = document.createElement('details')
        const summary = document.createElement('summary')
        summary.textContent = 'Capture details for Race Control'
        const identifiers = document.createElement('p')
        identifiers.textContent = row.observedAtUtc + ' | Observation ' + row.observationId
        evidence.append(summary, identifiers)
        item.append(evidence)
      }
      if (row.state === 'Choose visit') {
        const select = document.createElement('select')
        select.setAttribute('aria-label', `Visit for bib ${row.bib}`)
        select.append(new Option('Choose visit', ''), ...row.occurrences.map(visit =>
          new Option(`${visit.sequence} · ${visit.name} · ${visit.distanceKm} km`, visit.occurrenceId)))
        item.append(select)
        const save = appendButton(item, 'Submit selected visit', () => { if (select.value) void processCapture(operator, row, { visit: select.value }) })
        select.value = row.selectedOccurrenceId || ''
        const saving = savingSelections.has(row)
        save.disabled = !select.value || !canSync() || saving
        select.disabled = storageFailed || saving
        const review = appendButton(item, 'Send for race-control review', () => void processCapture(operator, row, { visit: null }))
        review.disabled ||= saving
        select.addEventListener('change', async () => {
          savingSelections.add(row)
          row.selectedOccurrenceId = select.value || null
          select.disabled = save.disabled = review.disabled = true
          await persist(operator, row)
          savingSelections.delete(row)
          if (session === operator) render()
        })
      }
      if (canRecheck(row))
        appendButton(item, 'Recheck saved bib', () => {
          void processCapture(operator, row, { recheck: true })
        })
      if (row.state === 'Retry needed')
        appendButton(item, 'Retry capture', () => {
          void processCapture(operator, row, { force: true })
        })
      root.insertBefore(item, root.children[index++] ?? null)
    }
    while (root.children.length > index) root.lastElementChild.remove()
  }

  el('login').addEventListener('submit', async event => {
    event.preventDefault()
    notice()
    el('login').querySelector('button').disabled = true
    try {
      const operator = await api('/auth/login', { body: { email: el('email').value.trim(), password: el('password').value, rememberMe: el('remember').checked }, operator: null })
      if (session && session.user.id !== operator.user.id && !confirmLeaving()) return
      mark(operator.rememberId || 'standard')
      el('remember').checked = false
      sessionStorage.setItem(sessionKey, JSON.stringify(operator))
      await setSession(operator, true)
      await probe(true)
    } catch (error) { notice(error.message) }
    finally { el('password').value = ''; el('login').querySelector('button').disabled = false }
  })
  function confirmLeaving() {
    return !savingCaptures && (!rows.some(row => !row.receipt) ||
      window.confirm('Unsynchronized captures will stay on this device. Continue signing out?'))
  }
  el('reauthenticate').addEventListener('click', () => {
    el('login').hidden = false
    el('email').focus()
  })
  el('logout').addEventListener('click', async () => {
    if (!confirmLeaving()) return
    const operator = session
    let durable = true
    const id = operator.rememberId
    try { if (!selector() || selector() === (id || 'standard')) mark('out') } catch { durable = false }
    try { localStorage.removeItem(offlineAccountKey) } catch { durable = false }
    expireSession()
    const revocation = denyAuthorization(operator, { signOut: true })
    notice('Signed out. Pending captures stay on this device for your account.')
    try {
      await Promise.all([
        id && api('/auth/forget', { body: { id }, operator: null }),
        operator.accessToken && api('/auth/logout', { body: {}, operator }),
        revocation,
      ])
      if (!durable && !session) notice('Signed out locally. Storage failed. Sign-out may not survive restart.')
    } catch {
      if (!session) notice('Signed out locally. Server sign-out was not confirmed. Remembered access may remain valid until expiry. Captures stay saved.')
    }
  })
  el('capture').addEventListener('submit', async event => {
    event.preventDefault()
    if (!canCapture()) { notice('Capture is paused. Check storage, checkpoint selection and offline access.'); return }
    const operator = session
    const bibInput = el('bib')
    const entered = bibInput.value
    const station = selectedAssignment()
    const submission = JSON.stringify([operator.user.id, station.eventId, station.checkpointId, entered.trim()])
    if (savingBibs.has(submission)) return
    let row
    try {
      row = {
        ...createCapture(station, entered.trim(), deviceId),
        capturedOffline: !onlineReady(),
        accountId: operator.user.id,
        clockQuality: sample ? { ...sample, ageMs: performance.now() - lastProbe, warning: clockWarning(sample), stale: !onlineReady() } : null,
        retryCount: 0,
        lastSyncError: null,
      }
    } catch (error) {
      notice(error.message)
      return
    }
    // Suppress only overlapping submissions. A later visit by the same runner is valid.
    savingBibs.add(submission)
    savingCaptures += 1
    updateStatus()
    let saved
    if (row.capturedOffline) {
      try {
        const permit = selectedPermit()
        const result = await useAuthorization(await database, operator.user.id, row.assignment, permit,
          () => eligible(operator) && permit.denialFence === denialFence(operator, row.assignment), row)
        if (result?.capture) {
          row.offlinePermitId = permit.claims.id
          row.revision = 1
          saved = true
        } else if (session === operator) {
          notice('Offline authorization changed or expired. The bib has not been recorded.')
          void refreshPermit()
        }
      } catch (error) {
        storageFailure(operator, error)
      }
    } else {
      try {
        saved = await useOnlineAuthorization(await database, operator.user.id, row.assignment,
          () => eligible(operator) && onlineReady() && localStorage.getItem(offlineAccountKey) === operator.user.id,
          () => onlineDenialFence(operator, row.assignment), row)
        if (saved) row.revision = 1
        else if (session === operator) {
          notice('Station authorization changed. The bib has not been recorded.')
          void refreshPermit()
        }
      } catch (error) {
        storageFailure(operator, error)
      }
    }
    savingBibs.delete(submission)
    savingCaptures -= 1
    if (session !== operator) return
    if (!saved) { render(); return }
    // A simultaneous drain may already have seen this durable insert.
    if (!rows.some(entry => entry.observationId === row.observationId)) {
      rows.unshift(row)
      if (rows.length > 1 && newest(row, rows[1]) > 0) rows.sort(newest)
    }
    if (bibInput.value === entered) {
      bibInput.value = ''
      if (!setup.open && !history.open && el('login').hidden) bibInput.focus()
    }
    showSyncResult = false
    el('sync-status').textContent = ''
    notice()
    render()
    if (canSync()) void processCapture(operator, row)
  })
  el('offline-permit').addEventListener('click', () => void issuePermit())
  el('sync-now').addEventListener('click', async () => {
    const operator = session
    showSyncResult = false
    el('sync-status').textContent = 'Checking connection and pending captures…'
    // A transient lock denial must not disable this tab for the rest of the race.
    // Probe capability first. Each upload still needs its own exclusive lock.
    if (lockRequestFailed) {
      try {
        await navigator.locks.request('racebib:sync-check', { ifAvailable: true }, lock => {
          if (lock) lockRequestFailed = false
        })
      } catch { /* Keep the existing denial and the queue intact. */ }
      if (session !== operator) return
      updateStatus()
      if (!syncSupported()) {
        el('sync-status').textContent = 'Web Locks unavailable. Keep this browser profile and retry.'
        return
      }
    }
    await probe(true, true)
  })
  el('refresh').addEventListener('click', () => void probe(true))
  el('assigned-event').addEventListener('change', () => {
    renderCheckpoints()
    if (snapshot) rememberStation()
    updateStatus()
    void refreshPermit()
  })
  el('assigned-checkpoint').addEventListener('change', () => {
    if (snapshot) rememberStation()
    checkSetup()
    updateStatus()
    void refreshPermit()
  })
  const onVisible = () => { if (document.visibilityState === 'visible') void probe(true) }
  document.addEventListener('visibilitychange', onVisible)
  const onOffline = () => { connected = false; render(); void refreshPermit() }
  window.addEventListener('offline', onOffline)
  const onOnline = () => { render(); void probe(true) }
  window.addEventListener('online', onOnline)
  const onStorageChange = event => {
    if (!session) return
    if (event.key === snapshotKey(session.user.id) && event.newValue === null) {
      clearAssignments(session)
      render()
    }
    const station = selectedAssignment()
    if (station && (event.key === denialFenceKey(session) || event.key === denialFenceKey(session, station))) {
      deniedStationKey = denialFenceKey(session, station)
      updateStatus()
      void refreshPermit()
    }
    if (event.key === offlineAccountKey && event.newValue !== session.user.id) {
      expireSession()
      notice('The checkpoint account changed in another tab. Sign in to continue.')
    }
  }
  window.addEventListener('storage', onStorageChange)
  const onBeforeUnload = event => {
    if (savingCaptures > 0) event.preventDefault()
  }
  window.addEventListener('beforeunload', onBeforeUnload)
  const probeInterval = setInterval(() => { updateStatus(); void probe(true) }, 15_000)
  const clockInterval = setInterval(() => { updateStatus(); void refreshPermit() }, 1000)

  try {
    deviceId = localStorage.getItem(deviceKey) || crypto.randomUUID()
    localStorage.setItem(deviceKey, deviceId)
    const id = selector()
    const cachedAccount = id !== 'out' && localStorage.getItem(offlineAccountKey)
    const authenticated = id !== 'out' && JSON.parse(sessionStorage.getItem(sessionKey) || 'null')
    const operator = authenticated && (!cachedAccount || cachedAccount === authenticated.user.id) ? authenticated :
      cachedAccount ? { user: { id: cachedAccount }, rememberId: id?.length === 32 ? id : undefined } : undefined
    void setSession(operator).then(() => {
      if (session || id?.length === 32) void probe(true)
    })
  } catch (error) {
    notice('This device could not initialize secure capture storage. ' + error.message)
    el('login').querySelector('button').disabled = true
  }
  return () => {
    session = undefined
    clearTimeout(syncTimer)
    clearInterval(probeInterval)
    clearInterval(clockInterval)
    document.removeEventListener('visibilitychange', onVisible)
    window.removeEventListener('offline', onOffline)
    window.removeEventListener('online', onOnline)
    window.removeEventListener('storage', onStorageChange)
    window.removeEventListener('beforeunload', onBeforeUnload)
  }
}
