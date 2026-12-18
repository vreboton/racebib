export const pageSize = 50
const bibOrder = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })

// Capture instants are canonical UTC ISO strings. Use the immutable ID for ties,
// including simultaneous saves from different tabs.
export function newest(a, b) {
  return b.observedAtUtc.localeCompare(a.observedAtUtc) || a.observationId.localeCompare(b.observationId)
}

export function needsAttention(row) {
  return row.state === 'Rejected' || row.state === 'Choose visit' ||
    Boolean(row.receipt && row.receipt.outcome !== 'Accepted')
}

export function historyPage(rows, search, status, order, requested) {
  const term = search.trim().toLowerCase()
  let matches = rows
  if (term || status) matches = rows.filter(row => {
    if (status === 'pending' ? row.receipt : status === 'synced' ? !row.receipt :
      status === 'attention' ? !needsAttention(row) : status && status !== row.state) return false
    return !term || [row.bib, row.assignment.name, row.assignment.eventName]
      .some(field => field?.toLowerCase().includes(term))
  })
  if (order === 'bib') matches = matches.slice().sort((a, b) => bibOrder.compare(a.bib, b.bib) || newest(a, b))
  const total = matches.length
  const pages = Math.max(1, Math.ceil(total / pageSize))
  const page = Math.min(pages, Math.max(1, requested))
  const offset = (page - 1) * pageSize
  const items = order === 'oldest'
    ? matches.slice(Math.max(0, total - offset - pageSize), total - offset).reverse()
    : matches.slice(offset, offset + pageSize)
  return { page, pages, total, items, offset }
}
