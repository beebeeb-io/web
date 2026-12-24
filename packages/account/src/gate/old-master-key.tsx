// The sheet that asks the 12 words from before a recovery. The keys open only while `onKey` runs and are closed at once after.
import { useRef, useState } from 'react'
import type { ClipboardEvent } from 'react'
import { BBButton } from '@beebeeb/shared'
import { Note, errorText } from '../pages/parts'
import type { CoreAccountKey, CoreProductKeys } from '../core'
import { SheetFrame } from './confirm'
import { coreOf } from './opaque'
import type { AccountClient, OldMasterKeyQuestion } from '../types'

const WORDS = 12
const emptyWords = (): string[] => Array.from({ length: WORDS }, () => '')

function phraseError(): string {
  return "These words aren't a master key. Check them against what you saved."
}

export function OldMasterKeySheet({
  account,
  question,
  onDone,
}: {
  account: AccountClient
  question: OldMasterKeyQuestion
  onDone: (worked: boolean) => void
}) {
  const [words, setWords] = useState<string[]>(emptyWords)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const stopped = useRef(false)

  const cancel = () => {
    if (busy) {
      stopped.current = true
      return
    }
    setWords(emptyWords())
    setError(null)
    onDone(false)
  }

  const setWord = (index: number, value: string) => {
    setWords((now) => now.map((word, i) => (i === index ? value : word)))
  }

  const paste = (index: number, e: ClipboardEvent<HTMLInputElement>) => {
    const parts = e.clipboardData.getData('text').trim().split(/\s+/).filter(Boolean)
    if (parts.length <= 1) return
    e.preventDefault()
    setWords((now) => {
      const next = [...now]
      for (let i = 0; i < parts.length && index + i < WORDS; i += 1) next[index + i] = parts[i]
      return next
    })
  }

  const submit = async () => {
    const phrase = words.join(' ').toLowerCase().split(/\s+/).filter(Boolean).join(' ')
    if (!phrase || busy) return
    stopped.current = false
    setBusy(true)
    setError(null)
    let worked = false
    try {
      const core = await coreOf(account)
      const state = account.state
      if (state.kind !== 'signedIn') {
        onDone(false)
        return
      }
      let handle: CoreAccountKey | null = null
      let keys: CoreProductKeys | null = null
      try {
        try {
          handle = core.WasmAccountKey.fromPhrase(phrase)
        } catch (e) {
          setError(phraseError())
          return
        }
        keys = handle.productKeys(account.product.id, state.profile.userId, false)
        const live = keys
        const usable = {
          productKey: () => live.productKey(),
          recordsKey: () => live.recordsKey(),
        }
        try {
          worked = await question.onKey(usable)
        } catch (e) {
          setError(errorText(e))
          return
        }
        if (worked) {
          setWords(emptyWords())
          onDone(true)
        } else {
          setError("These words don't open this.")
        }
      } finally {
        keys?.free()
        handle?.free()
      }
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
      if (stopped.current && !worked) {
        setWords(emptyWords())
        setError(null)
        onDone(false)
      }
    }
  }

  const empty = words.every((word) => !word.trim())

  return (
    <SheetFrame title={question.title} icon="key" onClose={cancel}>
      <p className="text-[12.5px] text-ink-2 leading-relaxed mb-3">{question.text}</p>
      {error && (
        <div className="mb-3">
          <Note kind="error">{error}</Note>
        </div>
      )}
      <div className="grid grid-cols-3 gap-2 mb-4">
        {words.map((word, i) => (
          <input
            key={i}
            aria-label={`Word ${i + 1}`}
            value={word}
            onChange={(e) => setWord(i, e.target.value)}
            onPaste={(e) => paste(i, e)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                void submit()
              }
            }}
            autoFocus={i === 0}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            placeholder={`${i + 1}`}
            className="w-full rounded-md border border-line bg-paper px-2.5 py-2 text-sm text-ink outline-none focus:border-amber-deep focus:ring-2 focus:ring-amber/30 placeholder:text-ink-4"
          />
        ))}
      </div>
      <div className="flex justify-end gap-2">
        <BBButton type="button" onClick={cancel} disabled={busy}>
          Cancel
        </BBButton>
        <BBButton type="button" variant="amber" disabled={empty || busy} aria-busy={busy} onClick={() => void submit()}>
          {busy ? 'Checking…' : 'Open'}
        </BBButton>
      </div>
    </SheetFrame>
  )
}
