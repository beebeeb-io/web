// Small pieces the account cards share. The card itself is AuthShellFrame (the same frame as every
// other sign-in screen); buttons, inputs and chips are the shared BB components.
import type { ReactNode } from 'react'
import { Icon, type IconName } from '@beebeeb/shared'

export type Tone = 'amber' | 'red' | 'green' | 'neutral'

const TONES: Record<Tone, { box: string; icon: string }> = {
  amber: { box: 'bg-amber-bg border-amber/30 text-ink', icon: 'text-amber-deep' },
  red: { box: 'bg-red/5 border-red/20 text-red', icon: 'text-red' },
  green: { box: 'bg-green/5 border-green/15 text-ink-2', icon: 'text-green' },
  neutral: { box: 'bg-paper-2 border-line text-ink-2', icon: 'text-ink-2' },
}

/** A boxed sentence with an icon: a warning, an error, a result. */
export function Notice({ tone, icon, children, className = '' }: { tone: Tone; icon: IconName; children: ReactNode; className?: string }) {
  const t = TONES[tone]
  return (
    <div role={tone === 'red' ? 'alert' : 'status'} className={`flex items-start gap-2.5 px-3.5 py-3 rounded-md border ${t.box} ${className}`}>
      <Icon name={icon} size={14} className={`shrink-0 mt-[3px] ${t.icon}`} />
      <p className="text-xs leading-relaxed">{children}</p>
    </div>
  )
}

/** The quiet text action under a card's buttons ("Back to Devices", "Type another code"). */
export function TextAction({ children, onClick, href }: { children: ReactNode; onClick?: () => void; href?: string }) {
  const cls =
    'block w-full mt-4 text-center text-xs text-ink-3 hover:text-ink-2 transition-colors rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-deep'
  if (href) return <a href={href} className={cls}>{children}</a>
  return <button type="button" onClick={onClick} className={cls}>{children}</button>
}

/** A labelled box of rows: "Measured by Beebeeb" and the like. */
export function FactTable({ title, rows }: { title: string; rows: { label: string; value: ReactNode; tone?: 'red'; mono?: boolean; nowrap?: boolean }[] }) {
  return (
    <div className="min-w-0">
      <h3 className="text-xs font-medium text-ink-2 mb-1.5">{title}</h3>
      <dl className="border border-line rounded-md divide-y divide-line bg-paper">
        {rows.map((r) => (
          <div key={r.label} className="flex items-baseline justify-between gap-3 px-3 py-2.5 text-[13px]">
            <dt className="text-ink-3 shrink-0">{r.label}</dt>
            <dd className={`text-right min-w-0 break-words ${r.tone === 'red' ? 'text-red' : 'text-ink'} ${r.mono ? 'font-mono text-[12px]' : ''} ${r.nowrap ? 'whitespace-nowrap' : ''}`}>{r.value}</dd>
          </div>
        ))}
      </dl>
    </div>
  )
}
