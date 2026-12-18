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
      if (!seconds) return rows.push(prefix + 'No cutoff')
      const duration = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
        .map((n, i) => n ? n + ['hr', 'min', 'sec'][i] + (n === 1 ? '' : 's') : '')
        .filter(Boolean).join(' ')
      if (visit.basis === 'Net') return rows.push(prefix + 'Individual start (' + duration + ')')
      for (const start of visit.starts) {
        const scope = start.waveName || (visit.starts.length > 1 ? 'Race' : '')
        rows.push(prefix + (scope ? scope + ' · ' : '') + deadline(start, duration, seconds))
      }
    }
    add(visit.cutoffDurationSeconds, label)
    if (visit.finishLimit) add(visit.finishLimit, label + 'Race finish · ')
  }
  return rows.length ? rows : ['No cutoff']
}
