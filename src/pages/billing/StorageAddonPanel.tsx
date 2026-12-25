/**
 * The storage add-on panel: the slider, the live price, and the update and reset actions.
 *
 * The "Manage storage" slider of the change view: the range input, the live
 * price, the below-usage warning and the Update/Reset actions. Moved verbatim
 * out of the page (task W run 5).
 *
 * Must not: own state or call the API.
 */

import { BBButton, Icon } from '@beebeeb/shared'
import { formatSize } from '../../lib/format'
import { formatMoneyCents } from '../../lib/billing/money'
import { formatDate } from './upgrade-plans'
import { useBillingModel } from './model-context'

export function StorageAddonPanel() {
  const {
    navigate,
    noCardTrial,
    givenPlan,
    purchase,
    sub,
    sliderTB,
    setPickedTB,
    addonSaving,
    addonPreviewLoading,
    addonPending,
    effectivePlan,
    meta,
    usedBytes,
    canAddStorage,
    maxExtraTB,
    currentExtraTB,
    currentTotalStorageBytes,
    currentAllocation,
    sliderChanged,
    sliderChange,
    waitingStorage,
    addonPerTbCents,
    billingInterval,
    storageBlocked,
    storageNowBytes: nowBytes,
    sliderTotalBytes: thenBytes,
    currentCostCents,
    newCostCents,
    sliderMin,
    lowestTB,
    wouldReduceBelowUsage,
    handlePreviewStorageAddon,
  } = useBillingModel()
  // The left end of the slider: what remains without the extra storage above its lower limit.
  const TB = 1_000_000_000_000
  const lowestBytes = nowBytes - (currentExtraTB - sliderMin) * TB
  const filledPercent = maxExtraTB > sliderMin ? ((sliderTB - sliderMin) / (maxExtraTB - sliderMin)) * 100 : 0
  const renewalAt = waitingStorage?.effectiveAt ?? sub?.current_period_end ?? null
  const renewalLabel = renewalAt ? formatDate(renewalAt) : 'your next renewal'
  return (
    <>
        {/* ── Manage Storage slider ───────────────────── */}
        {canAddStorage && effectivePlan !== 'free' && !noCardTrial && !givenPlan && purchase === 'open' && (
          <div className="border border-line rounded-xl overflow-hidden bg-paper">
            <div className="px-5 py-4 border-b border-line">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-ink-4 mb-1">
                Manage storage
              </div>
              <div className="text-sm text-ink-2">
                Add or lower the extra encrypted storage on your {meta.label} plan.
              </div>
            </div>
            <div className="px-5 py-5 space-y-5">
              {/* Current allocation */}
              <div className="flex items-baseline justify-between">
                <span className="text-[13px] text-ink-2">Current total</span>
                <span className="font-mono text-sm font-semibold text-ink">
                  {formatSize(currentTotalStorageBytes)}
                  {/* Task 1706 review #132-B — the parenthetical must reconcile
                      with the displayed total: a bonus-inclusive server total is
                      larger than base+extra, so the unexplained remainder is
                      rendered as a neutral "additional storage" term (no web
                      payload exposes a bonus-specific field), and when the parts
                      exceed the total the parenthetical is omitted instead of
                      contradicting the number next to it. */}
                  {currentAllocation.show && (
                    <span className="text-ink-3 font-normal ml-1.5">
                      ({formatSize(currentAllocation.baseBytes)} base
                      {currentAllocation.extraBytes != null && ` + ${formatSize(currentAllocation.extraBytes)} extra`}
                      {currentAllocation.remainderBytes != null &&
                        ` + ${formatSize(currentAllocation.remainderBytes)} additional storage`}
                      )
                    </span>
                  )}
                </span>
              </div>

              {/* The notice with its "Keep" button is in the current plan card above. */}
              {waitingStorage && !storageBlocked && !addonPending && (
                <p className="text-[12px] text-ink-3">
                  From {renewalLabel} you have {formatSize(waitingStorage.thenBytes)}.
                </p>
              )}

              {/* The server refuses every change in this state: say why instead of a slider. */}
              {storageBlocked && (
                <p className="text-[13px] text-ink-2" data-testid="storage-blocked">{storageBlocked}</p>
              )}

              {!storageBlocked && (<>
              {/* Slider */}
              <div>
                <div className="flex items-baseline justify-between mb-2">
                  <span className="text-[12px] text-ink-3">Total storage</span>
                  <span className="font-mono text-sm font-bold text-ink">
                    {formatSize(thenBytes)}
                  </span>
                </div>
                <input
                  type="range"
                  min={sliderMin}
                  max={maxExtraTB}
                  step={1}
                  aria-label="Total storage"
                  aria-valuetext={formatSize(thenBytes)}
                  value={sliderTB}
                  onChange={(e) => setPickedTB(Number(e.target.value))}
                  className="w-full h-2 rounded-full appearance-none cursor-pointer bg-paper-3 accent-amber"
                  style={{
                    background: `linear-gradient(to right, oklch(0.82 0.17 84) 0%, oklch(0.82 0.17 84) ${filledPercent}%, var(--color-paper-3) ${filledPercent}%, var(--color-paper-3) 100%)`,
                  }}
                />
                <div className="flex justify-between text-[10px] text-ink-4 font-mono mt-1">
                  <span>{formatSize(lowestBytes)}</span>
                  <span>{formatSize(nowBytes + (maxExtraTB - currentExtraTB) * TB)}</span>
                </div>
                {sliderMin > 0 && sliderMin === lowestTB && (
                  <div className="text-[11px] text-ink-3 mt-1">
                    You're using {formatSize(usedBytes)}. Delete files to go below {formatSize(lowestBytes)}.
                  </div>
                )}
              </div>

              {/* Live price preview */}
              {sliderChanged && (
                <div className="rounded-lg bg-paper-2 border border-line px-4 py-3">
                  <div className="flex items-baseline justify-between">
                    <span className="text-[12px] text-ink-2">{billingInterval === 'year' ? 'Yearly price' : 'Monthly price'}</span>
                    <div className="text-right">
                      {sliderTB !== currentExtraTB && (
                        <span className="font-mono text-[13px] text-ink-3 line-through mr-2">
                          {formatMoneyCents(currentCostCents)} / {billingInterval}
                        </span>
                      )}
                      <span className="font-mono text-[15px] font-bold text-ink">
                        {formatMoneyCents(newCostCents)} / {billingInterval}
                      </span>
                    </div>
                  </div>
                  {sliderTB > currentExtraTB && (
                    <div className="text-[11px] text-ink-3 mt-1 font-mono">
                      +{sliderTB - currentExtraTB} TB x {formatMoneyCents(addonPerTbCents)} per TB / {billingInterval}
                    </div>
                  )}
                  {sliderChange === 'lower_now' && (
                    <div className="text-[11px] text-ink-3 mt-1 font-mono">
                      -{currentExtraTB - sliderTB} TB removed
                    </div>
                  )}
                  {(sliderChange === 'schedule' || sliderChange === 'replace') && (
                    <div className="text-[11px] text-ink-3 mt-1">
                      Nothing is charged now. You keep {formatSize(nowBytes)} until {renewalLabel}, then you have {formatSize(thenBytes)}.
                    </div>
                  )}
                  {sliderChange === 'take_back' && (
                    <div className="text-[11px] text-ink-3 mt-1">
                      You keep {formatSize(nowBytes)}. Nothing is charged for this.
                    </div>
                  )}
                </div>
              )}

              {/* Warning if reducing below usage */}
              {wouldReduceBelowUsage && sliderChanged && (
                <div className="flex items-center gap-2.5 px-3.5 py-2.5 bg-red/10 border border-red/20 rounded-lg">
                  <Icon name="shield" size={13} className="text-red-text shrink-0" />
                  <div className="flex-1">
                    <span className="text-[12px] text-red-text leading-snug">
                      You are using {formatSize(usedBytes)} — reducing to {formatSize(thenBytes)} would exceed your new quota. Delete or move files first.
                    </span>
                    <div className="mt-1">
                      <button className="text-[11px] underline text-ink-3 hover:text-ink" onClick={() => navigate('/?sort=size&order=desc')}>
                        Review files by size
                      </button>
                    </div>
                  </div>
                </div>
              )}

              </>)}

              {/* Deferred SEPA upgrade pending (task 0941) — the mandate was charged
                  but the grant settles in a few days. Honest "pending" state until
                  the webhook confirms. */}
              {addonPending && (
                <div className="flex items-start gap-2.5 px-3.5 py-2.5 bg-amber-bg/40 border border-amber/30 rounded-lg">
                  <Icon name="clock" size={13} className="text-amber-deep shrink-0 mt-0.5" />
                  <span className="text-[12px] text-ink-2 leading-snug">
                    Storage upgrade pending — your SEPA mandate is being charged. The
                    extra storage activates in a few days, once the payment settles.
                  </span>
                </div>
              )}

              {/* Action */}
              {!storageBlocked && (<div className="flex items-center gap-3">
                <BBButton
                  variant="amber"
                  size="md"
                  onClick={() => void handlePreviewStorageAddon()}
                  disabled={!sliderChanged || addonSaving || addonPreviewLoading || wouldReduceBelowUsage}
                >
                  {addonPreviewLoading ? 'Loading preview...' : addonSaving ? 'Updating...' : 'Update storage'}
                </BBButton>
                {sliderChanged && (
                  <button
                    className="text-[12px] text-ink-3 hover:text-ink transition-colors"
                    onClick={() => setPickedTB(null)}
                  >
                    Reset
                  </button>
                )}
              </div>)}
            </div>
          </div>
        )}
    </>
  )
}
