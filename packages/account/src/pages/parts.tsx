// The parts every page is made of. The measures and colours are those of the settings pages of Drive on the web.
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { ApiError, BBButton, Icon } from '@beebeeb/shared'
import type { IconName } from '@beebeeb/shared'
import type { AccountPageName } from '../types'

/** The title of a page, with "Back" to the page above it. The `home` page has no `back`. */
export function PageHead({ title, text, back, onPage }: { title: string; text?: string; back?: AccountPageName; onPage: (page: AccountPageName) => void }) {
  return (
    <div className="px-4 md:px-7 pt-5 pb-4 border-b border-line">
      {back && (
        <button
          type="button"
          onClick={() => onPage(back)}
          className="mb-2 -ml-1 inline-flex items-center gap-1 text-[12px] text-ink-3 hover:text-ink cursor-pointer rounded-sm focus-visible:ring-2 focus-visible:ring-amber-deep"
        >
          <Icon name="chevron-right" size={12} className="rotate-180" />
          Back
        </button>
      )}
      <h2 className="text-xl font-bold text-ink">{title}</h2>
      {text && <p className="text-[13px] text-ink-3 mt-0.5 leading-relaxed">{text}</p>}
    </div>
  )
}

/** A label with a hint, and the control beside it (below it on a narrow screen). */
export function Row({ label, hint, danger, children }: { label: string; hint?: ReactNode; danger?: boolean; children?: ReactNode }) {
  return (
    <div className="grid grid-cols-1 md:grid-cols-[240px_1fr] gap-1 md:gap-5 px-4 md:px-7 py-4 border-b border-line">
      <div>
        <div className={`text-[13px] font-medium ${danger ? 'text-red-text' : 'text-ink'}`}>{label}</div>
        {hint && <div className="text-[11px] text-ink-3 mt-0.5 leading-relaxed">{hint}</div>}
      </div>
      <div className="min-w-0">{children}</div>
    </div>
  )
}

/** A whole row that opens another page; `value` is its state in a few words. */
export function LinkRow({ icon, label, value, danger, onClick, away }: { icon: IconName; label: string; value?: ReactNode; danger?: boolean; onClick: () => void; away?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="w-full flex items-center gap-3 px-4 md:px-7 py-3.5 border-b border-line text-left cursor-pointer hover:bg-paper-2 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-amber-deep"
    >
      <Icon name={icon} size={15} className={danger ? 'text-red-text' : 'text-ink-3'} />
      <span className={`flex-1 min-w-0 truncate text-[13px] font-medium ${danger ? 'text-red-text' : 'text-ink'}`}>{label}</span>
      {value && <span className="shrink-0 max-w-[50%] truncate text-[12px] text-ink-3">{value}</span>}
      <Icon name={away ? 'link' : 'chevron-right'} size={12} className="text-ink-3 shrink-0" />
    </button>
  )
}

/** One sentence in a box: something to know, or what went wrong. */
export function Note({ kind = 'info', children }: { kind?: 'info' | 'error'; children: ReactNode }) {
  return kind === 'error' ? (
    <div role="alert" className="px-3.5 py-3 rounded-md bg-red/5 border border-red/15 text-[12.5px] text-red-text leading-relaxed">{children}</div>
  ) : (
    <div className="px-3.5 py-3 rounded-md bg-paper-2 border border-line text-[12.5px] text-ink-2 leading-relaxed">{children}</div>
  )
}

/** A button that waits for its work. Grey while it does; a second click does nothing. */
export function WorkButton({ busy, busyText, children, ...rest }: { busy: boolean; busyText?: string; variant?: 'amber' | 'default' | 'ghost' | 'danger'; size?: 'sm' | 'md' | 'lg'; onClick?: () => void; type?: 'button' | 'submit'; disabled?: boolean; className?: string; children: ReactNode }) {
  return (
    <BBButton type="button" {...rest} variant={busy ? 'default' : rest.variant} disabled={busy || rest.disabled} aria-busy={busy}>
      {busy ? (busyText ?? children) : children}
    </BBButton>
  )
}

export type Loaded<T> =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly text: string }
  | { readonly kind: 'ready'; readonly value: T }

/** Reads something for a page. `again` keeps what is on the screen until the new answer is there. `set` replaces it without asking. */
export function useLoaded<T>(read: () => Promise<T>): { state: Loaded<T>; again: () => Promise<void>; set: (value: T) => void } {
  const [state, setState] = useState<Loaded<T>>({ kind: 'loading' })
  const latest = useRef(read)
  latest.current = read
  const run = useRef(0)
  const again = useCallback(async () => {
    const mine = ++run.current
    try {
      const value = await latest.current()
      if (run.current === mine) setState({ kind: 'ready', value })
    } catch (e) {
      if (run.current === mine) setState((now) => (now.kind === 'ready' ? now : { kind: 'error', text: errorText(e) }))
    }
  }, [])
  const set = useCallback((value: T) => {
    run.current += 1
    setState({ kind: 'ready', value })
  }, [])
  useEffect(() => {
    void again()
    return () => {
      run.current += 1
    }
  }, [again])
  return { state, again, set }
}

/** A heading over a group of rows and the rows themselves. */
export function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div>
      <h3 className="px-4 md:px-7 pt-5 pb-1.5 text-[11px] font-semibold uppercase tracking-wider text-ink-3">{title}</h3>
      {children}
    </div>
  )
}

/** The grey rows of a page that is loading, or its error with "Try again". `inline` drops the page padding, for use inside a row. */
export function NotReady({ state, again, rows = 3, inline }: { state: Loaded<unknown>; again: () => Promise<void>; rows?: number; inline?: boolean }) {
  if (state.kind === 'ready') return null
  const pad = inline ? '' : 'px-4 md:px-7 py-4 '
  if (state.kind === 'error') {
    return (
      <div className={`${pad}flex flex-col items-start gap-3`}>
        <Note kind="error">{state.text}</Note>
        <BBButton type="button" size={inline ? 'sm' : 'md'} onClick={() => void again()}>Try again</BBButton>
      </div>
    )
  }
  return (
    <div className={`${pad}flex flex-col gap-3`} aria-busy="true" aria-label="Loading">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="h-4 rounded-sm bg-paper-3 animate-pulse" style={{ width: `${70 - i * 12}%` }} />
      ))}
    </div>
  )
}

/** What a person reads when a call failed. A page that knows better for a certain `code` says that instead. */
export function errorText(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.status === 0) return 'No connection. Check your internet and try again.'
    if (e.status === 429) return 'Too many attempts. Wait a moment and try again.'
    if (e.status >= 500) return 'Something went wrong on our side. Try again in a moment.'
  }
  return 'That did not work. Try again.'
}

/** "23 December 2026", in the words of the browser. */
export function day(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' })
}
