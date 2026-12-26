// The /settings/delete-account page: asks for the email with the link that confirms the deletion.
import { useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { Icon } from '@beebeeb/shared'
import { BBButton } from '@beebeeb/shared'
import { BBInput } from '@beebeeb/shared'
import { BBCheckbox } from '@beebeeb/shared'
import { DeleteRequestSent, useDeleteRequest } from '../components/delete-request'
import { DELETE_AFTER_CONFIRM } from '../lib/account-delete-link'
import { alreadyScheduledText } from '../lib/account-deletion'

const deletionItems: [string, string][] = [
  ['All files and versions', 'Encrypted blobs shredded from all regions'],
  ['All shared links', 'Links stop working'],
  ['Access for team members', 'All workspace memberships revoked'],
]

export function DeleteAccount() {
  const navigate = useNavigate()
  const [confirmation, setConfirmation] = useState('')
  const [understood, setUnderstood] = useState(false)
  const { ask, askNewLink, sending, stop, stopping, sent, error, scheduled, dialogs } = useDeleteRequest()

  const canAsk = confirmation === 'DELETE' && understood && !sending

  return (
    <div className="min-h-screen flex items-center justify-center bg-paper p-xl">
      {dialogs}
      <div className="w-full max-w-[480px] bg-paper border border-line-2 rounded-xl shadow-3 overflow-hidden">
        {/* Header */}
        <div className="px-xl py-lg border-b border-line">
          <div className="flex items-center gap-2">
            <Icon name="trash" size={14} className="text-red-text" />
            <h2 className="text-lg font-bold text-ink">Delete your account</h2>
          </div>
          {!scheduled && (
            <p className="text-[13px] text-ink-3 mt-1">
              We email you a link to confirm. Nothing is deleted until you confirm with that link.
            </p>
          )}
        </div>

        {/* Body */}
        <div className="p-xl">
          {scheduled ? (
            <p className="mb-lg text-[13px] text-ink-2 leading-relaxed">{alreadyScheduledText(scheduled)}</p>
          ) : sent ? (
            <div className="mb-lg">
              <DeleteRequestSent sent={sent} onStop={stop} stopping={stopping} disabled={sending} />
            </div>
          ) : (
            <>
              {/* Warning banner */}
              <div className="px-3.5 py-3 rounded-lg border border-red-border bg-red-bg mb-lg">
                <p className="text-[12.5px] leading-relaxed text-red-text">
                  {DELETE_AFTER_CONFIRM}
                </p>
              </div>

              {/* What gets deleted */}
              <div className="mb-lg">
                <div className="text-[10px] font-semibold uppercase tracking-wider text-ink-3 mb-2">
                  What gets deleted
                </div>
                {deletionItems.map(([label, detail], i) => (
                  <div
                    key={i}
                    className={`flex items-center gap-2.5 py-[7px] ${
                      i < deletionItems.length - 1 ? 'border-b border-line' : ''
                    }`}
                  >
                    <Icon name="trash" size={12} className="text-ink-3 shrink-0" />
                    <span className="text-[13px] text-ink flex-1">{label}</span>
                    <span className="text-[11px] font-mono text-ink-3">{detail}</span>
                  </div>
                ))}
                <p className="mt-2 text-[12.5px] text-ink-3 leading-relaxed">
                  What we keep: invoices and payment records for as long as the law requires, and some log lines about
                  your account, such as the proof that you asked for the deletion.
                </p>
              </div>

              {/* Type DELETE */}
              <div className="mb-md">
                <label htmlFor="delete-account-confirmation" className="block text-xs font-medium text-ink-2 mb-1.5">
                  Type DELETE to confirm
                </label>
                <BBInput
                  id="delete-account-confirmation"
                  value={confirmation}
                  onChange={(e) => setConfirmation(e.target.value)}
                  placeholder="DELETE"
                  className="font-mono font-semibold"
                />
              </div>

              {/* Checkbox */}
              <div className="mb-lg">
                <BBCheckbox
                  checked={understood}
                  onChange={setUnderstood}
                  label="I understand my files are encrypted and cannot be recovered after deletion."
                />
              </div>
            </>
          )}

          {/* Error */}
          {error && (
            <div role="alert" className="mb-md px-3 py-2 bg-red/10 border border-red/20 rounded-md text-xs text-red-text">
              {error.message}
              {error.billing && (
                <>
                  {' '}
                  <Link to="/settings/billing" className="font-medium underline">
                    Go to billing
                  </Link>
                </>
              )}
            </div>
          )}

          {/* Buttons */}
          <div className="flex gap-2.5">
            <BBButton size="lg" className="flex-1 justify-center" onClick={() => navigate(-1)}>
              {sent || scheduled ? 'Back' : 'Cancel'}
            </BBButton>
            {scheduled ? null : sent ? (
              <BBButton size="lg" className="flex-1 justify-center" onClick={askNewLink} disabled={sending || stopping}>
                {sending ? 'Sending...' : 'Ask for a new link'}
              </BBButton>
            ) : (
              <BBButton variant="danger" size="lg" className="flex-1 justify-center" onClick={ask} disabled={!canAsk}>
                {sending ? 'Sending...' : 'Email me the link'}
              </BBButton>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
