/**
 * The last step before the payment page when somebody buys outside the billing page (pricing, the
 * storage prompt), and when somebody adds a payment method during a free trial or free period (the
 * trial banner and the Billing page): the same billing details step the upgrade dialog and
 * /choose-plan use, with what is charged and when. It never talks to the checkout itself; `start`
 * does.
 */
import { useState } from 'react'
import { Icon, type Subscription } from '@beebeeb/shared'
import { useFocusTrap } from '../hooks/use-focus-trap'
import { formatEuros } from '../lib/billing/money'
import { firstChargeDayLabel } from '../lib/first-charge'
import { firstChargeAfterTrial, replacesPaidPlan } from '../lib/pricing-action'
import { BillingInfoStep } from './billing/BillingInfoStep'

interface CheckoutDialogProps {
  /** Names the purchase, like the button that opened it: "Upgrade to Pro". */
  title: string
  planId: string
  planName: string
  cycle: 'monthly' | 'yearly'
  /** Catalogue price for the whole cycle, in euros. */
  price: number
  subscription: Subscription | null
  /** What an applied promo code does to the price, in the server's words. */
  promoSchedule?: string
  /** A payment method for the free period that runs now: its storage is not limited, so nothing starts later. */
  addsPaymentMethod?: boolean
  onClose: () => void
  /** Runs once the billing details are saved. What it throws is shown under the form.
   *  `startNow`: the tick to start the plan right away was shown and set.
   *  `dpaVersion`: the version of the Data Processing Agreement a business ticked. */
  start: (startNow: boolean, dpaVersion?: string) => Promise<void>
}

export function CheckoutDialog({
  title,
  planId,
  planName,
  cycle,
  price,
  subscription,
  promoSchedule,
  addsPaymentMethod = false,
  onClose,
  start,
}: CheckoutDialogProps) {
  const [busy, setBusy] = useState(false)
  const close = () => {
    if (!busy) onClose()
  }
  const focusTrapRef = useFocusTrap<HTMLDivElement>(true, close)
  const unit = cycle === 'yearly' ? 'year' : 'month'
  const trialEnd = firstChargeAfterTrial(subscription)
  const period = addsPaymentMethod ? 'free period' : 'trial'
  const note = [
    promoSchedule ? `With your code: ${promoSchedule.replace(/\.$/, '')}.` : '',
    trialEnd
      ? `First charged on ${firstChargeDayLabel(trialEnd)}, when your ${period} ends, then every ${unit} until you cancel.${addsPaymentMethod ? '' : ' Your full storage starts with that first payment.'}`
      : `Charged today, then every ${unit} until you cancel.`,
    !trialEnd && replacesPaidPlan(subscription)
      ? 'A new period starts today. Time left on your current plan is not credited.'
      : '',
  ].filter(Boolean).join(' ')

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <div className="absolute inset-0 bg-ink/40" onClick={close} />
      <div
        ref={focusTrapRef}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        data-testid="checkout-dialog"
        className="relative w-full max-w-[600px] mx-4 bg-paper border border-line-2 rounded-xl shadow-3 max-h-[90vh] overflow-y-auto"
      >
        <div className="flex items-center gap-2.5 px-[22px] py-3.5 border-b border-line sticky top-0 bg-paper z-10">
          <h3 className="text-base font-bold">{title}</h3>
          <span className="font-mono text-[12px] text-ink-3">
            {formatEuros(price)} / {unit}
          </span>
          <button
            type="button"
            onClick={close}
            disabled={busy}
            aria-label="Close"
            className="ml-auto text-ink-3 hover:text-ink transition-colors disabled:opacity-40"
          >
            <Icon name="x" size={16} />
          </button>
        </div>
        <div className="p-[22px]">
          <BillingInfoStep
            planId={planId}
            planName={planName}
            cycle={cycle}
            netCentsFallback={Math.round(price * 100)}
            onProceed={(_profile, startNow, dpaVersion) => start(startNow, dpaVersion)}
            onBusy={setBusy}
            onBack={close}
            proceedLabel={trialEnd ? 'Confirm your card' : undefined}
            takesDpa={!addsPaymentMethod}
            summaryNote={note}
            footnote={
              trialEnd
                ? `Next: confirm your card at Mollie. Nothing is charged today. Paying with iDEAL is possible when your ${period} has ended.`
                : 'Next: choose your payment method at Mollie.'
            }
          />
        </div>
      </div>
    </div>
  )
}
