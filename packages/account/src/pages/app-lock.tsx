// App lock: how long this browser stays unlocked, and locking it now. Not for an app that keeps no key in the browser.
import { useSyncExternalStore, useState } from 'react'
import { BBButton } from '@beebeeb/shared'
import type { StayUnlocked } from '../types'
import { PageHead, Row, Note, errorText } from './parts'
import type { PageProps } from './account-page'

// The same four choices as Drive's settings: every refresh, 15 minutes, 30 minutes, 1 hour.
const CHOICES: readonly { readonly label: string; readonly value: StayUnlocked }[] = [
  { label: 'Every refresh', value: 0 },
  { label: '15 minutes', value: 15 },
  { label: '30 minutes', value: 30 },
  { label: '1 hour', value: 60 },
]

export function choiceLabel(value: StayUnlocked): string {
  return CHOICES.find((c) => c.value === value)?.label ?? CHOICES[0].label
}

export function AppLockPage({ account, onPage }: PageProps) {
  const stay = useSyncExternalStore(
    (listener) => account.subscribe(listener),
    () => account.stayUnlocked,
  )
  const [saving, setSaving] = useState<StayUnlocked | null>(null)
  const [locking, setLocking] = useState(false)
  const [stayNotice, setStayNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  const [lockError, setLockError] = useState<string | null>(null)

  if (account.product.keys === 'none') {
    return (
      <>
        <PageHead title="App lock" back="sign-in-and-security" onPage={onPage} />
        <div className="px-4 md:px-7 py-5 max-w-[620px]">
          <Note>This app keeps no key in the browser, so there is nothing here to lock or unlock.</Note>
        </div>
      </>
    )
  }

  const choose = async (next: StayUnlocked) => {
    if (saving !== null) return
    setStayNotice(null)
    setSaving(next)
    try {
      await account.setStayUnlocked(next)
      setStayNotice({
        kind: 'ok',
        text:
          next === 0
            ? 'Saved. From the next refresh, this browser asks you to sign in again.'
            : `Saved. This browser stays unlocked for up to ${choiceLabel(next)}.`,
      })
    } catch (e) {
      setStayNotice({ kind: 'error', text: errorText(e) })
    } finally {
      setSaving(null)
    }
  }

  const lock = async () => {
    if (locking) return
    setLockError(null)
    setLocking(true)
    try {
      await account.lock()
    } catch (e) {
      setLockError(errorText(e))
    } finally {
      setLocking(false)
    }
  }

  return (
    <>
      <PageHead title="App lock" back="sign-in-and-security" onPage={onPage} text="How long this browser stays unlocked, and locking it now." />
      <Row
        label="Stay unlocked"
        hint="How long you can stay idle before this browser asks you to unlock again. Any activity resets the clock — up to 60 minutes."
      >
        <div className="flex flex-col gap-2 max-w-[460px]">
          <div className="flex items-center gap-3">
            <select
              aria-label="Stay unlocked"
              value={stay}
              onChange={(e) => void choose(Number(e.target.value) as StayUnlocked)}
              disabled={saving !== null || locking}
              className="rounded-md border border-line bg-paper px-3 py-2 text-[13px] text-ink font-sans focus:outline-none focus:ring-2 focus:ring-amber/30 focus:border-amber cursor-pointer disabled:opacity-60"
            >
              {CHOICES.map((c) => (
                <option key={c.value} value={c.value}>{c.label}</option>
              ))}
            </select>
            {saving !== null && <span className="text-[12px] text-ink-3">Saving…</span>}
          </div>
          {stayNotice !== null && stayNotice.kind === 'ok' && <p className="text-[12px] text-green-text">{stayNotice.text}</p>}
          {stayNotice !== null && stayNotice.kind === 'error' && <p role="alert" className="text-xs text-red-text">{stayNotice.text}</p>}
        </div>
      </Row>
      <Row
        label="Lock now"
        hint="Takes the keys out of this browser in every tab of the app. Your session stays; signing in brings them back."
      >
        <div className="flex flex-col items-start gap-2">
          <BBButton
            type="button"
            variant="default"
            onClick={() => void lock()}
            disabled={locking || saving !== null}
          >
            {locking ? 'Locking…' : 'Lock now'}
          </BBButton>
          {lockError !== null && <p role="alert" className="text-xs text-red-text">{lockError}</p>}
        </div>
      </Row>
    </>
  )
}
