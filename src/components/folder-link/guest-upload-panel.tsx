/**
 * Task 2237b — the guest upload panel.
 *
 * Batches queue behind the one uploading, sequential uploads, and every row
 * keeps its own state so a rejection is never silent. The name prompt is asked
 * once per browser per folder; skipping is remembered for the session.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { BBButton } from '@beebeeb/shared'
import { Icon } from '../icons'
import { useBrowseFiles, useBrowseFolders, type FolderFile } from '../upload-zone'
import type { FolderAccessLevel, Proof } from '../../lib/folder-link-types'
import {
  rejectMessage,
  uploadGuestFiles,
  type GuestFolders,
  type GuestRejectReason,
  type GuestUploadState,
  type GuestUploadTask,
} from '../../lib/guest-upload'
import { readActorName, readActorNameCiphertext, storeActorName, storeActorNameSkipped } from '../../lib/guest-actor-name'
import { listNames, UNREADABLE_FILE } from '../../lib/bulk-outcome'
import { useLeaveWarning } from '../../hooks/use-leave-warning'
import { ActorNamePrompt } from './actor-name-prompt'

/** The panel does not exist for a view-only link. */
export function panelVisible(level: FolderAccessLevel): boolean {
  return level === 'add' || level === 'edit'
}

export function shouldAskActorName(args: {
  level: FolderAccessLevel
  storedName: string | null
  asked: boolean
}): boolean {
  return panelVisible(args.level) && args.storedName === null && !args.asked
}

/**
 * What the next batch does: ask for a name first (once per browser and
 * folder), or upload, carrying the sealed name on EVERY batch so each
 * contribution is attributed, not only the first one.
 */
export function decideBatch(args: {
  level: FolderAccessLevel
  storedName: string | null
  asked: boolean
  encryptedName: string | null
}): { kind: 'ask' } | { kind: 'run'; actorNameEncrypted: string | null } {
  if (shouldAskActorName(args)) return { kind: 'ask' }
  return { kind: 'run', actorNameEncrypted: args.encryptedName }
}

/** One label per row state; the rejection copy comes from the engine. */
export function rowLabel(state: GuestUploadState): string {
  switch (state.name) {
    case 'queued':
      return 'Queued'
    case 'uploading':
      return `Uploading ${state.percent}%`
    case 'waiting':
      return 'Waiting for connection'
    case 'added':
      return 'Added'
    case 'rejected':
      return rejectMessage(state.reason)
  }
}

export function tasksFromFolderFiles(entries: FolderFile[]): GuestUploadTask[] {
  return entries.map((entry) => ({ file: entry.file, relativePath: entry.relativePath }))
}

export function tasksFromFiles(files: File[]): GuestUploadTask[] {
  return files.map((file) => ({ file, relativePath: null }))
}

/** Files that belong together, and the folder they were dropped or picked in. */
export interface GuestBatch {
  parentId: string | null
  tasks: GuestUploadTask[]
  /** The folders this batch made, kept for Try again. */
  folders?: GuestFolders
}

/** Files added while another batch is running wait behind it. */
export function appendBatch(pending: GuestBatch[], batch: GuestBatch): GuestBatch[] {
  return [...pending, batch]
}

const RETRYABLE_REASONS: ReadonlySet<GuestRejectReason> = new Set(['network', 'busy', 'rate'])

/** The refused files that can go again, grouped by the batch they came from, else by its folder. */
export function retryBatches(
  rows: ReadonlyMap<GuestUploadTask, GuestUploadState>,
  parents: ReadonlyMap<GuestUploadTask, string | null>,
  made?: ReadonlyMap<GuestUploadTask, GuestFolders>,
): GuestBatch[] {
  const batches = new Map<GuestFolders | string | null, GuestBatch>()
  for (const [task, state] of rows) {
    if (state.name !== 'rejected' || !RETRYABLE_REASONS.has(state.reason)) continue
    const parentId = parents.get(task) ?? null
    const folders = made?.get(task)
    const key = folders ?? parentId
    const batch = batches.get(key) ?? { parentId, tasks: [], ...(folders ? { folders } : {}) }
    batch.tasks.push(task)
    batches.set(key, batch)
  }
  return [...batches.values()]
}

const QUEUED: GuestUploadState = { name: 'queued' }

/** One file of the batch; the others stay as they are while it goes on. */
const UploadLine = memo(function UploadLine({ task, state }: { task: GuestUploadTask; state: GuestUploadState }) {
  const rejected = state.name === 'rejected'
  const progress = state.name === 'uploading' || state.name === 'waiting'
  return (
    <li
      className="relative flex items-center justify-between gap-3 px-3 py-2 text-[13px] [content-visibility:auto] [contain-intrinsic-size:auto_36px] md:px-4"
      data-state={state.name}
    >
      <span className="flex min-w-0 items-center gap-2">
        <Icon name={state.name === 'added' ? 'check' : 'file'} size={13} className={state.name === 'added' ? 'shrink-0 text-green-text' : 'shrink-0 text-ink-3'} />
        <span className="min-w-0 truncate">{task.relativePath ?? task.file.name}</span>
      </span>
      <span className={rejected ? 'shrink-0 text-ink-2' : 'shrink-0 font-mono text-[11px] tabular-nums text-ink-3'}>
        {rowLabel(state)}
      </span>
      {progress ? (
        <span
          aria-hidden="true"
          className="absolute bottom-0 left-0 h-[2px] bg-amber transition-[width] duration-200"
          style={{ width: `${state.percent}%` }}
        />
      ) : null}
    </li>
  )
})

export function GuestUploadPanel(props: {
  token: string
  folderId: string
  folderKey: Uint8Array
  proof: Proof | null
  level: FolderAccessLevel
  parentId: string | null
  siblingNames: Map<string, string>
  onUploaded: () => void
  queue: GuestUploadTask[]
  setQueue: (tasks: GuestUploadTask[]) => void
  /** Files dropped anywhere on the page; each new `seq` starts one batch. */
  dropped?: (GuestBatch & { seq: number; unreadable?: string[] }) | null
}) {
  const visible = panelVisible(props.level)
  // Per task, not per name: one batch can hold two files with the same name.
  const [rows, setRows] = useState<Map<GuestUploadTask, GuestUploadState>>(new Map())
  const [busy, setBusy] = useState(false)
  const [promptOpen, setPromptOpen] = useState(false)
  /** What waits for the guest's name or for the running upload; empty once sent. */
  const pending = useRef<GuestBatch[]>([])
  /** The folder each task was dropped in, kept for Try again after the run. */
  const taskParents = useRef(new Map<GuestUploadTask, string | null>())
  /** The folders made for each task's batch, kept for Try again after the run. */
  const taskFolders = useRef(new Map<GuestUploadTask, GuestFolders>())
  /** The tasks shown in the list; kept in step with `props.setQueue`. */
  const queueRef = useRef<GuestUploadTask[]>([])
  // The stored name is read from localStorage asynchronously; a drop that
  // arrives before the read resolves must not be mistaken for a first visit
  // and pop the prompt again on every reload.
  const nameRead = useRef<Promise<void>>(Promise.resolve())
  const storedNameRef = useRef<string | null>(null)
  const encryptedNameRef = useRef<string | null>(null)
  const askedRef = useRef(false)
  const [error, setError] = useState<string | null>(null)
  /** Dropped items this browser could not read; they are in no row below. */
  const [unreadable, setUnreadable] = useState<string[]>([])
  // Read by `start`, which a drop can reach before `busy` has rendered.
  const busyRef = useRef(false)

  useLeaveWarning(busy)

  useEffect(() => {
    if (!visible) return
    let live = true
    nameRead.current = Promise.all([
      readActorName(props.folderId, props.folderKey),
      readActorNameCiphertext(props.folderId, props.folderKey),
    ])
      .then(([name, encrypted]) => {
        if (!live) return
        storedNameRef.current = name
        encryptedNameRef.current = encrypted
        if (name !== null) askedRef.current = true
      })
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [visible, props.folderId, props.folderKey])

  const run = useCallback(
    async (actorNameEncrypted: string | null) => {
      if (pending.current.length === 0) return
      if (busyRef.current) return
      busyRef.current = true
      setBusy(true)
      setError(null)
      try {
        let reload = false
        // Batches added while this run is going wait behind it and go in turn.
        while (pending.current.length > 0) {
          const batches = pending.current
          pending.current = []
          for (const { parentId, tasks, folders } of batches) {
            const result = await uploadGuestFiles({
              token: props.token,
              rootId: props.folderId,
              folderKey: props.folderKey,
              proof: props.proof,
              parentId,
              tasks,
              siblingNames: props.siblingNames,
              directories: folders,
              actorNameEncrypted,
              onEvent: (event) => {
                setRows((current) => new Map(current).set(event.task, event.state))
                // Without an answer the file can still be there.
                if (event.state.name === 'rejected' && event.state.reason === 'network') reload = true
              },
            })
            if (result.added > 0) reload = true
          }
        }
        if (reload) props.onUploaded()
      } catch {
        setError('The upload did not finish.')
      } finally {
        busyRef.current = false
        setBusy(false)
      }
    },
    [
      props.token,
      props.folderId,
      props.folderKey,
      props.proof,
      props.siblingNames,
      props.onUploaded,
    ],
  )

  const start = useCallback(
    (tasks: GuestUploadTask[], parentId: string | null) => {
      if (!visible || tasks.length === 0) return
      const fresh = !busyRef.current && pending.current.length === 0
      if (fresh) {
        // A run has ended: the next upload starts with an empty list.
        queueRef.current = []
        setRows(new Map())
        setError(null)
      }
      const folders: GuestFolders = new Map()
      for (const task of tasks) {
        taskParents.current.set(task, parentId)
        taskFolders.current.set(task, folders)
      }
      const waiting = pending.current.length > 0
      // The guest can open another folder before the name is answered: each batch keeps its own.
      pending.current = appendBatch(pending.current, { parentId, tasks, folders })
      queueRef.current = [...queueRef.current, ...tasks]
      props.setQueue(queueRef.current)
      // A running upload takes these in turn; a drop while the name is asked joins its batch.
      if (busyRef.current || waiting) return
      void (async () => {
        await nameRead.current
        const next = decideBatch({
          level: props.level,
          storedName: storedNameRef.current,
          asked: askedRef.current,
          encryptedName: encryptedNameRef.current,
        })
        if (next.kind === 'ask') {
          // No request is made before the guest answers.
          setPromptOpen(true)
          return
        }
        await run(next.actorNameEncrypted)
      })()
    },
    [visible, props, run],
  )

  const retryable = useMemo(
    () => (busy ? [] : retryBatches(rows, taskParents.current, taskFolders.current)),
    [rows, busy],
  )

  const tryAgain = useCallback(() => {
    if (busyRef.current || retryable.length === 0) return
    setError(null)
    setRows((current) => {
      const next = new Map(current)
      for (const batch of retryable) for (const task of batch.tasks) next.set(task, QUEUED)
      return next
    })
    pending.current = retryable
    void run(encryptedNameRef.current)
  }, [retryable, run])

  // A drop anywhere on the page is the same as picking those files here.
  const startRef = useRef(start)
  startRef.current = start
  const dropSeq = props.dropped?.seq
  useEffect(() => {
    if (dropSeq === undefined || !props.dropped) return
    setUnreadable(props.dropped.unreadable ?? [])
    startRef.current(props.dropped.tasks, props.dropped.parentId)
    // Only a new drop (a new seq) starts a batch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dropSeq])

  const nameBrowse = useBrowseFiles((files) => {
    setUnreadable([])
    start(tasksFromFiles(files), props.parentId)
  })
  const folderBrowse = useBrowseFolders((entries) => {
    setUnreadable([])
    start(tasksFromFolderFiles(entries), props.parentId)
  })

  const queue = props.queue
  if (!visible) return null

  return (
    <div className="space-y-3">
      <ActorNamePrompt
        open={promptOpen}
        onSubmit={(name) => {
          setPromptOpen(false)
          setError(null)
          void storeActorName(props.folderId, props.folderKey, name).then(
            (encrypted) => {
              askedRef.current = true
              storedNameRef.current = name
              encryptedNameRef.current = encrypted
              void run(encrypted)
            },
            () => {
              // The files keep waiting: the guest can try again or skip.
              setError('Your name could not be saved. Try again or skip.')
              setPromptOpen(true)
            },
          )
        }}
        onSkip={() => {
          setPromptOpen(false)
          askedRef.current = true
          storedNameRef.current = ''
          encryptedNameRef.current = null
          storeActorNameSkipped(props.folderId)
          void run(null)
        }}
      />

      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-lg border border-dashed border-line-2 bg-paper-2 px-3 py-2.5 md:px-4">
        <p className="flex min-w-0 items-center gap-2 text-[12px] text-ink-3">
          <Icon name="upload" size={13} className="shrink-0 text-ink-3" />
          <span>Drop files or a folder to add them here.</span>
        </p>
        <div className="flex items-center gap-2">
          <BBButton
            type="button"
            onClick={folderBrowse.browseFolder}
            className="min-h-11 gap-1.5 text-[13px] md:min-h-9"
          >
            <Icon name="folder" size={13} />
            Upload folder
          </BBButton>
          <BBButton
            type="button"
            variant="amber"
            onClick={nameBrowse.browse}
            className="min-h-11 gap-1.5 text-[13px] md:min-h-9"
          >
            <Icon name="upload" size={13} />
            Upload
          </BBButton>
        </div>
      </div>
      <nameBrowse.HiddenInput />
      <folderBrowse.HiddenFolderInput />

      {error ? (
        <p role="alert" className="text-[13px] text-ink-3">
          {error}
        </p>
      ) : null}

      {unreadable.length > 0 ? (
        <p role="alert" className="text-[13px] text-ink-3">
          {`Not uploaded: ${listNames(unreadable)}. ${UNREADABLE_FILE}`}
        </p>
      ) : null}

      {queue.length > 0 ? (
        <ul className="divide-y divide-line overflow-hidden rounded-lg border border-line bg-paper" aria-label="Uploads">
          {queue.map((task, index) => <UploadLine key={index} task={task} state={rows.get(task) ?? QUEUED} />)}
        </ul>
      ) : null}

      {retryable.length > 0 ? (
        <div className="flex justify-end">
          <BBButton
            type="button"
            size="sm"
            variant="ghost"
            onClick={tryAgain}
            className="min-h-9 text-[12px]"
          >
            Try again
          </BBButton>
        </div>
      ) : null}
    </div>
  )
}
