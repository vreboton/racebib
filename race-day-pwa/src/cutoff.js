// A shared station can serve multiple races, repeated visits and independent wave guns.
export function stationCutoffs({ cutoffs, timeZoneId }) {
  if (!Array.isArray(cutoffs)) return ['Cutoff unavailable · Refresh assignments online']
  const rows = []
  let clock
  function deadline(start, duration, seconds) {
    if (start.ambiguous) return 'Gun unavailable (' + duration + ')'
    const date = new Date(Date.parse(start.gunUtc || start.scheduledUtc) + seconds * 1000)
    if (!Number.isFinite(date.getTime()) || !timeZoneId) return 'Time unavailable (' + duration + ')'
    clock ??= new Intl.DateTimeFormat('en-CA', {
      timeZone: timeZoneId, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    })
    const p = Object.fromEntries(clock.formatToParts(date).map(x => [x.type, x.value]))
    return (start.gunUtc ? '' : 'Scheduled · ') + p.year + '-' + p.month + '-' + p.day + ' ' +
      p.hour + ':' + p.minute + ' (' + duration + ')'
  }
  for (const visit of cutoffs) {
    const label = visit.raceName + ' · ' + visit.sequence + '. ' + visit.name + ' · '
    function add(seconds, prefix) {
      if (seconds == null || seconds === 0) return rows.push(prefix + 'No cutoff')
      if (!Number.isInteger(seconds) || seconds < 0) return rows.push(prefix + '—')
      const days = seconds > 86400 ? Math.floor(seconds / 86400) : 0
      const hours = Math.floor(seconds / 3600) - days * 24
      const duration = (days ? days + 'd ' : '') + [hours, Math.floor(seconds / 60) % 60, seconds % 60]
        .map(n => String(n).padStart(2, '0')).join(':')
      if (visit.basis === 'Net') return rows.push(prefix + 'Individual start (' + duration + ')')
      for (const start of visit.starts) {
        const scope = start.waveName || (visit.starts.length > 1 ? 'Race' : '')
        rows.push(prefix + (scope ? scope + ' · ' : '') + deadline(start, duration, seconds))
      }
    }
    add(visit.cutoffDurationSeconds, label)
    if (visit.finishLimit != null && visit.finishLimit !== 0) add(visit.finishLimit, label + 'Race finish · ')
  }
  return rows.length ? rows : ['No cutoff']
}
