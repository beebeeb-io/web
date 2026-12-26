// Signing in by a phone or computer that is signed in: a QR code and the same as a code to type, and a wait.
import { useEffect, useRef, useState } from 'react'
import QRCode from 'qrcode'
import { ApiError, BBButton } from '@beebeeb/shared'
import { Note } from '../pages/parts'
import { AuthLayout, endedText } from './sign-in'
import type { AccountClient, SignInEnd } from '../types'

export function AnotherDeviceScreen({
  account,
  onBack,
  onSignedIn,
}: {
  account: AccountClient
  onBack: () => void
  onSignedIn: () => void
}) {
  const [shown, setShown] = useState<{ qr: string; code: string; address: string } | null>(null)
  const [ended, setEnded] = useState<SignInEnd | null>(null)
  const [attempt, setAttempt] = useState(0)
  const done = useRef(onSignedIn)
  done.current = onSignedIn

  useEffect(() => {
    const ctl = new AbortController()
    setShown(null)
    setEnded(null)
    void (async () => {
      try {
        const started = await account.signInWithAnotherDevice(ctl.signal)
        const qr = await QRCode.toDataURL(started.qrText, { margin: 1, width: 240, errorCorrectionLevel: 'M' })
        if (ctl.signal.aborted) return
        setShown({ qr, code: started.code, address: started.address })
        const result = await started.result
        if (ctl.signal.aborted) return
        if (result.kind === 'done') {
          done.current()
          return
        }
        if (result.reason === 'wrong-code') {
          setAttempt((n) => n + 1)
          return
        }
        setEnded(result.reason)
      } catch (e) {
        if (ctl.signal.aborted || (e instanceof DOMException && e.name === 'AbortError')) return
        setEnded(e instanceof ApiError && e.status === 0 ? 'offline' : 'failed')
      }
    })()
    return () => ctl.abort()
  }, [account, attempt])

  return (
    <AuthLayout account={account}>
      <h1 className="text-[24px] leading-tight font-semibold tracking-tight text-ink mb-2">Sign in with another device</h1>
      <p className="text-[14.5px] leading-relaxed text-ink-2 mb-6">
        Open Beebeeb on a device that is signed in, choose Sign in a new device, and scan this code or type it.
      </p>
      {ended ? (
        <div className="mb-4">
          <Note kind="error">{endedText(ended, account.product.name)}</Note>
        </div>
      ) : shown ? (
        <div className="flex flex-col items-center gap-3 mb-5 text-center">
          <img
            src={shown.qr}
            alt="QR code to scan from a signed-in device"
            width={240}
            height={240}
            className="rounded-lg border border-line bg-white"
          />
          <div className="font-mono text-lg tracking-widest text-ink">{shown.code}</div>
          <div className="text-xs text-ink-3">Type it at {shown.address}.</div>
          <div className="text-xs text-ink-3">Waiting for the other device…</div>
        </div>
      ) : (
        <div className="flex justify-center py-8">
          <span className="w-5 h-5 border-2 border-line-2 border-t-ink-3 rounded-full animate-spin" />
        </div>
      )}
      {ended && (
        <BBButton type="button" variant="amber" size="lg" className="w-full mb-3" onClick={() => setAttempt((n) => n + 1)}>
          Try again
        </BBButton>
      )}
      <BBButton type="button" size="lg" className="w-full" onClick={onBack}>
        Back
      </BBButton>
    </AuthLayout>
  )
}
