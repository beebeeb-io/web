// The first list of a page, asked beside who is signed in. Kept in memory only, as the server sends it.
import { getAuthStamp, type AuthStamp, type DriveFile } from '@beebeeb/shared'
import { getMediaFiles, getToken, listFilesPage } from './api'

/** A question for the same address within this time is not sent again. */
export const FRESH_MS = 5_000
/** How long an answer can wait to be taken. */
const KEEP_MS = 60_000

const FOLDER_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

export interface FirstRows {
  files: DriveFile[]
  nextCursor: string | null
}

interface Held {
  key: string
  stamp: AuthStamp
  askedAt: number
  answer: Promise<FirstRows | null>
}

let kept: Held | null = null

/**
 * Asks the list of the address now, beside the question who is signed in. Only `/` and `/photos` ask,
 * and nothing is asked while a legacy token is still being turned into the session.
 */
export function askFirstRows(pathname: string, search: string): void {
  if (getToken()) return
  let key: string
  let start: () => Promise<FirstRows>
  if (pathname === '/') {
    const folder = new URLSearchParams(search).get('folder')
    if (folder !== null && folder !== '' && !FOLDER_ID.test(folder)) return
    const id = folder ?? ''
    key = id ? `folder:${id}` : 'folder:'
    start = () =>
      listFilesPage({ parentId: id || undefined, trashed: false, limit: 500 }).then(
        ({ files, next_cursor }) => ({ files, nextCursor: next_cursor }),
      )
  } else if (pathname === '/photos') {
    key = 'media'
    start = () => getMediaFiles().then((files) => ({ files, nextCursor: null }))
  } else {
    return
  }
  if (kept && kept.key === key && Date.now() - kept.askedAt < FRESH_MS) return
  let answer: Promise<FirstRows | null>
  try {
    answer = start().catch(() => null)
  } catch {
    answer = Promise.resolve(null)
  }
  kept = { key, stamp: getAuthStamp(), askedAt: Date.now(), answer }
}

function sameLogin(stamp: AuthStamp): boolean {
  const now = getAuthStamp()
  if (now.generation === stamp.generation) return true
  // The first answer of `/auth/me`: the tab knew no account and now knows one.
  return stamp.userId === null && now.generation === stamp.generation + 1 && now.userId !== null
}

/** The kept answer for this key and when it was asked, once. Another key, an old answer or a changed login gives null. */
export function takeFirstRows(key: string): { answer: Promise<FirstRows | null>; askedAt: number } | null {
  const held = kept
  if (!held || held.key !== key) return null
  kept = null
  if (Date.now() - held.askedAt > KEEP_MS) return null
  if (!sameLogin(held.stamp)) return null
  return { answer: held.answer, askedAt: held.askedAt }
}

/** Drops what was kept, for a sign-out or another account on this browser. */
export function forgetFirstRows(): void {
  kept = null
}
