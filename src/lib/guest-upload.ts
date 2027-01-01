/**
 * Task 2237b — uploads through a folder link.
 *
 * Every file gets a fresh random content key (a guest cannot derive one), its
 * metadata is sealed under that key, and the key itself is wrapped under the
 * link's folder key (`wrapped_key`). Folders work the same way: the name is
 * sealed under the folder's own random name key, which is wrapped under the
 * folder key.
 *
 * Decisions L7 and L7a (L12 amends L7a): every wrap is core's child wrap,
 * bound to the shared ROOT id, the new item's id and its kind. The guest
 * therefore picks the id, and it must be an F id from core
 * (`mintGuestItemId`, RFC 9562 UUID v8) — never a locally made v4. The id is
 * sent with the write (the upload's `metadata` part comes FIRST, before any
 * chunk), which the server stores exactly. A taken id is answered 409
 * `id_taken` with nothing stored, and the write is re-sealed under a fresh id.
 *
 * Uploads are sequential on purpose: one file in memory at a time, and the
 * per-link rate limit is respected.
 */
import {
  addNameDay,
  encryptChunk,
  planChunks,
  encryptFileMetadata,
  mintGuestItemIdWorker,
  serializeEncryptedBlob,
} from './crypto'
import type { Proof } from './folder-link-types'
import { fetchAllFolderItems, throwFolderResponseError } from './folder-link-public'
import { sealChildKey } from './folder-share-crypto'
import { API_URL } from './api'
import { takenDayOf } from './taken-day'

export const MAX_GUEST_CHUNKS = 1024
export const MIN_GUEST_CHUNK_BYTES = 4 * 1024 * 1024

/** Legacy guest rows have no object version: downloads infer core's desktop plan. */
export async function planGuestChunks(sizeBytes: number): Promise<{ chunkSize: number; chunkCount: number }> {
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0) throw new Error('size must be a non-negative integer')
  const plan = await planChunks(sizeBytes, 'desktop')
  if (plan.chunk_count > MAX_GUEST_CHUNKS) throw new GuestUploadError('too_large')
  return { chunkSize: plan.chunk_size_bytes, chunkCount: plan.chunk_count }
}

export type GuestRejectReason =
  | 'quota'
  | 'cap'
  | 'paused'
  | 'rate'
  | 'too_large'
  | 'folder_gone'
  | 'level'
  | 'busy'
  | 'network'

export type GuestUploadState =
  | { name: 'queued' }
  | { name: 'uploading'; percent: number }
  | { name: 'waiting'; percent: number }
  | { name: 'added'; fileId: string }
  | { name: 'rejected'; reason: GuestRejectReason; message: string }

export function rejectMessage(reason: GuestRejectReason): string {
  switch (reason) {
    case 'quota':
      return 'The owner of this folder has no room left. Ask them to free up space.'
    case 'cap':
      return 'That folder is full.'
    case 'paused':
      return 'Uploads to this link are paused right now.'
    case 'rate':
      return 'Too many uploads right now. Try again in a minute.'
    case 'too_large':
      return 'This file is too large to upload here.'
    case 'folder_gone':
      return 'This folder is no longer available.'
    case 'level':
      return "This link can't add files."
    case 'busy':
      return 'This folder is busy right now. Try again in a moment.'
    case 'network':
      return "The upload didn't finish. Check your connection and try again."
  }
}

export interface GuestUploadTask {
  file: File
  /** Path inside the shared folder, e.g. "Trip/2019/a.jpg"; null for a bare file. */
  relativePath: string | null
}

/** The folders made for one batch so far, by path. */
export type GuestFolders = Map<string, { id: string; key: Uint8Array }>

function siblingKey(parentId: string | null, name: string): string {
  return `${parentId ?? 'root'}:${name.toLowerCase()}`
}

/**
 * Applies the owner-style " (2)" suffix. `existing` is keyed by
 * `siblingKey(parentId, name)` and is updated by the caller as files land.
 */
export async function resolveGuestName(
  parentId: string | null,
  desired: string,
  existing: Map<string, string>,
): Promise<string> {
  if (!existing.has(siblingKey(parentId, desired))) return desired
  const dot = desired.lastIndexOf('.')
  const stem = dot > 0 ? desired.slice(0, dot) : desired
  const ext = dot > 0 ? desired.slice(dot) : ''
  for (let counter = 2; counter < 10_000; counter += 1) {
    const candidate = `${stem} (${counter})${ext}`
    if (!existing.has(siblingKey(parentId, candidate))) return candidate
  }
  return `${stem} (${Date.now()})${ext}`
}

/**
 * The id each file was last sent under while no answer came: it may be there.
 * Adding the same file to the same folder again looks for it first.
 */
const unanswered = new Map<string, string>()

const sameFileKey = (token: string, parentId: string | null, file: File, name: string): string =>
  JSON.stringify([token, parentId, name, file.size, file.lastModified])

/** Whether the file sent under `id` is in the folder; unknown when the server can't be asked. */
export async function guestFileArrived(
  token: string,
  parentId: string | null,
  proof: Proof | null,
  id: string,
): Promise<'yes' | 'no' | 'unknown'> {
  try {
    const items = await fetchAllFolderItems(token, parentId, proof, Infinity)
    return items.some((item) => item.id === id) ? 'yes' : 'no'
  } catch {
    return 'unknown'
  }
}

function proofHeaders(proof: Proof | null): Record<string, string> {
  return proof ? { 'x-folder-link-proof': proof.proof } : {}
}

function rejectFor(status: number, code: string | undefined): GuestRejectReason {
  if (status === 403) return 'level'
  if (status === 404 || status === 410) return 'folder_gone'
  if (status === 413) return 'quota'
  if (status === 429) return 'rate'
  if (status === 409) {
    if (code === 'link_paused') return 'paused'
    // Another write to the owner's shared folders held the lock; nothing was
    // stored. It is not a full folder.
    if (code === 'share_busy') return 'busy'
    // Only reached once every fresh id was taken too.
    if (code === 'id_taken') return 'network'
    return 'cap'
  }
  return 'network'
}

/** Fresh ids tried after `409 id_taken` (an F-id collision: in practice never). */
export const GUEST_ID_RETRIES = 2
/** Waits before retrying a `409 share_busy` write; nothing was stored. */
export const SHARE_BUSY_WAITS_MS: readonly number[] = [250, 750, 1500]
/** Pauses between checks of an upload whose answer was lost: 2, 4, 8, 15, 30, 30 s. */
export const LOST_ANSWER_WAITS_MS: readonly number[] = [2_000, 4_000, 8_000, 15_000, 30_000, 30_000]
/** Longest wait for the browser to come back online before asking the server. */
export const OFFLINE_WAIT_MS = 5 * 60_000

/** Test seam: how a busy or lost-answer retry waits. */
export const guestWriteTiming = {
  wait: (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms)),
}

class GuestIdTakenUnknownError extends Error {
  constructor() {
    super('id_taken')
    this.name = 'GuestIdTakenUnknownError'
  }
}

/**
 * Send one guest write under a fresh client id, re-sealing on `id_taken` and
 * waiting out `share_busy`. `send` seals everything bound to the id it gets.
 * With `firstId`, that id is used for the first try (a lost answer's retry);
 * if the server still says `id_taken`, the first copy may be arriving, so the
 * caller is told it is unknown instead of re-sealing under another id.
 */
async function sendGuestWrite(
  token: string,
  send: (id: string) => Promise<Response>,
  firstId?: string,
): Promise<{ id: string; response: Response }> {
  let idRetries = 0
  let busyWaits = 0
  const fixedId = firstId
  for (;;) {
    const id = fixedId ?? (await mintGuestItemIdWorker())
    const wasFixed = firstId !== undefined
    const response = await send(id)
    if (response.ok) return { id, response }
    if (response.status === 401) await throwFolderResponseError(token, response)
    const code = await responseCode(response)
    if (response.status === 409 && code === 'id_taken') {
      if (wasFixed) throw new GuestIdTakenUnknownError()
      if (idRetries < GUEST_ID_RETRIES) {
        idRetries += 1
        continue
      }
    }
    if (response.status === 409 && code === 'share_busy' && busyWaits < SHARE_BUSY_WAITS_MS.length) {
      await guestWriteTiming.wait(SHARE_BUSY_WAITS_MS[busyWaits])
      busyWaits += 1
      continue
    }
    throw new GuestUploadError(rejectFor(response.status, code))
  }
}

async function responseCode(response: Response): Promise<string | undefined> {
  try {
    const body = (await response.clone().json()) as { error?: unknown }
    return typeof body.error === 'string' ? body.error : undefined
  } catch {
    return undefined
  }
}

/** Wait until the browser reports a connection again, or until the bounded wait ends. */
function waitForOnline(signal?: AbortSignal): Promise<void> {
  if (typeof navigator === 'undefined' || navigator.onLine !== false) return Promise.resolve()
  return new Promise((resolve) => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      if (typeof window !== 'undefined') window.removeEventListener('online', finish)
      signal?.removeEventListener('abort', finish)
      resolve()
    }
    if (typeof window !== 'undefined') window.addEventListener('online', finish)
    signal?.addEventListener('abort', finish)
    void guestWriteTiming.wait(OFFLINE_WAIT_MS).then(finish)
  })
}

/**
 * Create one folder under `parentId`. Every descendant of a shared folder is
 * keyed under the ROOT's folder key, so that key is what is returned for its
 * children. `rootId` is the shared folder's id (the L7 binding).
 */
export async function uploadGuestFolder(
  token: string,
  rootId: string,
  folderKey: Uint8Array,
  proof: Proof | null,
  parentId: string | null,
  name: string,
  actorNameEncrypted: string | null,
): Promise<{ id: string; folderKey: Uint8Array }> {
  const nameKey = crypto.getRandomValues(new Uint8Array(32))
  try {
    const meta = await encryptFileMetadata(nameKey, name, null)
    const nameEncrypted = await serializeEncryptedBlob(meta.nonce, meta.ciphertext)
    const { id, response } = await sendGuestWrite(token, async (id) => {
      const body: Record<string, unknown> = {
        id,
        parent_id: parentId,
        name_encrypted: nameEncrypted,
        wrapped_name_key: await sealChildKey(folderKey, { rootId, itemId: id, isFolder: true }, nameKey),
        // Contract 2237 §1: a guest's wraps are always L7.
        format: 'l7',
      }
      if (actorNameEncrypted !== null) body.actor_name_encrypted = actorNameEncrypted
      return fetch(`${API_URL}/api/v1/f/${encodeURIComponent(token)}/folders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...proofHeaders(proof) },
        body: JSON.stringify(body),
      })
    })
    const created = (await response.json()) as { id?: unknown }
    // The wrap is bound to `id`; any other id would be unreadable.
    if (created.id !== id) throw new GuestUploadError('network')
    return { id, folderKey }
  } finally {
    nameKey.fill(0)
  }
}

export class GuestUploadError extends Error {
  readonly reason: GuestRejectReason

  constructor(reason: GuestRejectReason) {
    super(rejectMessage(reason))
    this.name = 'GuestUploadError'
    this.reason = reason
  }
}

export async function uploadGuestFiles(args: {
  token: string
  /** The shared folder's id: every wrap is bound to it (L7). */
  rootId: string
  folderKey: Uint8Array
  proof: Proof | null
  parentId: string | null
  tasks: GuestUploadTask[]
  siblingNames: Map<string, string>
  /** Handed in again when some files of a batch are tried again, so that they go to the same folders. */
  directories?: GuestFolders
  actorNameEncrypted: string | null
  onEvent: (event: {
    /** The task as it was passed in: two files can share a name. */
    task: GuestUploadTask
    relativePath: string | null
    name: string
    state: GuestUploadState
  }) => void
  signal?: AbortSignal
}): Promise<{ added: number; rejected: number }> {
  const directories: GuestFolders = args.directories ?? new Map()

  const ensureDirectory = async (path: string): Promise<{ id: string | null; key: Uint8Array }> => {
    if (path === '') return { id: args.parentId, key: args.folderKey }
    const known = directories.get(path)
    if (known) return known
    const slash = path.lastIndexOf('/')
    const parentPath = slash >= 0 ? path.slice(0, slash) : ''
    const name = path.slice(slash + 1)
    const parent = await ensureDirectory(parentPath)
    const resolved = await resolveGuestName(parent.id, name, args.siblingNames)
    const created = await uploadGuestFolder(
      args.token,
      args.rootId,
      parent.key,
      args.proof,
      parent.id,
      resolved,
      args.actorNameEncrypted,
    )
    args.siblingNames.set(siblingKey(parent.id, resolved), created.id)
    directories.set(path, { id: created.id, key: created.folderKey })
    return { id: created.id, key: created.folderKey }
  }

  let added = 0
  let rejected = 0

  for (const task of args.tasks) {
    if (args.signal?.aborted) {
      args.onEvent({
        task,
        relativePath: task.relativePath,
        name: task.file.name,
        state: { name: 'rejected', reason: 'network', message: rejectMessage('network') },
      })
      rejected += 1
      continue
    }

    const relative = task.relativePath ?? task.file.name
    const slash = relative.lastIndexOf('/')
    const dirPath = slash >= 0 ? relative.slice(0, slash) : ''
    const desired = slash >= 0 ? relative.slice(slash + 1) : relative
    const report = (state: GuestUploadState) =>
      args.onEvent({ task, relativePath: task.relativePath, name: desired, state })

    /** Set from the moment a request goes out, while it has no answer. */
    let sentId: string | undefined
    let sentKey = ''
    let name = desired
    let parentId: string | null = null
    let fileKey: Uint8Array | null = null
    let exhausted = false
    try {
      const parent = await ensureDirectory(dirPath)
      parentId = parent.id
      sentKey = sameFileKey(args.token, parentId, task.file, desired)
      const earlier = unanswered.get(sentKey)
      if (earlier) {
        const earlierState = await guestFileArrived(args.token, parentId, args.proof, earlier)
        if (earlierState === 'yes') {
          unanswered.delete(sentKey)
          args.siblingNames.set(siblingKey(parentId, name), earlier)
          added += 1
          report({ name: 'added', fileId: earlier })
          continue
        }
        // While it is unknown whether the earlier copy arrived, never seal a
        // second copy under another id.
        if (earlierState === 'unknown') {
          rejected += 1
          report({ name: 'rejected', reason: 'network', message: rejectMessage('network') })
          continue
        }
      }
      name = await resolveGuestName(parent.id, desired, args.siblingNames)
      const plan = await planGuestChunks(task.file.size)
      report({ name: 'uploading', percent: 0 })

      fileKey = crypto.getRandomValues(new Uint8Array(32))
      const meta = await encryptFileMetadata(fileKey, name, task.file.type || null)
      const nameEncrypted = await addNameDay(
        fileKey,
        await serializeEncryptedBlob(meta.nonce, meta.ciphertext),
        await takenDayOf(task.file),
      )

      const frames: Blob[] = []
      for (let index = 0; index < plan.chunkCount; index += 1) {
        if (args.signal?.aborted) throw new GuestUploadError('network')
        const start = index * plan.chunkSize
        const end = Math.min(start + plan.chunkSize, task.file.size)
        const plaintext = new Uint8Array(await task.file.slice(start, end).arrayBuffer())
        const encrypted = await encryptChunk(fileKey, plaintext)
        frames.push(new Blob([encrypted.nonce as BlobPart, encrypted.ciphertext as BlobPart], { type: 'application/octet-stream' }))
        report({
          name: 'uploading',
          percent: Math.floor(((index + 1) / plan.chunkCount) * 100),
        })
      }

      let sealedId: string | undefined
      let sealedMetadata: string | undefined
      const sendForm = async (id: string): Promise<Response> => {
        if (sealedId !== id || sealedMetadata === undefined) {
          const key = fileKey
          if (!key) throw new GuestUploadError('network')
          const metadata: Record<string, unknown> = {
            id,
            parent_id: parent.id,
            name_encrypted: nameEncrypted,
            // L7: bound to (root, this file's id, file).
            wrapped_key: await sealChildKey(parent.key, { rootId: args.rootId, itemId: id, isFolder: false }, key),
            // Contract 2237 §1: a guest's wraps are always L7.
            format: 'l7',
          }
          if (args.actorNameEncrypted !== null) {
            metadata.actor_name_encrypted = args.actorNameEncrypted
          }
          sealedId = id
          sealedMetadata = JSON.stringify(metadata)
        }
        // L7a: the metadata part comes FIRST, so the server claims the id
        // before it reads a single chunk.
        const form = new FormData()
        form.append('metadata', sealedMetadata)
        frames.forEach((frame, index) => form.append(`chunk_${index}`, frame))
        sentId = id
        try {
          const response = await fetch(`${API_URL}/api/v1/f/${encodeURIComponent(args.token)}/upload`, {
            method: 'POST',
            headers: proofHeaders(args.proof),
            body: form,
            signal: args.signal,
          })
          if (response.status >= 400 && response.status < 500) sentId = undefined
          return response
        } catch (error) {
          // A dropped line is not a refusal: the server may still have it.
          throw error
        }
      }

      let fileId: string | null = null
      const sendOnce = async (firstId?: string): Promise<void> => {
        const { id, response } = await sendGuestWrite(args.token, sendForm, firstId)
        const result = (await response.json()) as { file_id?: unknown }
        // The wrap is bound to `id`; a file stored under any other id is unreadable.
        if (result.file_id !== id) throw new GuestUploadError('network')
        fileId = id
      }
      try {
        await sendOnce()
      } catch (error) {
        const reason =
          error instanceof GuestUploadError
            ? error.reason
            : (error as { name?: string })?.name === 'AbortError'
              ? 'network'
              : 'network'
        if (reason !== 'network' || !sentId || args.signal?.aborted) throw error
        const idNow: string = sentId

        // Only the answer may be lost. Check whether the same id is in the
        // folder; send the same sealed form under that id again if it is not.
        for (let round = 0; round < LOST_ANSWER_WAITS_MS.length; round += 1) {
          if (args.signal?.aborted) break
          report({ name: 'waiting', percent: 100 })
          if (typeof navigator !== 'undefined' && navigator.onLine === false) {
            await waitForOnline(args.signal)
            if (args.signal?.aborted) break
          }
          await guestWriteTiming.wait(LOST_ANSWER_WAITS_MS[round])
          if (args.signal?.aborted) break
          const arrived = await guestFileArrived(args.token, parentId, args.proof, idNow)
          if (arrived === 'yes') {
            fileId = idNow
            break
          }
          if (arrived === 'unknown') continue
          const retryId: string = idNow
          try {
            report({ name: 'uploading', percent: 100 })
            await sendOnce(retryId)
            break
          } catch (resendError) {
            sentId = retryId
            // The first copy may still be coming in: ask again next round.
            if (resendError instanceof GuestIdTakenUnknownError) continue
            const resendReason =
              resendError instanceof GuestUploadError
                ? resendError.reason
                : (resendError as { name?: string })?.name === 'AbortError'
                  ? 'network'
                  : 'network'
            if (resendReason !== 'network' || args.signal?.aborted) throw resendError
            // Another lost answer; the next round looks before sending again.
          }
        }
        if (fileId === null) {
          exhausted = true
          throw new GuestUploadError('network')
        }
      }
      if (fileId === null) throw new GuestUploadError('network')

      unanswered.delete(sentKey)
      args.siblingNames.set(siblingKey(parent.id, name), fileId)
      added += 1
      report({ name: 'added', fileId })
    } catch (error) {
      const reason =
        error instanceof GuestUploadError
          ? error.reason
          : (error as { name?: string })?.name === 'AbortError'
            ? 'network'
            : 'network'
      if (sentId && !args.signal?.aborted) {
        // The server may have it: look, and remember the id for Try again.
        if (!exhausted && (await guestFileArrived(args.token, parentId, args.proof, sentId)) === 'yes') {
          unanswered.delete(sentKey)
          args.siblingNames.set(siblingKey(parentId, name), sentId)
          added += 1
          report({ name: 'added', fileId: sentId })
          continue
        }
        unanswered.set(sentKey, sentId)
      }
      rejected += 1
      report({ name: 'rejected', reason, message: rejectMessage(reason) })
    } finally {
      fileKey?.fill(0)
    }
  }

  return { added, rejected }
}
