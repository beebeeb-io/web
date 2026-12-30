// The photos of the account: what the last visit left, or what the synced tree has of them, then the server's list; the
// days this browser kept of them, then their names.
import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError, getMediaFiles, listFiles, type DriveFile, type SyncNode } from '../../lib/api'
import { FRESH_MS, takeFirstRows } from '../../lib/first-rows'
import { useKeys } from '../../lib/key-context'
import { keepPhotoVisit, lastPhotoVisit } from '../../lib/last-visit'
import { cachedName, type ReadName } from '../../lib/name-cache'
import { getOfflineCacheScope } from '../../lib/offline-cache'
import { nextPhotoDays, type PhotoDays } from '../../lib/photo-days'
import { keepPhotoDays, readPhotoDays } from '../../lib/photo-days-store'
import { readNames } from '../../lib/read-names'
import { isRequestUpload } from '../../lib/request-row'
import { isSealedName } from '../../lib/sealed-name'
import { useSync } from '../../lib/sync-context'

/** How long a list that is there waits for the kept days: they come sooner, unless the store hangs. */
const KEPT_DAYS_MS = 500
/** Names are read in parts, so that a newer list ends the reading for the one before it. */
const READ_AT_ONCE = 500
/** After a list the server has this many times as long off as it took, but never longer than the second one. */
const REST_TIMES = 3
const REST_MAX_MS = 10_000
/** Changes in the tree are taken over once it is quiet for this long. */
const TREE_QUIET_MS = 500

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * Media files via /api/v1/files/media: every file the client flagged as media at the upload, also those whose type
 * is encrypted. The fallback sees only the root: it stands in for a missing endpoint, never for a failed request.
 */
async function fetchList(line: { again: boolean }): Promise<DriveFile[]> {
  const kept = takeFirstRows('media')
  if (kept) {
    try {
      const first = await kept.answer
      if (first) {
        // An old answer is used at once; a new list comes behind it.
        if (Date.now() - kept.askedAt > FRESH_MS) line.again = true
        return first.files
      }
    } catch {
      // Falls back to the questions of today.
    }
  }
  try {
    return await getMediaFiles()
  } catch (err) {
    if (!(err instanceof ApiError && err.status === 404)) throw err
    console.error('[Photos] /files/media failed, falling back to listFiles + is_media filter:', err)
    return (await listFiles(undefined, false)).filter((f) => f.is_media && !f.is_folder)
  }
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  const [one, other] = [a as Record<string, unknown>, b as Record<string, unknown>]
  for (const field in other) if (!sameValue(one[field], other[field])) return false
  for (const field in one) if (!(field in other)) return false
  return true
}

/** The new list with the shown rows in it that did not change; the shown list itself when it brought nothing new. */
function withShownRows(shown: DriveFile[], list: DriveFile[]): DriveFile[] {
  const known = new Map(shown.map((row) => [row.id, row]))
  const next = list.map((row) => {
    const before = known.get(row.id)
    return before && sameValue(before, row) ? before : row
  })
  return next.length === shown.length && next.every((row, i) => row === shown[i]) ? shown : next
}

const rowOf = (node: SyncNode): DriveFile => ({ ...node, chunk_count: node.chunk_count ?? 1 })

/**
 * The rows with what the tree knows better: the pictures of a photo come after its file, and a star comes from any
 * device. The same list when it knows nothing better.
 */
function withTree(files: DriveFile[], getNode: (id: string) => SyncNode | undefined): DriveFile[] {
  let changed = false
  const next = files.map((file) => {
    const node = getNode(file.id)
    if (!node) return file
    const same =
      (file.has_thumbnail || !node.has_thumbnail) &&
      (file.has_large_thumbnail || !node.has_large_thumbnail) &&
      !!file.is_starred === !!node.is_starred
    if (same) return file
    changed = true
    return {
      ...file,
      has_thumbnail: file.has_thumbnail || node.has_thumbnail,
      has_large_thumbnail: file.has_large_thumbnail || node.has_large_thumbnail,
      is_starred: node.is_starred,
    }
  })
  return changed ? next : files
}

/** Every name of the list when this tab has opened them all already, else null. */
function openNames(files: DriveFile[]): Map<string, ReadName> | null {
  const names = new Map<string, ReadName>()
  for (const file of files) {
    const name = cachedName(file.id, file.name_encrypted)
    if (name) names.set(file.id, name)
    else if (isRequestUpload(file) || isSealedName(file.name_encrypted)) return null
    else names.set(file.id, { name: file.name_encrypted, mimeType: null, takenMs: null })
  }
  return names
}

export interface PhotoList {
  files: DriveFile[]
  /** Filled in one go when every name was read. A row that can't be read now is not in it. */
  names: Map<string, ReadName>
  days: PhotoDays
  /** Only until something can be shown: a refresh leaves the grid on screen. */
  loading: boolean
  loadFailed: boolean
  /** For changes that come in: a burst of them is one list, and a long list has a rest after it. */
  reload: () => Promise<void>
  reloadNow: () => Promise<void>
  tryAgain: () => void
}

/** `picturesFirst` settles when the pictures on the screen are there: they and the names share one worker. */
export function usePhotoList(picturesFirst: () => Promise<void>): PhotoList {
  const { getFileKeyForFile, getMasterKey, isUnlocked } = useKeys()
  const keysRef = useRef({ getFileKeyForFile, getMasterKey })
  keysRef.current = { getFileKeyForFile, getMasterKey }
  const sync = useSync()
  const syncRef = useRef(sync)
  syncRef.current = sync

  const [before] = useState(lastPhotoVisit)
  const [files, setFiles] = useState<DriveFile[]>(before?.files ?? [])
  /** The list that is shown; null until the first one is there. */
  const filesRef = useRef<DriveFile[] | null>(before?.files ?? null)
  const [names, setNames] = useState<Map<string, ReadName>>(() => before?.named?.read ?? new Map())
  /** What `names` holds, and the list it was read for. */
  const namedRef = useRef<{ of: DriveFile[]; read: Map<string, ReadName> } | null>(before?.named ?? null)
  /** False when a row could not be read: the next refresh tries it again. */
  const allReadRef = useRef(before?.allRead ?? true)
  const [days, setDays] = useState<PhotoDays>(() => before?.days ?? new Map())
  const daysRef = useRef(days)
  const keptRef = useRef<Promise<void> | null>(before ? Promise.resolve() : null)
  const [loading, setLoading] = useState(!before)
  const [loadFailed, setLoadFailed] = useState(false)
  /** The account and the unlocking that the shown list belongs to, and the tree it was asked for with. */
  const fromRef = useRef(before && { scope: getOfflineCacheScope(), treeVersion: before.treeVersion })

  /** For the next visit. */
  const keep = useCallback(() => {
    if (!filesRef.current || !fromRef.current) return
    const { scope, treeVersion } = fromRef.current
    keepPhotoVisit({
      files: filesRef.current,
      named: namedRef.current,
      allRead: allReadRef.current,
      days: daysRef.current,
      treeVersion,
    }, scope)
  }, [])

  /** `known`: the days that a photo without one in its record falls back on. */
  const takeNames = useCallback((of: DriveFile[], read: Map<string, ReadName>, known = daysRef.current) => {
    namedRef.current = { of, read }
    allReadRef.current = of.every((file) => read.has(file.id))
    setNames(read)
    const next = nextPhotoDays(of, read, known)
    if (next !== daysRef.current) {
      daysRef.current = next
      setDays(next)
      keepPhotoDays(() => keysRef.current.getMasterKey(), next)
    }
    keep()
  }, [keep])

  const show = useCallback((list: DriveFile[]) => {
    filesRef.current = list
    setFiles(list)
    setLoading(false)
    // Names that are open already: in the right order from the first picture on.
    const open = openNames(list)
    if (open) takeNames(list, open)
    else keep()
  }, [takeNames, keep])

  const readKept = useCallback(() => {
    keptRef.current ??= readPhotoDays(() => keysRef.current.getMasterKey()).then((kept) => {
      if (kept.size === 0) return
      // The names were first, on a slow device. They know better, but a day that only the store has is not lost.
      if (namedRef.current) return takeNames(namedRef.current.of, namedRef.current.read, kept)
      daysRef.current = kept
      setDays(kept)
    })
    return keptRef.current
  }, [takeNames])

  /** One list at a time, with a rest after it: the list of a large library is heavy, and a burst asks for many. */
  const lineRef = useRef<{ running: boolean; again: boolean; gone: boolean; rest?: ReturnType<typeof setTimeout> }>({
    running: false,
    again: false,
    gone: false,
  })

  const load = useCallback(async () => {
    const from = { scope: getOfflineCacheScope(), treeVersion: syncRef.current.treeVersion }
    const kept = readKept()
    try {
      const list = await fetchList(lineRef.current)
      await Promise.race([kept, pause(KEPT_DAYS_MS)])
      fromRef.current = from
      setLoadFailed(false)
      const shown = filesRef.current
      const next = shown ? withShownRows(shown, list) : list
      if (next !== shown) show(next)
      // Nothing new, but a name that could not be read is tried again.
      else if (namedRef.current?.of === shown && !allReadRef.current) show([...next])
      else keep()
    } catch (err) {
      console.error('[Photos] Could not load the photos:', err)
      if (!filesRef.current) setLoadFailed(true)
    } finally {
      setLoading(false)
    }
  }, [readKept, show, keep])

  const reload = useCallback(async () => {
    const line = lineRef.current
    if (line.running || line.rest !== undefined) {
      line.again = true
      return
    }
    line.running = true
    const startedAt = performance.now()
    await load()
    line.running = false
    if (line.gone) return
    line.rest = setTimeout(() => {
      line.rest = undefined
      if (!line.again) return
      line.again = false
      void reload()
    }, Math.min(REST_MAX_MS, (performance.now() - startedAt) * REST_TIMES))
  }, [load])

  useEffect(() => {
    const line = lineRef.current
    line.gone = false
    // Back on the page with nothing changed since: the list of then is the list of now.
    const { status, treeComplete, treeVersion } = syncRef.current
    if (!before || status !== 'connected' || !treeComplete || treeVersion !== before.treeVersion) void reload()
    return () => {
      line.gone = true
      line.again = false
      clearTimeout(line.rest)
      line.rest = undefined
    }
  }, [before, reload])

  // The first visit: the kept days say which files of the tree are photos, so they are there before the server's list.
  // The saved copy of the tree is enough: the whole list comes later.
  useEffect(() => {
    if (filesRef.current || !isUnlocked || !sync.ready) return
    let here = true
    void readKept().then(() => {
      if (!here || filesRef.current) return
      const rows = syncRef.current.allNodes()
        .filter((node) => !node.is_folder && !node.is_trashed && daysRef.current.has(node.id))
        .map(rowOf)
      if (rows.length > 0) show(rows)
    })
    return () => { here = false }
  }, [isUnlocked, sync.ready, readKept, show])

  useEffect(() => {
    if (!sync.ready) return
    const quiet = setTimeout(() => {
      const shown = filesRef.current
      // Not while its names are being read: that would begin again.
      if (!shown || namedRef.current?.of !== shown) return
      const next = withTree(shown, syncRef.current.getNode)
      if (next === shown) return
      namedRef.current = { of: next, read: namedRef.current.read }
      filesRef.current = next
      setFiles(next)
      keep()
    }, TREE_QUIET_MS)
    return () => clearTimeout(quiet)
  }, [sync.ready, sync.treeVersion, names, keep])

  // The names, MIME types and days from the encrypted metadata. All photos go to their places together, when the last
  // name was read.
  useEffect(() => {
    if (!isUnlocked) {
      namedRef.current = null
      keptRef.current = null
      daysRef.current = new Map()
      setNames(new Map())
      setDays(daysRef.current)
      return
    }
    if (files.length === 0 || namedRef.current?.of === files) return
    let outdated = false
    void (async () => {
      await picturesFirst()
      const read = new Map<string, ReadName>()
      for (let at = 0; at < files.length; at += READ_AT_ONCE) {
        if (outdated) return
        const part = await readNames(files.slice(at, at + READ_AT_ONCE), (file) => keysRef.current.getFileKeyForFile(file))
        for (const [id, name] of part) read.set(id, name)
      }
      // A record that lost its day keeps the one that this browser kept.
      await Promise.race([keptRef.current, pause(KEPT_DAYS_MS)])
      if (!outdated) takeNames(files, read)
    })()
    return () => { outdated = true }
  }, [files, isUnlocked, picturesFirst, takeNames])

  /** Without the rest, for what the person asked for. */
  const reloadNow = useCallback(() => {
    const line = lineRef.current
    clearTimeout(line.rest)
    line.rest = undefined
    return reload()
  }, [reload])

  const tryAgain = useCallback(() => {
    setLoading(true)
    void reloadNow()
  }, [reloadNow])

  return { files, names, days, loading, loadFailed, reload, reloadNow, tryAgain }
}
