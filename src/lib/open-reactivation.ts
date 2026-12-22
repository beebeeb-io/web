/**
 * The payment `POST /billing/reactivate` asked for earlier, as long as it can still be paid or is
 * paid but not processed yet. The server does not recognise that payment when a checkout is started
 * for the same plan, so whoever starts a new payment asks here first.
 */
import { ApiError } from '@beebeeb/shared'
import type { Subscription } from '@beebeeb/shared'
import { getPaymentStatus } from './api-payments'
import {
  clearPendingCheckout,
  getPendingCheckout,
  isAbandonedReactivation,
  wasReactivationApplied,
} from './pending-checkout'

export interface OpenReactivation {
  paymentId: string
  /** Where to pay it. Absent when the payment is already being processed: wait, do not pay again. */
  url?: string
}

/** Null when no earlier reactivation payment stands in the way of a new one. */
export async function findOpenReactivation(
  sub: Subscription | null | undefined,
): Promise<OpenReactivation | null> {
  const pending = getPendingCheckout()
  if (!pending?.paymentId || !isAbandonedReactivation(pending, sub)) return null
  let status: string
  try {
    status = (await getPaymentStatus(pending.paymentId)).status
  } catch (err) {
    // The server does not know this payment for this account, so there is nothing to wait for.
    if (err instanceof ApiError && err.status === 404) return null
    throw err
  }
  if (status === 'canceled' || status === 'failed' || status === 'expired') return null
  if (status === 'paid' && wasReactivationApplied(pending, sub)) {
    clearPendingCheckout()
    return null
  }
  return { paymentId: pending.paymentId, url: status === 'open' ? pending.url : undefined }
}
