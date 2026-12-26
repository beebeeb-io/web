// The one-time backup codes of two-factor authentication, with copy, download and "I've saved these".
import { useState } from 'react'
import { BBButton, Icon } from '@beebeeb/shared'
import { Note } from './parts'

function codesText(codes: string[]): string {
  const lines = codes.map((c, i) => `${String(i + 1).padStart(2, '0')}. ${c}`).join('\n')
  return `Beebeeb backup codes\n\n${lines}\n\nEach code works once.`
}

function downloadCodes(codes: string[]) {
  const blob = new Blob([codesText(codes)], { type: 'text/plain' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = 'beebeeb-backup-codes.txt'
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function BackupCodes({ codes, onSaved, onDone }: { codes: string[]; onSaved: () => void; onDone: () => void }) {
  const [copied, setCopied] = useState(false)
  const [copyError, setCopyError] = useState(false)

  const copy = async () => {
    setCopyError(false)
    try {
      await navigator.clipboard.writeText(codesText(codes))
      setCopied(true)
      onSaved()
      setTimeout(() => { navigator.clipboard.writeText('').catch(() => {}) }, 60000)
    } catch {
      setCopyError(true)
    }
  }

  return (
    <div className="flex flex-col gap-3 max-w-[460px]">
      <Note>These codes are shown only once. Keep them in a password manager or on paper. Each code signs you in once if you lose your authenticator app.</Note>
      <div className="p-4 bg-paper-2 border border-line rounded-lg">
        <div className="grid grid-cols-2 gap-x-6 gap-y-2">
          {codes.map((c, i) => (
            <div key={c} className="flex items-baseline gap-2">
              <span className="font-mono text-[10px] text-ink-4 w-4 text-right select-none">{i + 1}.</span>
              <span className="font-mono text-[14px] font-medium text-ink tracking-wide">{c}</span>
            </div>
          ))}
        </div>
        <div className="mt-3 pt-3 border-t border-line flex flex-wrap items-center gap-2">
          <BBButton type="button" size="sm" variant="ghost" onClick={() => void copy()} className="gap-1.5">
            <Icon name="copy" size={11} />
            Copy
          </BBButton>
          <BBButton type="button" size="sm" variant="ghost" onClick={() => { downloadCodes(codes); onSaved() }} className="gap-1.5">
            <Icon name="download" size={11} />
            Download
          </BBButton>
        </div>
      </div>
      {copied && <p className="text-[11px] text-green-text">Copied to the clipboard. Paste them where you keep them, then copy something else.</p>}
      {copyError && <Note kind="error">Could not copy. Select the codes and copy them by hand, or download them.</Note>}
      <div>
        <BBButton type="button" size="sm" variant="amber" onClick={onDone}>I've saved these codes</BBButton>
      </div>
    </div>
  )
}
