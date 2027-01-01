// The quiet "Get started" card above the drive's list: one guide in place of the
// old board and spotlight. It reads and writes the same `welcome_tour`
// preference (`seen`, `completed` with `upload`, `share`, `device`).
import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { BBButton, Icon } from '@beebeeb/shared'
import { getIncomingInvites, listClientDevices, type ShareInvite } from '../../lib/api'
import { sameAccount } from '../../lib/account-known'

export const START_CARD_TITLE = 'Get started'
export const START_CARD_ROWS = {
  upload: 'Put your first file here',
  share: 'Send somebody a link',
  device: 'Get Beebeeb on your phone or computer',
} as const
export const START_CARD_OPEN = 'Open'
export const START_CARD_DOWNLOAD_URL = 'https://beebeeb.io/download'

/** A card for an account older than this that never saw a guide is never shown. */
export const NEVER_SEEN_DAYS_MS = 30 * 24 * 60 * 60 * 1000

export interface StartCardPref {
  seen?: boolean
  completed?: string[]
}

/** True when the Get started card stands above the list. */
export function startCardVisible(
  pref: StartCardPref | null | undefined,
  createdAt: string | undefined,
  firstFilesOpen: boolean,
): boolean {
  if (firstFilesOpen) return false
  // Whoever closed the old board (seen: true) never sees the card.
  if (pref?.seen === true) return false
  // Reopened from Settings: seen: false, shown also for an older account.
  if (pref?.seen === false) return true
  // Never saw a guide: only for an account younger than 30 days.
  if (!createdAt) return false
  const age = Date.now() - new Date(createdAt).getTime()
  return Number.isFinite(age) && age < NEVER_SEEN_DAYS_MS
}

/** The folder somebody shared with this person: the invites the Shared page reads. */
export function sharedFolderInvite(invites: ShareInvite[]): ShareInvite | null {
  return (
    invites.find(
      (invite) =>
        invite.is_folder_share === true &&
        invite.status === 'approved' &&
        !!invite.sender_email,
    ) ?? null
  )
}

/** F5: the finished upload's card with the send line waits until the first link is made, for exactly one file. */
export function sendLineVisible(completed: Set<string>, uploadedCount: number): boolean {
  return !completed.has('share') && uploadedCount === 1
}

interface StartCardProps {
  firstFilesOpen: boolean
  seen: boolean | undefined
  createdAt: string | undefined
  completed: Set<string>
  onUpload: () => void
  onShare: () => void
  onClose: () => void
  markTourStepDone: (id: string) => void
}

export function StartCard({
  firstFilesOpen,
  seen,
  createdAt,
  completed,
  onUpload,
  onShare,
  onClose,
  markTourStepDone,
}: StartCardProps) {
  const navigate = useNavigate()
  const [invite, setInvite] = useState<ShareInvite | null>(null)
  const [closed, setClosed] = useState(false)
  const shown = !closed && startCardVisible({ seen }, createdAt, firstFilesOpen)

  // The shared folder line comes from the invites that the Shared page reads.
  const invitesRead = useRef(false)
  useEffect(() => {
    if (!shown || invitesRead.current) return
    let left = false
    const mine = sameAccount()
    getIncomingInvites()
      .then((invites) => {
        if (left || !mine()) return
        invitesRead.current = true
        setInvite(sharedFolderInvite(invites))
      })
      .catch(() => {})
    return () => {
      left = true
    }
  }, [shown, createdAt])

  // The device tick is real: an app of this account stands on the list of devices.
  const markedDevice = useRef(false)
  useEffect(() => {
    if (!shown || completed.has('device') || markedDevice.current) return
    let left = false
    const mine = sameAccount()
    listClientDevices()
      .then(({ devices }) => {
        if (left || !mine() || markedDevice.current || devices.length === 0) return
        markedDevice.current = true
        markTourStepDone('device')
      })
      .catch(() => {})
    return () => {
      left = true
    }
  }, [shown, completed, markTourStepDone])

  if (!shown) return null

  function close() {
    setClosed(true)
    onClose()
  }

  function circle(done: boolean) {
    return (
      <span
        className={`grid h-5 w-5 flex-none place-items-center rounded-full ${
          done ? 'border-[1.5px] border-transparent' : 'border-[1.5px] border-line-2'
        }`}
        style={done ? {backgroundColor: 'var(--color-green)', color: 'var(--color-on-amber)'} : undefined}
      >
        {done && <Icon name="check" size={11} />}
      </span>
    )
  }

  function chevron() {
    return (
      <span className="ml-auto text-ink-3">
        <Icon name="chevron-right" size={12} />
      </span>
    )
  }

  const rowClass = (done: boolean, top: boolean) =>
    `flex min-h-[48px] w-full items-center gap-3 px-4 py-[9px] text-left text-[13px] leading-[18px] md:min-h-[42px] ${
      top ? 'border-t border-line' : ''
    } ${done ? 'text-ink-3' : 'text-ink hover:bg-paper-2/60'} focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber`

  const rows = [
    { id: 'upload' as const, text: START_CARD_ROWS.upload, go: onUpload },
    { id: 'share' as const, text: START_CARD_ROWS.share, go: onShare },
  ]

  const deviceDone = completed.has('device')
  const deviceInner = (
    <>
      {circle(deviceDone)}
      <span className="min-w-0 flex-1 text-left">{START_CARD_ROWS.device}</span>
      {!deviceDone && chevron()}
    </>
  )

  return (
    <section
      className="mx-3 mt-3 mb-3.5 flex-none rounded-[10px] border border-line bg-paper md:mx-5 md:mt-3.5 md:mb-4"
      data-testid="start-card"
      aria-label={START_CARD_TITLE}
    >
      <header className="flex items-center pl-4 pr-0 pt-2.5 pb-1 text-[13px] leading-5 font-semibold text-ink md:pr-2">
        <span>{START_CARD_TITLE}</span>
        <button
          type="button"
          aria-label="Close"
          data-testid="start-card-close"
          onClick={close}
          className="-my-2 ml-auto grid h-11 w-11 place-items-center rounded text-ink-3 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber md:my-0 md:h-7 md:w-7"
        >
          <Icon name="x" size={13} />
        </button>
      </header>

      {invite && invite.sender_email && (
        <div
          data-testid="start-row-invite"
          className="flex min-h-[48px] w-full items-center gap-3 px-4 py-[9px] text-[13px] leading-[18px] md:min-h-[42px]"
        >
          <span className="grid h-5 w-5 flex-none place-items-center text-amber-deep">
            <Icon name="users" size={15} />
          </span>
          <span className="min-w-0 flex-1 text-ink [overflow-wrap:anywhere]">{invite.sender_email} shared a folder with you</span>
          <BBButton
            type="button"
            size="sm"
            className="flex-none"
            onClick={() => navigate(`/shared-folder/${invite.file_id}?invite=${invite.id}`)}
          >
            {START_CARD_OPEN}
          </BBButton>
        </div>
      )}

      {rows.map((row, index) => {
        const done = completed.has(row.id)
        const inner = (
          <>
            {circle(done)}
            <span className="min-w-0 flex-1 text-left">{row.text}</span>
            {!done && chevron()}
          </>
        )
        return done ? (
          <div
            key={row.id}
            data-testid={`start-row-${row.id}`}
            data-done="true"
            className={rowClass(true, !!invite || index > 0)}
          >
            {inner}
          </div>
        ) : (
          <button
            key={row.id}
            type="button"
            data-testid={`start-row-${row.id}`}
            data-done="false"
            onClick={row.go}
            className={rowClass(false, !!invite || index > 0)}
          >
            {inner}
          </button>
        )
      })}

      {deviceDone ? (
        <div data-testid="start-row-device" data-done="true" className={rowClass(true, true)}>
          {deviceInner}
        </div>
      ) : (
        <a
          data-testid="start-row-device"
          data-done="false"
          href={START_CARD_DOWNLOAD_URL}
          className={rowClass(false, true)}
        >
          {deviceInner}
        </a>
      )}
    </section>
  )
}
