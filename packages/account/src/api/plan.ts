// The calls of the plan page. It reads `/api/v1/account/plan` and `/api/v1/billing/subscription` together and changes nothing.
import type { AccountClient } from '../types'

export type PlanSource = 'none' | 'web' | 'apple' | 'google_play'

export interface StoreBilling {
  product_id?: string | null
  renews?: boolean
  status?: string | null
  expires_at?: string | null
  billing_retry?: boolean
  billing_retry_product_id?: string | null
  billing_retry_since?: string | null
}

/** `GET /api/v1/account/plan`: the plan that counts, and who bills it. */
export interface AccountPlan {
  plan: string
  billing_source?: string | null
  apple?: StoreBilling | null
  google_play?: StoreBilling | null
}

/** `GET /api/v1/billing/subscription`: the dates, the storage and how the plan stands. */
export interface AccountSubscription {
  plan?: string | null
  status?: string | null
  billing_cycle?: string | null
  current_period_end?: string | null
  trial_ends_at?: string | null
  trial_auto_converts?: boolean | null
  trial_storage_cap_bytes?: number | null
  confirm_payment_by?: string | null
  data_deletion_at?: string | null
  quota_bytes?: number | null
  used_bytes?: number | null
  account_state?: string | null
  billing_state?: string | null
  uploads_blocked_at?: string | null
  is_mock?: boolean | null
  past_due_since?: string | null
  cancel_at_period_end?: boolean | null
  lapse_kind?: string | null
  last_trial?: { ended_at?: string | null; charged?: boolean | null } | null
}

/** The plan and its storage as the page shows them. */
export interface PlanView {
  readonly planId: string
  readonly name: string
  readonly source: PlanSource
  readonly hasPlan: boolean
  readonly storageBytes: number | null
  readonly usedBytes: number | null
  readonly period: 'monthly' | 'yearly' | null
  readonly renews: boolean
  readonly endsAt: string | null
  readonly trialEndsAt: string | null
  readonly ended: boolean
  readonly deletesAt: string | null
  readonly addingStopped: boolean
  readonly billingRetry: boolean
  readonly retryingSince: string | null
  readonly status: string | null
  readonly cancelAtPeriodEnd: boolean
  readonly trialAutoConverts: boolean
  readonly confirmPaymentBy: string | null
}

/** The one billing line under the plan: "Renews 24 January 2027", with a second line when files are deleted. */
export interface PeriodLine {
  readonly label: 'Renews' | 'Trial ends' | 'Trial · first charge on' | 'Access until'
  readonly dateIso: string
  readonly extra?: { readonly text: 'Files deleted on'; readonly dateIso: string }
}

const RENEWING = new Set(['active', 'trialing', 'past_due'])

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

function planName(id: string, trialing: boolean, billingRetry: boolean): string {
  if (id === 'free') return 'Free'
  if (id === 'none' || id === '') return billingRetry ? 'On hold' : 'No plan'
  const name = id.replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
  return trialing ? `${name} (trial)` : name
}

/** Both answers in one view. Same reading as the kits: a trial nobody pays for is no plan; a store retry keeps the plan on hold. */
export function planView(billing: AccountPlan, sub: AccountSubscription): PlanView {
  const id = billing.plan || sub.plan || 'none'
  const status = sub.status ?? null
  const trialing = status === 'trialing'
  const confirmPaymentBy = sub.confirm_payment_by ?? null
  const trialAutoConverts = sub.trial_auto_converts === true && confirmPaymentBy === null
  const freeTrial = trialing && sub.trial_auto_converts !== true && numberOrNull(sub.trial_storage_cap_bytes) !== null
  const raw = billing.billing_source ?? null
  const source: PlanSource =
    raw === 'apple' ? 'apple' : raw === 'google_play' ? 'google_play' : raw === null || raw === 'none' ? 'none' : freeTrial ? 'none' : 'web'
  const hasPlan = source !== 'none'
  const bought = source === 'apple' ? billing.apple ?? null : source === 'google_play' ? billing.google_play ?? null : null
  const billingRetry = bought?.billing_retry === true
  const cycle = billingRetry ? null : sub.billing_cycle ?? null
  const period = hasPlan && (cycle === 'monthly' || cycle === 'yearly' || cycle === 'annual') ? (cycle === 'annual' ? 'yearly' : cycle) : null
  const renews = !hasPlan
    ? false
    : bought
      ? bought.renews === true
      : sub.is_mock !== true && status !== null && RENEWING.has(status) && confirmPaymentBy === null
  const endsAt = !hasPlan || billingRetry
    ? null
    : bought?.expires_at ?? (trialing ? sub.trial_ends_at ?? sub.current_period_end ?? null : sub.current_period_end ?? null)
  const trialEndsAt = hasPlan
    ? null
    : trialing
      ? sub.trial_ends_at ?? null
      : sub.lapse_kind === 'trial' && sub.last_trial && sub.last_trial.charged !== true
        ? sub.last_trial.ended_at ?? null
        : null
  const deletesAt = sub.data_deletion_at ?? null
  const cancelAtPeriodEnd =
    hasPlan && (sub.cancel_at_period_end === true || status === 'cancelling' || status === 'cancelled')
  return {
    planId: id,
    name: planName(id, trialing, billingRetry),
    source,
    hasPlan,
    storageBytes: numberOrNull(sub.quota_bytes),
    usedBytes: numberOrNull(sub.used_bytes),
    period,
    renews,
    endsAt,
    trialEndsAt,
    ended: sub.account_state === 'lapsed',
    deletesAt,
    addingStopped: (sub.uploads_blocked_at ?? null) !== null || ['read_only', 'suspended', 'terminated'].includes(sub.billing_state ?? ''),
    billingRetry,
    retryingSince: bought?.billing_retry_since ?? sub.past_due_since ?? null,
    status,
    cancelAtPeriodEnd,
    trialAutoConverts,
    confirmPaymentBy,
  }
}

/** The billing line for a plan, or null when there is nothing to bill. */
export function periodLine(plan: PlanView): PeriodLine | null {
  if (plan.status === 'trialing') {
    const dateIso = plan.trialAutoConverts ? plan.confirmPaymentBy ?? plan.endsAt ?? plan.trialEndsAt : plan.trialEndsAt ?? plan.endsAt
    if (dateIso) {
      const label = plan.trialAutoConverts ? 'Trial · first charge on' : 'Trial ends'
      const line: PeriodLine = { label, dateIso }
      return plan.deletesAt ? { ...line, extra: { text: 'Files deleted on', dateIso: plan.deletesAt } } : line
    }
  }
  if (plan.trialAutoConverts && plan.confirmPaymentBy) {
    return { label: 'Trial · first charge on', dateIso: plan.confirmPaymentBy }
  }
  if (plan.cancelAtPeriodEnd && plan.endsAt) {
    const line: PeriodLine = { label: 'Access until', dateIso: plan.endsAt }
    return plan.deletesAt ? { ...line, extra: { text: 'Files deleted on', dateIso: plan.deletesAt } } : line
  }
  if (plan.renews && plan.endsAt) return { label: 'Renews', dateIso: plan.endsAt }
  if (!plan.hasPlan && plan.trialEndsAt) return { label: 'Trial ends', dateIso: plan.trialEndsAt }
  if (plan.deletesAt && plan.endsAt) {
    return { label: 'Access until', dateIso: plan.endsAt, extra: { text: 'Files deleted on', dateIso: plan.deletesAt } }
  }
  return null
}

export async function getPlan(account: AccountClient): Promise<PlanView> {
  const [billing, sub] = await Promise.all([
    account.json<AccountPlan>('/api/v1/account/plan'),
    account.json<AccountSubscription>('/api/v1/billing/subscription'),
  ])
  return planView(billing, sub)
}

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const

/** A size in decimal steps, as our storage counts: "5 GB", "1.2 GB", "800 MB". */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1000) return `${Math.round(bytes)} B`
  let value = bytes
  let unit = 0
  while (value >= 1000 && unit < UNITS.length - 1) {
    value /= 1000
    unit += 1
  }
  const shown = value >= 100 ? Math.round(value) : Math.round(value * 10) / 10
  return `${shown} ${UNITS[unit]}`
}
