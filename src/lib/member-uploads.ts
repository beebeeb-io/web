/**
 * The uploads a member started in the shared folders of this tab. They live
 * here and not in the page: an upload goes on when the person opens another
 * folder, and its warning before leaving, its rows and what failed go with it.
 */
import { useCallback, useSyncExternalStore } from 'react'
import { startLeaveWarning } from '../hooks/use-leave-warning'
import {
  memberUploadFiles,
  memberUploadTasks,
  type MemberContext,
  type MemberUploadResult,
  type MemberUploadTask,
  type PickedFile,
} from './member-write'
import { userFriendlyError } from './user-friendly-error'

export interface UploadRow {
  name: string
  percent: number
  /** It did not make it; the row stays until the next upload. */
  notSent?: boolean
  /** Everything was sent, but no answer came: the file may have arrived. */
  unsure?: boolean
}

export interface MemberUploads {
  rows: UploadRow[]
  running: boolean
  /** What went wrong in the last upload. */
  problem: string | null
  /** Goes up each time an upload ends, so an open page can read its list again. */
  ended: number
}

const NONE: MemberUploads = { rows: [], running: false, problem: null, ended: 0 }
const uploads = new Map<string, MemberUploads>()
/** The files that can be tried again, per folder. */
const unsent = new Map<string, MemberUploadTask[]>()
const pages = new Map<string, Set<() => void>>()

function update(place: string, change: Partial<MemberUploads>): void {
  uploads.set(place, { ...(uploads.get(place) ?? NONE), ...change })
  for (const notify of pages.get(place) ?? []) notify()
}

/** `place` is one person in one shared folder: the account and the invite. */
export function useMemberUploads(place: string): MemberUploads {
  const subscribe = useCallback((notify: () => void) => {
    const open = pages.get(place) ?? new Set()
    pages.set(place, open.add(notify))
    return () => {
      open.delete(notify)
    }
  }, [place])
  return useSyncExternalStore(subscribe, () => uploads.get(place) ?? NONE)
}

/** Whether a page that shows this folder's uploads is on screen. */
export function memberUploadsOnScreen(place: string): boolean {
  return (pages.get(place)?.size ?? 0) > 0
}

/** Only for a file on its own: one in a folder belongs to the folder that upload made. */
const sameFile = (a: PickedFile, b: PickedFile) =>
  !a.relativePath.includes('/') && a.relativePath === b.relativePath && a.file.size === b.file.size && a.file.lastModified === b.file.lastModified

/** What the person reads about the files that are not there. */
export function uploadProblem(result: MemberUploadResult, unreadable: string[]): string | null {
  if (result.refusal && result.added === 0) return userFriendlyError(result.refusal)
  const unsure = result.failed.filter((task) => task.unsure).map((task) => task.relativePath)
  const missing = [...result.failed.filter((task) => !task.unsure).map((task) => task.relativePath), ...unreadable]
  const count = missing.length
  return [
    count > 0 ? `${count} file${count !== 1 ? 's' : ''} could not be uploaded: ${missing.join(', ')}.` : '',
    unsure.length > 0
      ? `The connection dropped, so it isn't clear whether ${unsure.length !== 1 ? 'these files' : 'this file'} arrived: ${unsure.join(', ')}. Try again checks that first and never sends a file twice.`
      : '',
    result.reason ?? '',
  ].filter(Boolean).join(' ') || null
}

/**
 * Sends files into `parentId` (null: the shared folder itself), or without
 * `picked` what is left of the last upload. Null when one is still running.
 */
export async function runMemberUpload(
  place: string,
  ctx: MemberContext,
  picked?: { parentId: string | null; files: PickedFile[]; unreadable?: string[] },
): Promise<MemberUploadResult | null> {
  if (uploads.get(place)?.running) return null
  const left = unsent.get(place) ?? []
  let tasks = left
  if (picked) {
    // The same file picked again goes on where it stopped: it may have arrived.
    const parentId = picked.parentId ?? ctx.folderId
    tasks = memberUploadTasks(parentId, picked.files).map(
      (task) => left.find((old) => old.sent && old.batch.parentId === parentId && sameFile(old, task)) ?? task,
    )
  }
  const percent = tasks.map(() => 0)
  const rows = () => tasks.map((task, at) => ({ name: task.relativePath, percent: percent[at] }))
  const stopWarning = startLeaveWarning()
  update(place, { rows: rows(), running: true, problem: null })
  let result: MemberUploadResult = { added: 0, failed: tasks }
  try {
    result = await memberUploadFiles(ctx, tasks, (task, p) => {
      percent[tasks.indexOf(task)] = p.stage === 'Done' ? 100 : Math.max(0, Math.min(99, Math.round(p.progress)))
      update(place, { rows: rows() })
    })
    return result
  } finally {
    stopWarning()
    unsent.set(place, result.failed)
    update(place, {
      rows: result.failed.map((task) => ({
        name: task.relativePath,
        percent: 0,
        ...(task.unsure ? { unsure: true } : { notSent: true }),
      })),
      running: false,
      problem: uploadProblem(result, picked?.unreadable ?? []),
      ended: (uploads.get(place)?.ended ?? 0) + 1,
    })
  }
}
