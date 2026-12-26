// /device: a signed-in person types the code a new device is showing (AS-06 to AS-09d), reviews the
// request, and approves it. 12 characters for an app or a browser; a Station shows 8 characters.
// A code in any link is ignored: only typing counts. The code is never kept, logged or put in an address.
import { type FormEvent, useEffect, useRef, useState } from 'react'
import { WasmApproval } from 'beebeeb-wasm-account'
import { BBButton, BBInput } from '@beebeeb/shared'
import { AuthShellFrame as AuthShell } from '../../components/auth-shell-frame'
import { IGNORED_CODE_NOTICE, useVisit, withClient } from '../return'
import type { Approver } from './approval-state'
import { useApprover } from './approver'
import { Notice, TextAction } from './card'
import { SignInGate } from './gate'
import { groupCode, lookupFailure } from './flow'
import { ResultCard, ReviewCard, StationCard, isStationFacts } from './review'
import { SignInFlow } from './sign-in'
import { useSession } from '../session'
import type { AuthUser } from '@beebeeb/shared'

/** Wrong codes allowed per person per 10 minutes; the server counts, this only tells. */
const TRIES = 5

export function Device() {
  return <SignInGate>{(user) => <DeviceFlow user={user} />}</SignInGate>
}

function DeviceFlow({ user }: { user: AuthUser }) {
  const ap = useApprover()
  const { refresh } = useSession()
  const visit = useVisit()
  const [stationName, setStationName] = useState<string | null>(null)
  const [stationOff, setStationOff] = useState<Record<string, boolean>>({})
  function forgetStation() {
    setStationName(null)
    setStationOff({})
  }
  const [code, setCode] = useState('')
  const [wrong, setWrong] = useState(0)
  // The server counts per ten minutes, from the first wrong code.
  const firstWrongAt = useRef(0)
  const [problem, setProblem] = useState<string | null>(null)
  const [blockedMinutes, setBlockedMinutes] = useState<number | null>(null)
  // Continue with an 8-character code asks "Is this a Station?" before anything is sent; Yes sends the
  // look-up. After Yes the answer stands for this code, so a look-up that failed can be tried again as it is.
  const [asking, setAsking] = useState(false)
  const question = useRef<HTMLDivElement>(null)
  const [stationOk, setStationOk] = useState(false)
  const [notStation, setNotStation] = useState(false)
  const s = ap.state

  // A lookup that failed at the code: tell, count, and show the entry again. The code stays in the
  // box, so Continue (with it) starts a new look-up for the same code; no poll is used for this.
  useEffect(() => {
    // A request that ended while its code was checked (it ran out, or was answered) keeps its own result
    // on screen: the code was right, so it is no wrong try.
    if (s.kind === 'failed' && s.atLookup) {
      if (s.code === 'already_handled') return
      // The session ended elsewhere: ask who is signed in, and the sign-in takes over.
      if (s.code === 'invalid_credentials') void refresh().catch(() => {})
      const f = lookupFailure(s.code, s.retryAfter)
      if (f.kind === 'wrong') {
        const newWindow = Date.now() - firstWrongAt.current >= 600_000
        if (newWindow) firstWrongAt.current = Date.now()
        setWrong((n) => (newWindow ? 1 : n + 1))
        setProblem('wrong')
      } else if (f.kind === 'blocked') {
        setBlockedMinutes(f.minutes)
        setCode('')
      } else setProblem(f.problem)
      ap.reset()
    }
  }, [s, ap, refresh])

  useEffect(() => {
    if (blockedMinutes === null) return
    const t = window.setTimeout(() => {
      setBlockedMinutes(null)
      setWrong(0)
      firstWrongAt.current = 0
    }, blockedMinutes * 60_000)
    return () => window.clearTimeout(t)
  }, [blockedMinutes])

  // Continue is off while the question is open: the keyboard and a screen reader go to the question.
  useEffect(() => {
    if (asking) question.current?.focus()
  }, [asking])

  function again() {
    forgetStation()
    setAsking(false)
    setCode('')
    setProblem(null)
    setStationOk(false)
    setNotStation(false)
    ap.reset()
  }

  function lookUp(typed: string) {
    forgetStation()
    setAsking(false)
    setProblem(null)
    setNotStation(false)
    void ap.begin(() => WasmApproval.fromTyped(typed))
  }

  function submit(e: FormEvent) {
    e.preventDefault()
    if (blockedMinutes !== null) return
    if (code.length === 12) {
      setStationOk(false)
      lookUp(code)
      return
    }
    // 8 characters: "Is this a Station?" comes first; Yes does the look-up, and a retry after a
    // failed look-up keeps that Yes and sends the same code again.
    if (code.length === 8) {
      if (stationOk) {
        lookUp(code)
        return
      }
      setProblem(null)
      setNotStation(false)
      setAsking(true)
    }
  }

  function answerStation(yes: boolean) {
    if (yes) {
      setStationOk(true)
      lookUp(code)
      return
    }
    // No: nothing is sent; the 8 characters stay in the box, with the cursor behind them.
    setAsking(false)
    setNotStation(true)
    const box = document.getElementById('device-code') as HTMLInputElement | null
    box?.focus()
    box?.setSelectionRange(box.value.length, box.value.length)
  }

  if (s.kind === 'need-key') {
    return <SignInFlow needKey lockedEmail={user.email} onDone={() => void ap.keyReady(user.user_id)} />
  }
  if (s.kind === 'confirm-station') return <StationConfirm ap={ap} />
  if (s.kind === 'review') {
    return isStationFacts(s.facts) ? (
      <StationCard facts={s.facts} name={stationName ?? s.facts.device_name} setName={setStationName} off={stationOff} setOff={setStationOff} onConnect={(name, scopes) => ap.askStationPassword(name, scopes ?? undefined)} onDiffer={() => void ap.deny('wrong_code')} onOther={again} />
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
  if (s.kind === 'ended') {
    const kind = s.reason === 'wrong_code' && s.facts && isStationFacts(s.facts) ? 'denied' : s.reason
    return <ResultCard kind={kind} facts={s.facts} onAgain={again} />
  }
  if (s.kind === 'failed') {
    if (s.code === 'approve_unknown') {
      return (
        <AuthShell title="We did not hear whether it worked" subtitle="Look at the other device.">
          <div data-testid="signin-refused" className="mb-5">
            <Notice tone="neutral" icon="info">If it is not signed in, ask for a new code there.</Notice>
          </div>
          <BBButton type="button" variant="amber" size="lg" className="w-full" onClick={again}>Type a new code</BBButton>
          <TextAction href={withClient('/sessions')}>See your devices</TextAction>
        </AuthShell>
      )
    }
    if (s.deny) {
      return <ResultCard kind="failed" facts={null} onAgain={again} onRetry={() => void ap.deny(s.deny!)} retryLabel="Refuse again" />
    }
    return <ResultCard kind="failed" facts={null} onAgain={again} />
  }

  const lookup = s.kind === 'lookup'
  const left = Math.max(0, TRIES - wrong)
  const valid = code.length === 12 || code.length === 8
  const showStationQuestion = asking && !lookup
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
      {notStation && (
        <Notice tone="amber" icon="info" className="mb-5">
          Then the code has 12 characters. Type all of them. Nothing was sent.
        </Notice>
      )}
      <form onSubmit={submit}>
        <BBInput
          id="device-code"
          data-testid="approve-code-input"
          label="Code on the new device"
          value={groupCode(code)}
          onChange={(e) => {
            const next = e.currentTarget.value.replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 12)
            setCode(next)
            setProblem(null)
            setNotStation(false)
            if (next !== code) {
              setStationOk(false)
              setAsking(false)
            }
          }}
          placeholder="XXXX-XXXX-XXXX"
          autoComplete="off"
          autoCapitalize="characters"
          autoCorrect="off"
          spellCheck={false}
          autoFocus
          disabled={blockedMinutes !== null || lookup}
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
        {showStationQuestion && (
          <div ref={question} tabIndex={-1} role="group" aria-labelledby="station-question-title" data-testid="station-question" className="outline-none mt-4 rounded-md border border-line bg-paper-2 px-3.5 py-3">
            <h3 id="station-question-title" className="text-[14px] font-medium text-ink">Is this a Station?</h3>
            <p className="text-[13px] text-ink-3 mt-0.5">A Station shows 8 characters.</p>
            <div className="grid grid-cols-2 gap-3 mt-3">
              <BBButton type="button" size="lg" data-testid="station-no" onClick={() => answerStation(false)}>No</BBButton>
              <BBButton type="button" variant="amber" size="lg" data-testid="station-yes" onClick={() => answerStation(true)}>Yes</BBButton>
            </div>
          </div>
        )}
        <Notice tone="amber" icon="info" className="mt-4">
          Only type a code from your own device. Did someone send you a code? Don't type it.
        </Notice>
        <BBButton type="submit" data-testid="approve-continue" variant="amber" size="lg" className="w-full mt-4 disabled:opacity-45 disabled:cursor-not-allowed" disabled={!valid || showStationQuestion || lookup || blockedMinutes !== null}>
          {lookup ? 'Looking...' : 'Continue'}
        </BBButton>
        <TextAction href={withClient('/sessions')}>Back to Devices</TextAction>
      </form>
    </AuthShell>
  )
}

/** A Station is connected after its owner confirms with the password. */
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
