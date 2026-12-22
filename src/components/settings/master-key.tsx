// Settings, Security, "Master key": shows the account's 12 words, or takes them once when they are not stored.
import { useCallback, useEffect, useRef, useState, type ClipboardEvent, type FormEvent } from 'react'
import { BBButton, BBInput, Icon } from '@beebeeb/shared'
import { useAuth } from '../../lib/auth-context'
import { zeroize } from '../../lib/crypto'
import { useKeys } from '../../lib/key-context'
import { KeyEntryError, keyEntryAdd, keyEntryReveal, keyEntryStatus, type KeyEntryStatus } from '../../lib/key-entry'
import { spreadPastedPhrase } from '../../lib/recovery-phrase-export'
import { MasterKeyWords, RecoveryPhraseExport } from '../recovery-phrase-export'
import { SettingsRow } from '../settings-shell'
import { StepUpAuth } from '../step-up-auth'
import { useToast } from '../toast'

const WORD_COUNT = 12

type View = 'loading' | KeyEntryStatus | 'unavailable' | 'shown' | 'adding'

function addErrorText(code: string): string {
  switch (code) {
    case 'words_do_not_match':
      return "These words don't match your master key. Check them against what you saved. Nothing was stored."
    case 'offline':
      return 'Could not reach Beebeeb. Check your connection and try again.'
    case 'pass_not_enabled':
      return "Your account can't store your master key right now. Keep your 12 words on paper or in a password manager."
    case 'hidden':
      return 'Could not add your master key. If travel mode is on in Beebeeb Pass, turn it off and try again.'
    default:
      return 'Could not add your master key. Try again.'
  }
}

export function MasterKeySection() {
  const { user } = useAuth()
  const { getMasterKey } = useKeys()
  // The getter is a new function after every user refresh; that must not reload this section and drop typed words.
  const keyOf = useRef(getMasterKey)
  keyOf.current = getMasterKey
  const { showToast } = useToast()
  const [view, setView] = useState<View>('loading')
  // The words on screen, shown or typed. Every change of view drops them.
  const [words, setWords] = useState<string[]>([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  // The number of the open confirmation, 0 when none is open.
  const [confirming, setConfirming] = useState(0)
  // Raised on every "Show master key", close and unmount: a password check that answers later than that shows nothing.
  const asked = useRef(0)
  useEffect(() => () => { asked.current += 1 }, [])
  const section = useRef<HTMLDivElement>(null)
  const lastView = useRef<View>('loading')
  const userId = user?.user_id ?? ''
  const email = user?.email ?? ''

  const go = useCallback((next: View, nextWords: string[] = []) => {
    setWords(nextWords)
    setError('')
    setView(next)
  }, [])

  const withKey = useCallback(
    async <T,>(call: (masterKey: Uint8Array) => Promise<T>): Promise<T> => {
      const masterKey = keyOf.current(userId)
      try {
        return await call(masterKey)
      } finally {
        zeroize(masterKey)
      }
    },
    [userId],
  )

  const load = useCallback(async () => {
    go('loading')
    try {
      go(await withKey((key) => keyEntryStatus(userId, key)))
    } catch {
      go('unavailable')
    }
  }, [go, userId, withKey])

  useEffect(() => {
    void load()
  }, [load])

  // Leaving the page and locking unmount this section; a hidden tab takes the words off the screen too.
  useEffect(() => {
    if (view !== 'shown') return
    const hide = () => {
      if (document.hidden) go('stored')
    }
    document.addEventListener('visibilitychange', hide)
    return () => document.removeEventListener('visibilitychange', hide)
  }, [go, view])

  // The button that opened a view is gone with it, so focus moves along: to Done, and back to the row's button.
  useEffect(() => {
    const from = lastView.current
    lastView.current = view
    const back = from === 'shown' || from === 'adding'
    const target =
      view === 'shown' ? 'master-key-done'
      : back && view === 'stored' ? 'master-key-show'
      : back && view === 'not_stored' ? 'master-key-add'
      : null
    if (target) section.current?.querySelector<HTMLElement>(`[data-testid="${target}"]`)?.focus()
  }, [view])

  async function reveal() {
    setConfirming(0)
    setBusy(true)
    try {
      const revealed = await withKey((key) => keyEntryReveal(userId, key))
      if (!revealed) await load()
      else if (!document.hidden) go('shown', revealed)
    } catch {
      go('unavailable')
    } finally {
      setBusy(false)
    }
  }

  async function add(e: FormEvent) {
    e.preventDefault()
    setBusy(true)
    setError('')
    try {
      const status = await withKey((key) => keyEntryAdd(userId, key, email, words))
      if (status !== 'stored') throw new KeyEntryError(status)
      go('stored')
      showToast({ icon: 'check', title: 'Master key added' })
    } catch (err) {
      setError(addErrorText(err instanceof KeyEntryError ? err.code : 'failed'))
    } finally {
      setBusy(false)
    }
  }

  function paste(e: ClipboardEvent) {
    // Numbers and dots go, so the text file of sign-up ("01  word") pastes as it is.
    const spread = spreadPastedPhrase(e.clipboardData.getData('text').replace(/[^a-z\s]/gi, ' '), WORD_COUNT)
    if (!spread) return
    e.preventDefault()
    setError('')
    setWords(spread)
  }

  function type(i: number, value: string) {
    setError('')
    setWords(words.map((w, n) => (n === i ? value.trim().toLowerCase() : w)))
  }

  return (
    <SettingsRow
      stackBelowLg
      label="Master key"
      hint="Your master key (12 words) is the only way to recover your account if you lose your password."
    >
      <StepUpAuth
        open={confirming !== 0}
        onConfirmed={() => {
          if (confirming === asked.current) void reveal()
        }}
        onClose={() => {
          asked.current += 1
          setConfirming(0)
          section.current?.querySelector<HTMLElement>('[data-testid="master-key-show"]')?.focus()
        }}
        description="Enter your password to show your master key."
        submitLabel="Show master key"
      />
      <div ref={section} className="flex flex-col gap-3 max-w-[460px]" data-testid="master-key" data-view={view}>
        {view === 'loading' && (
          <div className="h-8 flex items-center" role="status" aria-label="Loading">
            <span className="w-3.5 h-3.5 border-2 border-line-2 border-t-ink-3 rounded-full animate-spin" />
          </div>
        )}

        {view === 'stored' && (
          <>
            <div className="flex items-center gap-2">
              <Icon name="check" size={14} className="text-green" />
              <span className="text-[14px] text-ink">Stored encrypted in your account</span>
            </div>
            <p className="text-[12px] text-ink-3">Keep a copy outside Beebeeb too, on paper or in a password manager.</p>
            <div>
              <BBButton size="sm" onClick={() => {
                  asked.current += 1
                  setConfirming(asked.current)
                }}
                disabled={busy} data-testid="master-key-show">
                {busy ? 'Opening...' : 'Show master key'}
              </BBButton>
            </div>
          </>
        )}

        {view === 'not_stored' && (
          <>
            <span className="text-[14px] text-ink">Not stored in your account yet</span>
            <p className="text-[12px] text-ink-3">Add your 12 words once, and you can see them here later.</p>
            <div>
              <BBButton
                size="sm"
                onClick={() => go('adding', Array.from({ length: WORD_COUNT }, () => ''))}
                data-testid="master-key-add"
              >
                Add your 12 words
              </BBButton>
            </div>
          </>
        )}

        {(view === 'unavailable' || view === 'hidden') && (
          <div className="flex items-center gap-3">
            <span className="text-[12.5px] text-ink-3">
              {view === 'hidden'
                ? 'Not available right now. If travel mode is on in Beebeeb Pass, turn it off to see your master key here.'
                : 'Could not load your master key.'}
            </span>
            <BBButton size="sm" className="shrink-0" onClick={() => void load()}>Try again</BBButton>
          </div>
        )}

        {view === 'shown' && (
          <>
            <MasterKeyWords words={words} />
            <div className="flex items-start gap-2.5 rounded-md border border-red/30 bg-red/5 px-3 py-2.5">
              <Icon name="shield" size={13} className="text-red shrink-0 mt-0.5" />
              <p className="text-[12px] text-ink-2 leading-relaxed">
                Anyone with these words can open your account. Keep them on paper or in a password manager, and don't
                send them to anyone.
              </p>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <RecoveryPhraseExport words={words} email={email} />
              <BBButton size="sm" onClick={() => go('stored')} data-testid="master-key-done">Done</BBButton>
            </div>
            <p className="text-[12px] text-ink-3">Hidden when you leave this page. Copied words clear after 60 seconds.</p>
          </>
        )}

        {view === 'adding' && (
          <form onSubmit={add} onPaste={paste} className="flex flex-col gap-3">
            <p className="text-[12.5px] text-ink-2 leading-relaxed">
              Enter the 12 words you saved at sign-up. You only do this once, and you can paste them all at once.
            </p>
            <div className="@container">
              <div className="grid grid-cols-2 @sm:grid-cols-3 gap-3">
                {words.map((w, i) => (
                  <BBInput
                    key={i}
                    autoFocus={i === 0}
                    label={`Word ${i + 1}`}
                    value={w}
                    onChange={(e) => type(i, e.currentTarget.value)}
                    autoComplete="off"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    className="font-mono min-w-0 [&_input]:min-w-0 [&_input]:w-full"
                    data-word={i + 1}
                  />
                ))}
              </div>
            </div>
            {error && <p className="text-xs text-red leading-relaxed" role="alert">{error}</p>}
            <div className="flex gap-2">
              <BBButton
                type="submit"
                size="sm"
                variant="amber"
                className="disabled:opacity-50"
                disabled={busy || words.some((w) => !w)}
              >
                {busy ? 'Checking...' : 'Add master key'}
              </BBButton>
              <BBButton type="button" size="sm" variant="ghost" onClick={() => go('not_stored')} disabled={busy}>
                Cancel
              </BBButton>
            </div>
            <p className="text-[11px] text-ink-4 leading-relaxed">
              Checked and encrypted in this browser. We cannot read, reset, or regenerate them.
            </p>
          </form>
        )}

        {view !== 'shown' && view !== 'adding' && (
          <p className="text-[11px] text-ink-4 leading-relaxed">
            We cannot read, reset, or regenerate your master key. Only you have access to it.
          </p>
        )}
      </div>
    </SettingsRow>
  )
}
