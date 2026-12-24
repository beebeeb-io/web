// /device: a signed-in person types the code a new device is showing (AS-06 to AS-09d), reviews the
// request, and approves it. 12 characters for an app or a browser (only 4 are sent; the other 8 key
// the exchange), 8 for a Station. A code in any link is ignored: only typing counts.
import { type FormEvent, useEffect, useState } from 'react'
import { WasmApproval } from 'beebeeb-wasm-account'
import { BBButton, BBInput } from '@beebeeb/shared'
import { AuthShellFrame as AuthShell } from '../../components/auth-shell-frame'
import { IGNORED_CODE_NOTICE, useVisit, withClient } from '../return'
import { useApprover, type Approver } from './approver'
import { Notice, TextAction } from './card'
import { SignInGate } from './gate'
import { groupCode, lookupFailure } from './flow'
import { ResultCard, ReviewCard, StationCard } from './review'
import { SignInFlow } from './sign-in'
import type { AuthUser } from '@beebeeb/shared'

/** Wrong codes allowed per person per 10 minutes (I4); the server counts, this only tells. */
const TRIES = 5

export function Device() {
  return <SignInGate>{(user) => <DeviceFlow user={user} />}</SignInGate>
}

function DeviceFlow({ user }: { user: AuthUser }) {
  const ap = useApprover()
  const visit = useVisit()
  const [code, setCode] = useState('')
  const [wrong, setWrong] = useState(0)
  const [problem, setProblem] = useState<string | null>(null)
  const [blockedMinutes, setBlockedMinutes] = useState<number | null>(null)
  const s = ap.state

  // A lookup that failed at the code: tell, count, and show the entry again.
  useEffect(() => {
    if (s.kind === 'ended' && s.atLookup && s.reason === 'expired') {
      setWrong((n) => n + 1)
      setProblem('wrong')
      ap.reset()
    } else if (s.kind === 'failed' && s.atLookup) {
      const f = lookupFailure(s.code, s.retryAfter)
      if (f.kind === 'wrong') {
        setWrong((n) => n + 1)
        setProblem('wrong')
      } else if (f.kind === 'blocked') {
        setBlockedMinutes(f.minutes)
        setCode('')
      }
      else setProblem(f.problem)
      ap.reset()
    }
  }, [s, ap])

  function again() {
    setCode('')
    setProblem(null)
    ap.reset()
  }

  async function submit(e: FormEvent) {
    e.preventDefault()
    if (code.length !== 8 && code.length !== 12) return
    setProblem(null)
    await ap.begin(() => WasmApproval.fromTyped(code))
  }

  if (s.kind === 'need-key') {
    return <SignInFlow needKey lockedEmail={user.email} onDone={() => void ap.keyReady(user.user_id)} />
  }
  if (s.kind === 'confirm-station') return <StationConfirm ap={ap} />
  if (s.kind === 'review') {
    return s.facts.via === 'none' ? (
      <StationCard facts={s.facts} onConnect={(name, scopes) => ap.askStationPassword(name, scopes)} onDiffer={() => void ap.deny('wrong_code')} onOther={again} />
    ) : (
      <ReviewCard facts={s.facts} error={s.error} onApprove={() => void ap.approve(user.user_id)} onDeny={() => void ap.deny('refused')} onOther={again} />
    )
  }
  if (s.kind === 'working') {
    return (
      <AuthShell title="One moment" subtitle="Finishing the sign-in.">
        <div className="flex justify-center py-6"><span className="w-5 h-5 border-2 border-line-2 border-t-ink-3 rounded-full animate-spin" /></div>
      </AuthShell>
    )
  }
  if (s.kind === 'approved') return <ResultCard kind="approved" facts={s.facts} scopes={s.scopes} onAgain={again} />
  if (s.kind === 'ended') return <ResultCard kind={s.reason} facts={s.facts} onAgain={again} />
  if (s.kind === 'failed') return <ResultCard kind="failed" facts={null} onAgain={again} />

  const lookup = s.kind === 'lookup'
  const left = Math.max(0, TRIES - wrong)
  const valid = code.length === 8 || code.length === 12
  return (
    <AuthShell title="Sign in a new device" subtitle="Type the code the new device is showing.">
      {blockedMinutes !== null && (
        <Notice tone="red" icon="clock" className="mb-5">
          Too many wrong codes. You can try again in {blockedMinutes} {blockedMinutes === 1 ? 'minute' : 'minutes'}. Nothing was signed in.
        </Notice>
      )}
      {visit.ignoredCode && (
        <Notice tone="amber" icon="info" className="mb-5">{IGNORED_CODE_NOTICE}</Notice>
      )}
      <form onSubmit={(e) => void submit(e)}>
        <BBInput
          id="device-code"
          data-testid="approve-code-input"
          label="Code on the new device"
          value={groupCode(code)}
          onChange={(e) => {
            setCode(e.currentTarget.value.replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 12))
            setProblem(null)
          }}
          placeholder="XXXX-XXXX-XXXX"
          autoComplete="off"
          autoCapitalize="characters"
          autoCorrect="off"
          spellCheck={false}
          autoFocus
          disabled={blockedMinutes !== null}
          error={
            problem === 'wrong'
              ? `No device is waiting with this code. Check it on the new device and try again. ${left} ${left === 1 ? 'try' : 'tries'} left.`
              : problem === 'shape'
                ? 'That is not a code. Type the 12 characters the new device shows (a Station shows 8).'
                : problem === 'network'
                  ? 'Could not reach Beebeeb. Check your connection and try again.'
                  : problem === 'failed'
                    ? 'Could not look that code up. Try again in a moment.'
                    : undefined
          }
          hint="An app or a browser shows 12 characters. A Station shows 8."
          className={`[&_input]:font-mono [&_input]:text-[18px] [&_input]:tracking-[0.12em] ${blockedMinutes !== null ? '[&>div]:bg-paper-2 [&_input]:opacity-100 [&_input]:cursor-not-allowed' : ''}`}
        />
        <Notice tone="amber" icon="info" className="mt-4">
          Only type a code from your own device. Did someone send you a code? Don't type it.
        </Notice>
        <BBButton type="submit" data-testid="approve-continue" variant="amber" size="lg" className="w-full mt-4 disabled:opacity-45 disabled:cursor-not-allowed" disabled={!valid || lookup || blockedMinutes !== null}>
          {lookup ? 'Looking...' : 'Continue'}
        </BBButton>
        <TextAction href={withClient('/sessions')}>Back to Devices</TextAction>
      </form>
    </AuthShell>
  )
}

/** A Station keeps no key, so the owner confirms with the password before it connects. */
function StationConfirm({ ap }: { ap: Approver }) {
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const s = ap.state
  if (s.kind !== 'confirm-station') return null
  return (
    <AuthShell title="Confirm it is you" subtitle={`Enter your password to connect ${s.name.trim() || s.facts.device_name}.`}>
      <form
        onSubmit={async (e) => {
          e.preventDefault()
          setBusy(true)
          try {
            await ap.approveStation(password)
          } finally {
            setPassword('')
            setBusy(false)
          }
        }}
      >
        <BBInput label="Password" type="password" value={password} onChange={(e) => setPassword(e.currentTarget.value)} autoComplete="current-password" autoFocus required />
        {s.error && <Notice tone="red" icon="shield" className="mt-3">{s.error}</Notice>}
        <BBButton type="submit" variant="amber" size="lg" className="w-full mt-4" disabled={busy || !password}>
          {busy ? 'Connecting...' : 'Connect'}
        </BBButton>
        <TextAction onClick={ap.backToReview}>Back</TextAction>
      </form>
    </AuthShell>
  )
}
