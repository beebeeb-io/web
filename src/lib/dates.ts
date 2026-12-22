// The one date form of the web app ("12 Oct 2026"), kept free of the wasm import so the account pages can use it too.

const DATE: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'short', year: 'numeric' }

/**
 * A date ("12 Oct 2026").
 * A date-only value (`2026-10-12`, as invoices and credit notes carry) names a
 * calendar day, not an instant: it is formatted in UTC so it never shifts a day
 * for viewers west of UTC. A full timestamp is an instant and shows in local time.
 */
export function formatDocumentDate(iso: string): string {
  if (!iso) return '-'
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso)
  if (dateOnly) {
    const d = new Date(Date.UTC(+dateOnly[1], +dateOnly[2] - 1, +dateOnly[3]))
    if (Number.isNaN(d.getTime())) return iso
    return d.toLocaleDateString('en-GB', { ...DATE, timeZone: 'UTC' })
  }
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleDateString('en-GB', DATE)
}

/** A date with its time ("12 Oct 2026, 14:05"), in local time. */
export function formatDateTime(iso: string): string {
  return new Date(iso).toLocaleString('en-GB', { ...DATE, hour: '2-digit', minute: '2-digit' })
}

/** A clock time ("14:05"). */
export function formatClock(d: Date): string {
  return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
}
