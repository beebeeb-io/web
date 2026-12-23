// The activity-tracking preference block in settings.
import { useState, useEffect, useCallback } from 'react'
import { BBButton, BBToggle, Icon } from '@beebeeb/shared'
import { SettingsRow } from '../settings-shell'
import { useToast } from '../toast'
import { getTrackingPreference, setTrackingPreference } from '../../lib/api'

/** Account-level activity consent lives in Privacy & data. */
export function ActivityTrackingSettings() {
  const { showToast } = useToast()
  const [trackingOptedIn, setTrackingOptedIn] = useState(false)
  const [trackingLoading, setTrackingLoading] = useState(true)
  const [trackingConfirmOff, setTrackingConfirmOff] = useState(false)
  const [trackingExplainerOn, setTrackingExplainerOn] = useState(false)
  const [trackingSaving, setTrackingSaving] = useState(false)
  const [trackingError, setTrackingError] = useState(false)
  const [loadAttempt, setLoadAttempt] = useState(0)

  useEffect(() => {
    let active = true
    setTrackingLoading(true)
    setTrackingError(false)
    getTrackingPreference()
      .then((preference) => { if (active) setTrackingOptedIn(preference.tracking_opted_in) })
      .catch(() => { if (active) setTrackingError(true) })
      .finally(() => { if (active) setTrackingLoading(false) })
    return () => { active = false }
  }, [loadAttempt])

  const handleTrackingToggle = useCallback((newValue: boolean) => {
    if (!newValue) {
      setTrackingConfirmOff(true)
    } else {
      setTrackingExplainerOn(true)
      setTrackingOptedIn(true)
      setTrackingSaving(true)
      setTrackingPreference(true)
        .then(() => { /* saved */ })
        .catch(() => {
          setTrackingOptedIn(false)
          showToast({ icon: 'x', title: 'Failed to save tracking preference', danger: true })
        })
        .finally(() => setTrackingSaving(false))
    }
  }, [showToast])

  const handleTrackingConfirmOff = useCallback(() => {
    setTrackingConfirmOff(false)
    setTrackingOptedIn(false)
    setTrackingSaving(true)
    setTrackingPreference(false)
      .catch(() => {
        setTrackingOptedIn(true)
        showToast({ icon: 'x', title: 'Failed to save tracking preference', danger: true })
      })
      .finally(() => setTrackingSaving(false))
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
              <h3 className="text-[15px] font-semibold text-ink">Disable activity tracking?</h3>
            </div>
            <div className="px-5 py-4">
              <p className="text-[13px] text-ink-2 leading-relaxed mb-4">
                We stop recording your sign-ins and file actions now, and delete what was recorded within 30 days. While tracking is off, we can't notice unusual downloads from your account. What we still keep is listed under the setting.
              </p>
              <div className="flex items-center gap-2 p-3 rounded-md bg-paper-2 border border-line mb-5">
                <Icon name="shield" size={13} className="text-ink-3 shrink-0" />
                <p className="text-[11.5px] text-ink-3 leading-relaxed">
                  Deletion is irreversible. This is your right under GDPR Article 17.
                </p>
              </div>
              <div className="flex gap-2">
                <BBButton
                  variant="danger"
                  size="md"
                  onClick={handleTrackingConfirmOff}
                  className="flex-1 justify-center"
                >
                  Disable and delete data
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
              <BBButton variant="ghost" size="sm" onClick={() => setLoadAttempt((attempt) => attempt + 1)}>Try again</BBButton>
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
                  {trackingOptedIn ? 'On — sign-ins and file actions are recorded' : 'Off — sign-ins and file actions are not recorded (exceptions below)'}
                </span>
              </div>

              {trackingExplainerOn && (
                <div className="flex items-start gap-2.5 p-3 rounded-md bg-amber-bg border border-amber/20">
                  <Icon name="shield" size={13} className="text-amber-deep shrink-0 mt-0.5" />
                  <div className="min-w-0">
                    <p className="text-[12px] text-ink-2 leading-relaxed">
                      We now record your sign-ins and account changes (with a shortened IP address and your device) and what you do with files: uploads, downloads, shares and deletes. You can turn this off at any time.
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

              <div className="text-[11.5px] text-ink-3 leading-relaxed flex flex-col gap-1.5">
                <p>When on, we record sign-ins and what was done with your files, not what is in them. We cannot read them.</p>
                <p>
                  With tracking off, we don't record sign-ins or file actions, apart from what is listed below. What was
                  recorded before is deleted within 30 days. We also can't notice unusual downloads from your account.
                </p>
                <p>Still kept with tracking off:</p>
                <ul className="list-disc pl-4">
                  <li>The sync list that keeps your devices the same: what was done to which file. After 30 days it loses its time and device.</li>
                  <li>The devices you are signed in on, and when each was last used.</li>
                  <li>Your files and versions: when each was added and with which app.</li>
                  <li>What you share and with whom, and how often a link was opened. Notices about sharing go after 30 days.</li>
                  <li>Finished uploads, for 30 days.</li>
                  <li>Payments, support messages, and a list of the other emails we sent you.</li>
                  <li>A team's own log.</li>
                  <li>The proof that you asked for a deletion or an export, and abuse reports.</li>
                  <li>One "last used" time per passkey, token, link and webhook.</li>
                  <li>Errors in our server log, for 30 days. They can name your account.</li>
                </ul>
              </div>
            </>
          )}
        </div>
      </SettingsRow>

    </>
  )
}
