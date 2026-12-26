// What a page showed last, so that coming back to it shows the same at once; the page asks for the list of now behind
// it. In memory only: a lock and signing out empty it (`clearThumbnailCache`).
import type { DriveFile } from './api'
import type { ReadName } from './name-cache'
import { getOfflineCacheScope, isCurrentOfflineCacheScope } from './offline-cache'
import type { PhotoDays } from './photo-days'

export interface PhotoVisit {
  files: DriveFile[]
  /** The names, and the list they were read for. */
  named: { of: DriveFile[]; read: Map<string, ReadName> } | null
  /** False when a name of that list could not be read. */
  allRead: boolean
  days: PhotoDays
  /** Of the synced tree when `files` was asked for: a newer one says that something changed since. */
  treeVersion: number
}

/** The first photo on the screen, and how far its row is from the upper edge; null at the top of the list. */
export interface PhotoPlace {
  first: { id: string; offset: number } | null
}

type Scope = ReturnType<typeof getOfflineCacheScope>

let last: { visit: PhotoVisit; scope: Scope } | null = null
let place: PhotoPlace = { first: null }
const lists = new Map<string, { files: DriveFile[]; scope: Scope }>()

export function lastPhotoVisit(): PhotoVisit | null {
  return last && isCurrentOfflineCacheScope(last.scope) ? last.visit : null
}

/** Does nothing when the vault was locked or another account signed in since `scope` was taken. */
export function keepPhotoVisit(visit: PhotoVisit, scope: Scope): void {
  if (isCurrentOfflineCacheScope(scope)) last = { visit, scope }
}

/** The grid writes the place in it while the person scrolls. */
export function photoPlace(): PhotoPlace {
  return place
}

/** The rows that a page with a plain list showed last, null when there are none. */
export function lastRows(page: 'recent' | 'starred'): DriveFile[] | null {
  const kept = lists.get(page)
  return kept && isCurrentOfflineCacheScope(kept.scope) ? kept.files : null
}

/** Does nothing when the vault was locked or another account signed in since `scope` was taken. */
export function keepRows(page: 'recent' | 'starred', files: DriveFile[], scope: Scope): void {
  if (isCurrentOfflineCacheScope(scope)) lists.set(page, { files, scope })
}

export function forgetVisits(): void {
  last = null
  place = { first: null }
  lists.clear()
}
