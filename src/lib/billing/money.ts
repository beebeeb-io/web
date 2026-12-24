/**
 * Money as text, for every billing surface: "€10.99", and "-€19.51" for money going back.
 *
 * Amounts travel as integer cents; this module is the only place that turns them into text,
 * so one rounding or sign rule holds everywhere. A missing (non-finite) amount reads as zero,
 * never as "NaN".
 */

/** Signed amount from cents. Another currency than the euro keeps its code: "USD 12.00". */
export function formatMoneyCents(cents: number, currency = 'EUR'): string {
  const safe = Number.isFinite(cents) ? cents : 0
  const cur = (currency || 'EUR').toUpperCase()
  const abs = (Math.abs(safe) / 100).toFixed(2)
  const sign = safe < 0 ? '-' : ''
  return cur === 'EUR' ? `${sign}€${abs}` : `${sign}${cur} ${abs}`
}

/** The same text for a catalog price, which arrives in whole euros (10.99). */
export function formatEuros(euros: number): string {
  return formatMoneyCents(Math.round(euros * 100))
}
