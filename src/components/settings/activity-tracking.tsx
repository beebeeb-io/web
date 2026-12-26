// The activity-tracking preference block in settings.
import { useState, useCallback } from 'react'
import { ApiError, BBButton, BBToggle, Icon } from '@beebeeb/shared'
import { SettingsRow } from '../settings-shell'
import { StepUpAuth } from '../step-up-auth'
import { useToast } from '../toast'
import { getTrackingPreference, setTrackingPreference, type TrackingPreference } from '../../lib/api'
import { forgetKnown, known, knownEpoch, remember, useKnown } from '../../lib/account-known'
import {
  EXPLAINED,
  STATE_OFF,
  STATE_ON,
  TURN_OFF_AGAIN,
  TURN_OFF_BUTTON,
  TURN_OFF_CONFIRM,
  TURN_OFF_TEXT,
  TURN_OFF_TITLE,
  TURN_OFF_WARNING,
  TURNED_ON,
} from '../../lib/activity-words'

const TRACKING_KEY = 'tracking'

/** The switch stands at `on`. The sign-ins and the activity list follow it, so they are read again. */
function keepTracking(epoch: unknown, on: boolean) {
  remember(epoch, TRACKING_KEY, {
    opted_in_at: null,
    opted_out_at: null,
    ...known<TrackingPreference>(TRACKING_KEY),
    tracking_opted_in: on,
  })
  forgetKnown('sign-ins')
  forgetKnown('my-activity')
}

/** Account-level activity consent lives in Privacy & data. */
export function ActivityTrackingSettings() {
  const { showToast } = useToast()
  const { value, loading: trackingLoading } = useKnown(TRACKING_KEY, getTrackingPreference)
  const trackingOptedIn = value?.tracking_opted_in ?? false
  const [trackingConfirmOff, setTrackingConfirmOff] = useState(false)
  const [stepUpText, setStepUpText] = useState<string | null>(null)
  const [trackingExplainerOn, setTrackingExplainerOn] = useState(false)
  const [trackingSaving, setTrackingSaving] = useState(false)
  /** A save failed and the server could not say how it stands. */
  const [unsure, setUnsure] = useState(false)
  const trackingError = unsure || (value === undefined && !trackingLoading)

  /** Only an answer ends the error: a request that fails again leaves it. */
  const tryAgain = useCallback(async () => {
    const epoch = knownEpoch()
    const now = await getTrackingPreference().catch(() => null)
    if (!now) return
    remember(epoch, TRACKING_KEY, now)
    setUnsure(false)
  }, [])

  const handleTrackingToggle = useCallback((newValue: boolean) => {
    if (!newValue) {
      setTrackingConfirmOff(true)
    } else {
      const epoch = knownEpoch()
      setTrackingExplainerOn(true)
      keepTracking(epoch, true)
      setTrackingSaving(true)
      setTrackingPreference(true)
        .catch(async () => {
          // The answer can be lost after it was saved, so the server says how it stands.
          const now = await getTrackingPreference().catch(() => null)
          if (now?.tracking_opted_in) return
          keepTracking(epoch, false)
          if (!now) return setUnsure(true)
          showToast({ icon: 'x', title: 'Failed to save tracking preference', danger: true })
        })
        .finally(() => setTrackingSaving(false))
    }
  }, [showToast])

  const handleTrackingConfirmOff = useCallback(() => {
    setTrackingConfirmOff(false)
    setStepUpText(TURN_OFF_CONFIRM)
  }, [])

  const turnOff = useCallback(async (token: string) => {
    const epoch = knownEpoch()
    setStepUpText(null)
    keepTracking(epoch, false)
    setTrackingSaving(true)
    try {
      await setTrackingPreference(false, token)
    } catch (err) {
      // A call can be repeated after a lost answer, so the server says how it stands: it may be off already.
      const now = await getTrackingPreference().catch(() => null)
      if (now?.tracking_opted_in === false) return
      keepTracking(epoch, true)
      if (!now) setUnsure(true)
      else if (err instanceof ApiError && err.code === 'confirmation_required') {
        setStepUpText(TURN_OFF_AGAIN)
      } else {
        showToast({ icon: 'x', title: 'Failed to save tracking preference', danger: true })
      }
    } finally {
      setTrackingSaving(false)
    }
  }, [showToast])

  return (
    <>
      {trackingConfirmOff && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-ink/30"
          onClick={(e) => { if (e.target === e.currentTarget) setTrackingConfirmOff(false) }}
        >
          <div className="w-full max-w-[440px] bg-paper border border-line-2 rounded-xl shadow-3 overflow-hidden mx-4">
            <div className="px-5 py-4 border-b border-line">
              <h3 className="text-[15px] font-semibold text-ink">{TURN_OFF_TITLE}</h3>
            </div>
            <div className="px-5 py-4">
              <p className="text-[13px] text-ink-2 leading-relaxed mb-4">
                {TURN_OFF_TEXT}
              </p>
              <div className="flex items-center gap-2 p-3 rounded-md bg-paper-2 border border-line mb-5">
                <Icon name="shield" size={13} className="text-ink-3 shrink-0" />
                <p className="text-[11.5px] text-ink-3 leading-relaxed">
                  {TURN_OFF_WARNING}
                </p>
              </div>
              <div className="flex gap-2">
                <BBButton
                  variant="danger"
                  size="md"
                  onClick={handleTrackingConfirmOff}
                  className="flex-1 justify-center"
                >
                  {TURN_OFF_BUTTON}
                </BBButton>
                <BBButton
                  variant="ghost"
                  size="md"
                  onClick={() => setTrackingConfirmOff(false)}
                >
                  Cancel
                </BBButton>
              </div>
            </div>
          </div>
        </div>
      )}

      <SettingsRow
        label="Activity tracking"
        hint="Sign-ins and file activity. Helps us provide support and detect suspicious access. Default: off."
      >
        <div className="flex flex-col gap-3 max-w-[460px]">
          {trackingError ? (
            <div role="alert" className="flex flex-col items-start gap-2">
              <p className="text-[13px] text-ink-2">Could not load activity tracking.</p>
              <BBButton variant="ghost" size="sm" onClick={() => void tryAgain()}>Try again</BBButton>
            </div>
          ) : trackingLoading ? (
            <div className="h-8 flex items-center">
              <span className="w-3.5 h-3.5 border-2 border-line-2 border-t-ink-3 rounded-full animate-spin" />
            </div>
          ) : (
            <>
              <div className="flex items-center gap-2.5">
                <BBToggle aria-label="Activity tracking" on={trackingOptedIn} onChange={handleTrackingToggle} disabled={trackingSaving} />
                <span className="text-[12.5px] text-ink-3">
                  {trackingOptedIn ? STATE_ON : STATE_OFF}
                </span>
              </div>

              {trackingOptedIn && trackingExplainerOn && (
                <div className="flex items-start gap-2.5 p-3 rounded-md bg-amber-bg border border-amber/20">
                  <Icon name="shield" size={13} className="text-amber-deep shrink-0 mt-0.5" />
                  <div className="min-w-0">
                    <p className="text-[12px] text-ink-2 leading-relaxed">
                      {TURNED_ON}
                    </p>
                    <button
                      className="text-[11px] text-amber-deep hover:underline mt-1"
                      onClick={() => setTrackingExplainerOn(false)}
                    >
                      Got it
                    </button>
                  </div>
                </div>
              )}

              <p className="text-[11px] text-ink-3 leading-relaxed">
                {EXPLAINED}
              </p>
            </>
          )}
        </div>
      </SettingsRow>

      <StepUpAuth
        open={stepUpText !== null}
        description={stepUpText ?? undefined}
        submitLabel="Turn off"
        onConfirmed={(token) => void turnOff(token)}
        onClose={() => setStepUpText(null)}
      />
    </>
  )
}
