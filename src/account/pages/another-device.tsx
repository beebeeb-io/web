// "Sign in with another device" (AS-02, AS-02b): this browser shows a QR and a 12-character code;
// a device that is signed in approves it. Core's WasmSignIn builds every request and opens the
// answer; this file shows the QR and the code and polls. The key comes back as an opaque handle.
// Never log the QR text, the code or a token.
import { useCallback, useEffect, useRef, useState } from 'react'
import QRCode from 'qrcode'
import { BBButton, BBChip } from '@beebeeb/shared'
import { WasmSignIn } from 'beebeeb-wasm-account'
import { AuthShellFrame as AuthShell } from '../../components/auth-shell-frame'
import { dropAccountKey, ensureKeyWasm, openAccountKey } from '../key'
import { Notice } from './card'
import { WEB_DEVICE_KIND, describeBrowser, groupCode, sendWire, type EndCode, type WireRequest, type WireResponse } from './flow'

type Phase =
  | { kind: 'starting' }
  | { kind: 'waiting'; qr: string; code: string; endsAt: number }
  | { kind: 'ended'; qr: string | null; code: string | null; why: 'expired' | 'denied' | 'product_off' | 'failed' | 'network' | 'wrong_code' }

interface Shown {
  qrText: string
  typedCode: string
  expiresIn: number
  interval: number
}

export interface SignedInByDevice {
  accountId: string
  email: string
}

function mmss(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

const WHY: Record<'expired' | 'denied' | 'product_off' | 'failed' | 'network', string> = {
  expired: 'This code expired. Nothing was signed in.',
  denied: 'The other device said no. Nothing was signed in.',
  product_off: 'This app is not open for your account yet. Nothing was signed in.',
  failed: 'That did not work. Nothing was signed in.',
  network: 'Could not reach Beebeeb. Check your connection.',
}

export function AnotherDevice({
  onSignedIn,
  onBack,
  backLabel = 'Use email and password instead',
  subtitle = 'A device that is signed in lets this browser in.',
}: {
  onSignedIn: (who: SignedInByDevice) => void
  onBack: () => void
  backLabel?: string
  subtitle?: string
}) {
  const [phase, setPhase] = useState<Phase>({ kind: 'starting' })
  const [now, setNow] = useState(Date.now())
  const [notice, setNotice] = useState('')
  const run = useRef(0)
  const signedIn = useRef(onSignedIn)
  signedIn.current = onSignedIn
  const abort = useRef<AbortController | null>(null)

  const begin = useCallback(async () => {
    const mine = ++run.current
    abort.current?.abort()
    const ctl = new AbortController()
    abort.current = ctl
    const live = () => run.current === mine && !ctl.signal.aborted
    setPhase({ kind: 'starting' })
    let qr: string | null = null
    let code: string | null = null
    try {
      await ensureKeyWasm()
      // Sixth argument: where the account page is on this machine, for testing only; never in production.
      const accountOrigin = import.meta.env.PROD ? null : window.location.origin
      const si = new WasmSignIn('account-web', describeBrowser(), WEB_DEVICE_KIND, typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '0', null, accountOrigin)
      try {
        const started = await sendWire(si.start() as WireRequest, ctl.signal)
        const shown = si.onStarted(started.status, started.text, started.retryAfter) as Shown
        qr = await QRCode.toDataURL(shown.qrText, { margin: 1, width: 312, errorCorrectionLevel: 'M' })
        code = groupCode(shown.typedCode)
        if (!live()) return
        const endsAt = Date.now() + shown.expiresIn * 1000
        setPhase({ kind: 'waiting', qr, code, endsAt })
        let lost = false // no answer came to the last poll: it may have been the one that signs in
        for (;;) {
          await new Promise((r) => setTimeout(r, Math.max(1, shown.interval) * 1000))
          if (!live()) return
          if (Date.now() >= endsAt) return setPhase({ kind: 'ended', qr, code, why: lost ? 'network' : 'expired' })
          let res: WireResponse
          try {
            res = await sendWire(si.poll() as WireRequest, ctl.signal)
          } catch (err) {
            // A dropped connection: the request lives on, so ask again until the code runs out.
            if (err instanceof TypeError) {
              lost = true
              continue
            }
            throw err
          }
          const step = si.onToken(res.status, res.text, res.retryAfter) as
            | { kind: 'waiting'; secs: number }
            | { kind: 'done'; accountId: string; email: string }
            | { kind: 'ended'; reason: EndCode }
          if (step.kind === 'waiting') {
            // A proxy's 502 can stand in for the real answer; a 429 says nothing about an answer that was lost before it.
            if (res.status !== 429) lost = res.status >= 500
            continue
          }
          if (!live()) return
          if (step.kind === 'done') {
            await openAccountKey({ handoff: si })
            if (!live()) return dropAccountKey()
            signedIn.current({ accountId: step.accountId, email: step.email })
            return
          }
          if (step.reason === 'wrong_code') {
            // A fresh code at once.
            setNotice('The code did not match, so here is a fresh one.')
            void begin()
            return
          }
          return setPhase({
            kind: 'ended',
            qr,
            code,
            why:
              step.reason === 'denied'
                ? 'denied'
                : step.reason === 'expired'
                  ? 'expired'
                  : step.reason === 'product_off'
                    ? 'product_off'
                    : lost
                      ? 'network'
                      : 'failed',
          })
        }
      } finally {
        si.free()
      }
    } catch (err) {
      if (!live() || (err instanceof DOMException && err.name === 'AbortError')) return
      setPhase({ kind: 'ended', qr, code, why: err instanceof TypeError ? 'network' : 'failed' })
    }
  }, [])

  useEffect(() => {
    void begin()
    return () => {
      run.current++
      abort.current?.abort()
    }
  }, [begin])

  useEffect(() => {
    if (phase.kind !== 'waiting') return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [phase.kind])

  const shown = phase.kind === 'starting' ? null : phase
  const ended = phase.kind === 'ended'
  const why = phase.kind === 'ended' ? phase.why : null

  return (
    <AuthShell title="Sign in with another device" subtitle={subtitle}>
      {ended && why && (
        <div data-testid="signin-refused" className="mb-4">
          <Notice tone="red" icon="clock">
            {WHY[why === 'wrong_code' ? 'failed' : why]}
          </Notice>
        </div>
      )}
      {!ended && notice && (
        <Notice tone="amber" icon="info" className="mb-4">
          {notice}
        </Notice>
      )}
      <div className="flex flex-col sm:flex-row gap-4 items-start sm:items-center">
        <div className="shrink-0 rounded-md border border-line bg-white p-2">
          {shown?.qr ? (
            <img src={shown.qr} alt="QR code to scan on a device that is signed in" width={156} height={156} className={`block w-[156px] h-[156px] ${ended ? 'opacity-20' : ''}`} />
          ) : (
            <div className="w-[156px] h-[156px] flex items-center justify-center">
              <span className="w-5 h-5 border-2 border-line-2 border-t-ink-3 rounded-full animate-spin" />
            </div>
          )}
        </div>
        <ol className={`flex flex-col gap-3.5 text-[13px] leading-relaxed ${ended ? 'text-ink-4' : 'text-ink-2'}`}>
          {['Open Beebeeb on a device that is signed in.', 'Go to Settings, then Sign in a new device.', 'Scan this code, or type the 12 characters.'].map((t, i) => (
            <li key={t} className="flex gap-3">
              <span className="text-ink-4 w-3 shrink-0">{i + 1}</span>
              <span>{t}</span>
            </li>
          ))}
        </ol>
      </div>

      <div className="flex items-center justify-between gap-3 mt-4 px-3.5 min-h-[48px] py-2 rounded-md border border-line bg-paper-2">
        <div className="min-w-0">
          <div className={`font-mono text-[17px] tracking-wide ${ended ? 'text-ink-4' : 'text-ink'}`} aria-label="Code to type on the device that is signed in">
            {shown?.code ?? '····-····-····'}
          </div>
          {phase.kind === 'waiting' && <div className="text-[12px] text-ink-3 mt-0.5">Expires in {mmss(phase.endsAt - now)}</div>}
        </div>
        <BBChip>{ended ? 'Expired' : 'Waiting'}</BBChip>
      </div>

      {ended && (
        <BBButton type="button" variant="amber" size="lg" className="w-full mt-4" onClick={() => void begin()}>
          Get a new code
        </BBButton>
      )}
      <BBButton type="button" size="lg" className={`w-full ${ended ? 'mt-2' : 'mt-5'}`} onClick={onBack}>
        {backLabel}
      </BBButton>
    </AuthShell>
  )
}
