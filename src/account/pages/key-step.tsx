// "This browser needs your key" (AS-03): the 12 words, or a device that is signed in.
// The words go straight to core (openAccountKey); nothing here keeps them after the call. The
// page says how long it holds the key: 10 minutes at most (the one place that line is shown).
import { type ClipboardEvent, useRef, useState } from 'react'
import { BBButton, Icon } from '@beebeeb/shared'
import { AuthShellFrame as AuthShell } from '../../components/auth-shell-frame'
import { AccountKeyError, openAccountKey } from '../key'
import { Notice, TextAction } from './card'
import { DRIVE_URL } from '../shell'

const WORDS = 12

export function KeyStep({
  password,
  keepsCopy,
  accountId,
  onKey,
  onAnotherDevice,
}: {
  /** The password just typed, so the next sign-in needs only the password. Handed to core, then blanked. */
  password?: string
  /** The server told this page that it keeps a copy of the key for the password: the words are asked once. */
  keepsCopy: boolean
  accountId: string
  onKey: () => void
  onAnotherDevice: () => void
}) {
  const [words, setWords] = useState<string[]>(() => Array(WORDS).fill(''))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [lost, setLost] = useState(false)
  const refs = useRef<(HTMLInputElement | null)[]>([])
  const complete = words.every((w) => w.trim().length > 0)

  function setAt(i: number, value: string) {
    setError('')
    const parts = value.trim().toLowerCase().split(/\s+/).filter(Boolean)
    if (parts.length > 1) {
      // Paste all of them into any box.
      setWords((prev) => {
        const next = [...prev]
        parts.slice(0, WORDS - i).forEach((p, k) => (next[i + k] = p))
        return next
      })
      refs.current[Math.min(WORDS - 1, i + parts.length)]?.focus()
      return
    }
    setWords((prev) => prev.map((w, k) => (k === i ? value.trim().toLowerCase() : w)))
  }

  function onPaste(i: number, e: ClipboardEvent<HTMLInputElement>) {
    const text = e.clipboardData.getData('text')
    if (/\s/.test(text.trim())) {
      e.preventDefault()
      setAt(i, text)
    }
  }

  async function open() {
    if (!complete || busy) return
    setBusy(true)
    setError('')
    try {
      await openAccountKey({ phrase: words.join(' '), password, accountId })
      setWords(Array(WORDS).fill(''))
      onKey()
    } catch (err) {
      setError(
        err instanceof AccountKeyError && err.code === 'invalid_phrase'
          ? 'Those words do not make a master key. Check each one and try again.'
          : err instanceof AccountKeyError && err.code === 'not_this_account'
            ? 'Those words belong to another account. Use the master key of this account.'
            : err instanceof AccountKeyError && err.code === 'not_checked'
              ? 'We could not check these words. Look at each one and try again in a moment.'
              : 'Could not open your key. Try again in a moment.',
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <AuthShell title="This browser needs your key" subtitle={`${password ? 'Your password is right. ' : ''}Enter your master key, or use a device that is signed in.`}>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void open()
        }}
      >
        <div className="text-xs font-medium text-ink-2 mb-1.5" id="master-key-label">Master key</div>
        <div role="group" aria-labelledby="master-key-label" className="grid grid-cols-3 sm:grid-cols-4 gap-2">
          {words.map((w, i) => (
            <label key={i} className="flex items-center gap-1.5 border border-line rounded-md bg-paper px-2 py-2 focus-within:ring-2 focus-within:ring-amber/30 focus-within:border-amber-deep">
              <span className="text-[10px] font-mono text-ink-4 w-3.5 text-right shrink-0">{i + 1}</span>
              <input
                ref={(el) => {
                  refs.current[i] = el
                }}
                value={w}
                onChange={(e) => setAt(i, e.currentTarget.value)}
                onPaste={(e) => onPaste(i, e)}
                aria-label={`Word ${i + 1}`}
                data-testid={i === 0 ? 'phrase-input' : undefined}
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                autoFocus={i === 0}
                className="min-w-0 w-full bg-transparent font-mono text-[13px] text-ink outline-none"
              />
            </label>
          ))}
        </div>
        <p className="text-xs text-ink-3 mt-2.5 leading-relaxed">Paste all 12 words into any box.{password && keepsCopy ? ' Next time your password is enough.' : ''}</p>

        {error && <Notice tone="red" icon="shield" className="mt-3">{error}</Notice>}

        <BBButton type="submit" variant="amber" size="lg" className="w-full mt-4 disabled:opacity-45 disabled:cursor-not-allowed" disabled={!complete || busy}>
          {busy ? 'Opening...' : 'Open my key'}
        </BBButton>
        <BBButton type="button" size="lg" className="w-full mt-3" onClick={onAnotherDevice}>
          <Icon name="scan" size={16} className="mr-2" />
          Use another device
        </BBButton>
        <p className="text-[11px] text-ink-3 mt-4 leading-relaxed">This page keeps your key open for 10 minutes at most.</p>
        {lost ? (
          <Notice tone="neutral" icon="info" className="mt-4">
            Nobody can give you your master key back, and we can't either. Still signed in on another device? Choose Use another device. Do you have a passkey for Beebeeb? Sign in to Drive with it first: it may open your files. If neither, your data can't be opened any more. You can still stop the billing, erase all files or delete the account: sign in to Drive and choose I've lost my master key.{' '}
            <span className="block"><a href={`${DRIVE_URL}/login`} className="underline">Open Drive</a></span>
            Questions? <a href="mailto:support@beebeeb.io" className="underline">support@beebeeb.io</a>
          </Notice>
        ) : (
          <TextAction onClick={() => setLost(true)}>I've lost my master key</TextAction>
        )}
      </form>
    </AuthShell>
  )
}
