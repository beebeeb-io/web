/**
 * What a change of the extra storage does, and the words for it.
 *
 * Lowering takes effect at the renewal: nothing is charged, the storage stays until that date, and
 * going back up to the present amount before then is free. Only raising above the present amount is a
 * purchase. An older server sends no `pending_extra_storage_tb` and lowers at once; that server keeps
 * its own wording ('lower_now').
 */
import { ApiError } from '@beebeeb/shared'
import { formatSize } from './format'
import { formatMoneyCents } from './billing/money'

const TB = 1_000_000_000_000

/** The scheduled lowering, as `/billing/subscription`, `/billing/addons` and `/account/plan` carry it. */
export interface PendingStorageFields {
  /** null = nothing scheduled; absent = an older server. */
  pending_extra_storage_tb?: number | null
  /** RFC3339, the renewal date. */
  pending_storage_effective_at?: string | null
  /** The full recurring total per billing cycle from that date, for this buyer's VAT. */
  pending_storage_amount_cents?: number | null
}

export type StorageChange =
  | 'none'
  | 'buy'
  | 'schedule'
  | 'replace'
  | 'take_back'
  /** Older server: the lowering takes effect at once. */
  | 'lower_now'

export function storageChange(input: {
  currentTB: number
  pendingTB: number | null
  requestedTB: number
  /** The server schedules a lowering for the renewal. */
  schedules: boolean
}): StorageChange {
  const { currentTB, pendingTB, requestedTB, schedules } = input
  if (requestedTB > currentTB) return 'buy'
  if (requestedTB === currentTB) return pendingTB !== null ? 'take_back' : 'none'
  if (!schedules) return 'lower_now'
  if (pendingTB === null) return 'schedule'
  return pendingTB === requestedTB ? 'none' : 'replace'
}

/** The same question for a preview the server answered: its `is_upgrade` decides what is a purchase. */
export function previewedStorageChange(
  preview: { is_upgrade: boolean; extra_storage_tb: number; effective_date?: string | null },
  state: { currentTB: number; pendingTB: number | null; schedules: boolean },
): Exclude<StorageChange, 'none'> {
  if (preview.is_upgrade) return 'buy'
  const schedules = state.schedules || Boolean(preview.effective_date)
  const change = storageChange({ ...state, schedules, requestedTB: preview.extra_storage_tb })
  if (change === 'buy' || change === 'none') return schedules ? 'schedule' : 'lower_now'
  return change
}

/** The total storage now and with another amount of extra storage, from the server's present total. */
export function storageTotals(input: {
  currentTotalBytes: number
  baseTB: number
  currentTB: number
  requestedTB: number
}): { nowBytes: number; thenBytes: number } {
  const { currentTotalBytes, baseTB, currentTB, requestedTB } = input
  const partsNow = (baseTB + currentTB) * TB
  // A total below its own parts is a trial cap or an answer that has not caught up.
  const nowBytes = currentTotalBytes >= partsNow - TB / 1000 ? currentTotalBytes : partsNow
  return { nowBytes, thenBytes: nowBytes + (requestedTB - currentTB) * TB }
}

/** A lowering that waits for the renewal, ready to draw. */
export interface WaitingStorage {
  pendingTB: number
  effectiveAt: string | null
  amountCents: number | null
  nowBytes: number
  thenBytes: number
}

export function waitingStorage(input: {
  pending: PendingStorageFields | null | undefined
  currentTB: number
  baseTB: number
  currentTotalBytes: number
  /** The date to show when the server left it out. */
  renewalAt: string | null
}): WaitingStorage | null {
  const pendingTB = input.pending?.pending_extra_storage_tb
  if (typeof pendingTB !== 'number' || pendingTB >= input.currentTB) return null
  return {
    pendingTB,
    effectiveAt: input.pending?.pending_storage_effective_at ?? input.renewalAt,
    amountCents: input.pending?.pending_storage_amount_cents ?? null,
    ...storageTotals({ ...input, requestedTB: pendingTB }),
  }
}

/** "€20.98 / month" */
export function storagePriceLabel(cents: number, yearly: boolean): string {
  return `${formatMoneyCents(cents)} / ${yearly ? 'year' : 'month'}`
}

/** "4 TB stays until 1 Feb 2027, then 2 TB for €20.98 / month" */
export function loweringLine(input: {
  nowBytes: number
  thenBytes: number
  /** An already formatted date, or null for "your next renewal". */
  dateLabel: string | null
  priceLabel: string | null
}): string {
  const price = input.priceLabel ? ` for ${input.priceLabel}` : ''
  return `${formatSize(input.nowBytes)} stays until ${input.dateLabel ?? 'your next renewal'}, then ${formatSize(input.thenBytes)}${price}`
}

/** The refusal of a lowering below what is stored now, or null for any other error. */
export function loweringBlockedCopy(err: unknown): string | null {
  if (!(err instanceof ApiError) || err.code !== 'downgrade_blocked_over_quota') return null
  const over = err.details?.bytes_over
  return typeof over === 'number' && over > 0
    ? `You store more than that. Free up ${formatSize(over)} first, then lower your storage.`
    : 'You store more than that. Free up space first, then lower your storage.'
}
