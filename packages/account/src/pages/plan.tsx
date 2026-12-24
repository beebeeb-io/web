// The plan page: the plan, who bills it, the dates and the storage. It reads and changes nothing.
import type { PageProps } from './account-page'
import { LinkRow, Note, NotReady, PageHead, Row, day, useLoaded } from './parts'
import { formatBytes, getPlan, periodLine } from '../api/plan'
import type { PlanView } from '../api/plan'

function sourceText(plan: PlanView): string {
  switch (plan.source) {
    case 'apple':
      return 'Paid through Apple. Change or cancel it in your App Store subscriptions.'
    case 'google_play':
      return 'Paid through Google Play. Change or cancel it in your Google Play subscriptions.'
    case 'web':
      return 'Paid on the web.'
    default:
      return plan.status === 'trialing'
        ? 'A free trial. Nobody is billed for it.'
        : plan.planId === 'free'
          ? 'You are on the free plan.'
          : 'You have no plan right now.'
  }
}

function StorageLine({ plan }: { plan: PlanView }) {
  if (plan.storageBytes === null || plan.storageBytes <= 0) {
    return <span className="text-[13px] text-ink-2">{plan.usedBytes !== null ? `${formatBytes(plan.usedBytes)} used` : 'No storage limit'}</span>
  }
  const used = plan.usedBytes ?? 0
  const share = Math.max(0, Math.min(100, (used / plan.storageBytes) * 100))
  return (
    <div className="flex flex-col gap-2">
      <span className="text-[13px] text-ink">
        {formatBytes(used)} of {formatBytes(plan.storageBytes)} used
      </span>
      <div className="h-1.5 rounded-full bg-paper-3 overflow-hidden" role="presentation">
        <div className="h-full bg-amber-deep rounded-full" style={{ width: `${share}%` }} />
      </div>
    </div>
  )
}

function PlanDetails({ plan }: { plan: PlanView }) {
  const line = periodLine(plan)
  return (
    <div className="flex flex-col">
      <Row label="Plan" hint={sourceText(plan)}>
        <span className="text-[13px] font-medium text-ink">{plan.name}</span>
        {plan.period && (
          <span className="text-[12px] text-ink-3"> · billed {plan.period === 'yearly' ? 'yearly' : 'monthly'}</span>
        )}
      </Row>
      {(line || plan.retryingSince || plan.status === 'past_due') && (
        <Row label="Billing" hint={plan.billingRetry ? 'A payment did not go through and is being tried again.' : undefined}>
          <div className="flex flex-col gap-1 text-[13px] text-ink">
            {line && (
              <span>
                {line.label} <span className="font-medium">{day(line.dateIso)}</span>
              </span>
            )}
            {line?.extra && (
              <span className="text-[12px] text-ink-3">
                {line.extra.text} {day(line.extra.dateIso)}
              </span>
            )}
            {plan.retryingSince && <span className="text-[12px] text-ink-3">Payment retried since {day(plan.retryingSince)}</span>}
            {plan.status === 'past_due' && !plan.retryingSince && <span className="text-[12px] text-ink-3">The last payment is past due.</span>}
          </div>
        </Row>
      )}
      <Row label="Storage" hint="Encrypted files and versions held by this account.">
        <StorageLine plan={plan} />
      </Row>
    </div>
  )
}

function planNotes(plan: PlanView | null): { kind: 'info' | 'error'; text: string }[] {
  if (!plan) return []
  const notes: { kind: 'info' | 'error'; text: string }[] = []
  if (plan.ended) {
    notes.push({
      kind: 'error',
      text: 'Your plan has ended and your account is frozen. You can keep your account, but new files and versions cannot be added.',
    })
  }
  if (plan.addingStopped && !plan.ended) notes.push({ kind: 'error', text: 'New files and versions cannot be added right now.' })
  if (plan.deletesAt) notes.push({ kind: 'error', text: `Your data will be deleted on ${day(plan.deletesAt)} unless the plan is renewed.` })
  if (plan.confirmPaymentBy) {
    notes.push({
      kind: 'error',
      text: `Your bank asks you to confirm your first payment. Do that on the website by ${day(plan.confirmPaymentBy)}, or your trial ends then.`,
    })
  }
  if (plan.status === 'trialing' && !plan.trialAutoConverts && plan.confirmPaymentBy === null) {
    notes.push({ kind: 'info', text: 'This is a free trial that ends by itself. Nothing is charged when it ends.' })
  }
  return notes
}

export function PlanPage({ account, onPage }: PageProps) {
  const { state, again } = useLoaded(() => getPlan(account))
  const plan = state.kind === 'ready' ? state.value : null
  const planUrl = account.server.planUrl
  const notes = planNotes(plan)
  return (
    <>
      <PageHead
        title="Plan and storage"
        text="The plan of this account, how it is billed, and the storage it holds."
        back="home"
        onPage={onPage}
      />
      <NotReady state={state} again={again} rows={3} />
      {plan && (
        <>
          {notes.length > 0 && (
            <div className="px-4 md:px-7 py-4 flex flex-col gap-2.5">
              {notes.map((n, i) => (
                <Note key={i} kind={n.kind}>
                  {n.text}
                </Note>
              ))}
            </div>
          )}
          <PlanDetails plan={plan} />
          {(plan.source === 'web' || plan.source === 'none') && (
            <LinkRow
              icon="link"
              label="Change plan"
              away
              onClick={() => window.open(planUrl, '_blank', 'noopener,noreferrer')}
            />
          )}
        </>
      )}
    </>
  )
}
