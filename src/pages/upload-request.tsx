/**
 * /r/:token — Public file-request uploader (no auth required).
 *
 * Anyone with the link can upload file(s) directly into the request owner's
 * encrypted vault. Everything is encrypted IN THIS BROWSER before it is sent;
 * the server only ever sees ciphertext and opaque sealed key material.
 *
 * Crypto flow (per file) — all primitives are the beebeeb-core WASM bindings,
 * none hand-rolled:
 *   1. Read R_pub (the request public key) from the URL fragment (`#…`). The
 *      fragment is never transmitted to the server, so the server cannot MITM
 *      the seal. Missing/malformed fragment → hard stop ("link incomplete").
 *   2. Generate a random 32-byte content key C.
 *   3. Encrypt the filename (+ MIME) and every chunk with C (canonical
 *      EncryptedBlob format, matching normal vault uploads).
 *   4. seal_to_request(R_pub, C) → { E_pub, wrapped_C }. A fresh ephemeral
 *      keypair is generated inside core and its private half discarded.
 *   5. POST multipart: metadata { name_encrypted, size_bytes,
 *      sender_ephemeral_pubkey: E_pub, wrapped_key: wrapped_C, id } + chunk_0…N.
 *      `id` is made once per file and stays the same on every try, so the
 *      server can tell whether that file arrived; metadata goes first for it.
 *   6. Discard C.
 * Only the owner — who holds R_priv (wrapped under their master key) — can
 * recover C and decrypt. Beebeeb never can.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useParams } from 'react-router-dom'
import { BBLogo, BBButton, Icon } from '@beebeeb/shared'
import {
  ApiError,
  getFileRequestPublic,
  uploadToFileRequest,
  type FileRequestPublic,
} from '../lib/api'
import {
  initCrypto,
  planChunks,
  encryptChunk,
  encryptFilename,
  addNameDay,
  serializeEncryptedBlob,
  sealToRequest,
  toBase64,
} from '../lib/crypto'
import { formatBytes } from '../lib/format'
import { deliverFiles, type DeliveryState, type OpenAttempt } from '../lib/request-delivery'
import { takenDayOf } from '../lib/taken-day'
import { withNetworkRetry } from '../lib/net-retry'
import { useLeaveWarning } from '../hooks/use-leave-warning'
import { extractDroppedItems } from '../components/upload-zone'

// ─── Helpers ──────────────────────────────────────────────────────────────

/** Decode a base64url (URL-safe, unpadded) string to bytes. */
function fromBase64url(s: string): Uint8Array {
  let b64 = s.replace(/-/g, '+').replace(/_/g, '/')
  while (b64.length % 4 !== 0) b64 += '='
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return bytes
}

/** Read + validate R_pub from `location.hash`. Returns null if absent/malformed. */
function readRequestPublicKey(): Uint8Array | null {
  const raw = window.location.hash.replace(/^#/, '').trim()
  if (!raw) return null
  try {
    const bytes = fromBase64url(raw)
    // X25519 public keys are exactly 32 bytes — anything else is a broken link.
    if (bytes.length !== 32) return null
    return bytes
  } catch {
    return null
  }
}

interface UploadItem {
  id: string
  file: File
  status: 'queued' | DeliveryState['status']
  progress: number
  waiting?: boolean
  error?: string
  /** Set while it is open whether an earlier attempt arrived. */
  open?: OpenAttempt
}

type Phase =
  | 'loading' // fetching request info
  | 'incomplete' // URL is missing/malformed R_pub fragment
  | 'unreachable' // server could not be reached / was temporarily unavailable
  | 'error' // request not found / expired / closed
  | 'idle' // waiting for file pick
  | 'working' // encrypting + uploading
  | 'done' // success

/** A failure to load that says nothing about the link itself. */
function unreachableStatus(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    (error.status === 0 || error.status === 429 || error.status >= 500)
  )
}

// ─── Page frame ───────────────────────────────────────────────────────────

/** Module level on purpose: made inside the page, every state change would remount its content and drop its listeners. */
function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-screen flex items-center justify-center bg-paper relative overflow-hidden">
      <div
        className="absolute inset-0 opacity-[0.04]"
        style={{
          backgroundImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='56' height='100' viewBox='0 0 56 100'%3E%3Cpath d='M28 66L0 50L0 16L28 0L56 16L56 50L28 66Z' fill='none' stroke='%23000' stroke-width='1'/%3E%3C/svg%3E")`,
          backgroundSize: '56px 100px',
        }}
      />
      <div className="relative w-full max-w-[28rem] mx-4">
        <div className="mb-8 flex justify-center">
          <BBLogo size={16} />
        </div>
        {children}
      </div>
    </div>
  )
}

// ─── Page ────────────────────────────────────────────────────────────────

export function UploadRequestPage() {
  const { token } = useParams<{ token: string }>()
  const [requestInfo, setRequestInfo] = useState<FileRequestPublic | null>(null)
  const [phase, setPhase] = useState<Phase>('loading')
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [items, setItems] = useState<UploadItem[]>([])
  const [addNotice, setAddNotice] = useState<string | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const loadRef = useRef<AbortController | null>(null)
  const dropRef = useRef<HTMLDivElement>(null)
  /** Files were dropped during a run and not taken. */
  const refusedDrop = useRef(false)
  /** The link was replaced during the run: what was sent is sealed for the earlier one. */
  const [linkChanged, setLinkChanged] = useState(false)
  const isWorking = phase === 'working'
  const deliveredCount = items.filter((it) => it.status === 'done').length
  // Failed files go again; one that arrived, or may have, never does by itself.
  const sendable = items.filter((it) => it.status === 'queued' || it.status === 'error')

  useLeaveWarning(isWorking)

  // The request public key lives in the URL fragment. Read it once on mount —
  // before anything else, so a broken link fails loudly and never proceeds.
  const rPub = useMemo(() => readRequestPublicKey(), [])
  const openedHash = useRef(window.location.hash)

  // Pasting the corrected link changes only the fragment, which loads nothing by
  // itself. Never during a run: `handleUpload` looks again when it ends.
  useEffect(() => {
    if (isWorking) return
    const reload = () => window.location.reload()
    window.addEventListener('hashchange', reload)
    return () => window.removeEventListener('hashchange', reload)
  }, [isWorking])

  const loadInfo = useCallback(async () => {
    if (!token) return
    const controller = new AbortController()
    loadRef.current?.abort()
    loadRef.current = controller
    setPhase('loading')
    setErrorMsg(null)
    try {
      const info = await withNetworkRetry(() => getFileRequestPublic(token), controller.signal)
      if (controller.signal.aborted) return
      setRequestInfo(info)
      setPhase('idle')
    } catch (e) {
      if (controller.signal.aborted) return
      setPhase(unreachableStatus(e) ? 'unreachable' : 'error')
    } finally {
      if (loadRef.current === controller) loadRef.current = null
    }
  }, [token])

  useEffect(() => {
    if (!token) {
      setPhase('error')
      return
    }
    if (!rPub) {
      setPhase('incomplete')
      return
    }
    // Warm up the crypto worker in parallel with the info fetch.
    // A failure shows on the file once it is sent, which tries again.
    initCrypto().catch(() => {})
    void loadInfo()
    return () => loadRef.current?.abort()
  }, [token, rPub, loadInfo])

  useEffect(() => {
    if (phase !== 'unreachable') return
    const retry = () => void loadInfo()
    window.addEventListener('online', retry)
    return () => window.removeEventListener('online', retry)
  }, [phase, loadInfo])

  const isFull = useMemo(() => {
    if (!requestInfo) return false
    return requestInfo.files_received >= requestInfo.max_files
  }, [requestInfo])

  const remainingFiles = useMemo(() => {
    if (!requestInfo) return 0
    return Math.max(0, requestInfo.max_files - requestInfo.files_received)
  }, [requestInfo])

  const room = Math.max(0, remainingFiles - sendable.length)

  /** Files the computer keeps in a folder for itself. */
  const SYSTEM_FILES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini', 'icon\r'])
  const isSystemFile = (name: string) => SYSTEM_FILES.has(name.toLowerCase()) || name.startsWith('._')

  const addFiles = useCallback(
    (incoming: FileList | File[], folderNotice: string | null = null) => {
      const list = Array.from(incoming)
      if (list.length === 0 && !folderNotice) return
      if (isWorking) {
        refusedDrop.current = true
        setAddNotice('These files were not added. Wait for the current upload, then drop them again.')
        return
      }
      if (list.length === 0) {
        if (folderNotice) setAddNotice(folderNotice)
        return
      }
      const added = list.slice(0, room)
      const limitNotice =
        added.length < list.length
          ? `${added.length} of ${list.length} files added. This request can't take more files.`
          : null
      // The folder notice only when files of it were taken; the limit notice keeps its place first.
      const notices = [limitNotice, added.length > 0 ? folderNotice : null].filter(
        (notice): notice is string => notice !== null,
      )
      setAddNotice(notices.length > 0 ? notices.join(' ') : null)
      if (added.length === 0) return
      setItems((prev) => [
        ...prev,
        ...added.map<UploadItem>((file) => ({ id: crypto.randomUUID(), file, status: 'queued', progress: 0 })),
      ])
    },
    [room, isWorking],
  )

  /** The newest addFiles, for a folder that is still being read. */
  const addFilesRef = useRef(addFiles)
  useEffect(() => {
    addFilesRef.current = addFiles
  }, [addFiles])
  /** Drops that are still being read; nothing is sent before they are in the list. */
  const [reading, setReading] = useState(0)

  // Drag-and-drop
  useEffect(() => {
    const el = dropRef.current
    if (!el) return
    const prevent = (e: DragEvent) => e.preventDefault()
    const onDrop = (e: DragEvent) => {
      e.preventDefault()
      const dataTransfer = e.dataTransfer
      if (!dataTransfer) return
      if (isWorking) {
        if (dataTransfer.types.includes('Files')) {
          refusedDrop.current = true
          setAddNotice('These files were not added. Wait for the current upload, then drop them again.')
        }
        return
      }
      // Read before the first await: the browser empties the drop after it.
      const plainFiles = Array.from(dataTransfer.files)
      setReading((n) => n + 1)
      void extractDroppedItems(dataTransfer)
        .then((dropped) => {
          if (!dropped) {
            if (plainFiles.length > 0) addFilesRef.current(plainFiles)
            return
          }
          const files = dropped.folderFiles.map((entry) => entry.file).filter((file) => !isSystemFile(file.name))
          const notices: string[] = []
          if (files.length > 0) {
            notices.push('The files in the folder were added. The folder itself is not sent.')
          }
          if (dropped.unreadable.length > 0) {
            notices.push(`${dropped.unreadable.length} file${dropped.unreadable.length === 1 ? '' : 's'} could not be read.`)
          }
          if (files.length === 0 && dropped.unreadable.length === 0) {
            notices.push('This folder is empty.')
          }
          addFilesRef.current(files, notices.length > 0 ? notices.join(' ') : null)
        })
        .catch(() => {
          if (plainFiles.length > 0) addFilesRef.current(plainFiles)
        })
        .finally(() => setReading((n) => n - 1))
    }
    el.addEventListener('dragover', prevent)
    el.addEventListener('drop', onDrop)
    return () => {
      el.removeEventListener('dragover', prevent)
      el.removeEventListener('drop', onDrop)
    }
  }, [isWorking, addFiles])

  /** Encrypt + seal a single file into the body of its upload. */
  const prepareUpload = useCallback(
    async (id: string, file: File, onProgress: (fraction: number) => void): Promise<FormData> => {
      if (!rPub) throw new Error('This link is incomplete.')

      // 1. Fresh random content key C for this file.
      const contentKey = crypto.getRandomValues(new Uint8Array(32))

      try {
        // 2. Encrypt the filename + MIME as canonical metadata under C.
        const metadataPlain = JSON.stringify({ name: file.name, mime_type: file.type || null })
        const encName = await encryptFilename(contentKey, metadataPlain)
        const nameEncrypted = await addNameDay(
          contentKey,
          await serializeEncryptedBlob(encName.nonce, encName.ciphertext),
          await takenDayOf(file),
        )

        // 3. Plan + encrypt chunks under C (nonce ‖ ciphertext per chunk).
        let plan: { chunk_size_bytes: number; chunk_count: number }
        try {
          plan = await planChunks(file.size, 'web')
        } catch {
          const size = 4 * 1024 * 1024
          plan = { chunk_size_bytes: size, chunk_count: Math.max(1, Math.ceil(file.size / size)) }
        }

        const chunks: Blob[] = []
        for (let i = 0; i < plan.chunk_count; i++) {
          const start = i * plan.chunk_size_bytes
          const end = Math.min(start + plan.chunk_size_bytes, file.size)
          const plaintext = new Uint8Array(await file.slice(start, end).arrayBuffer())
          const enc = await encryptChunk(contentKey, plaintext)
          chunks.push(new Blob([enc.nonce as BlobPart, enc.ciphertext as BlobPart], { type: 'application/octet-stream' }))
          onProgress((i + 1) / plan.chunk_count)
        }

        // 4. Seal C to the request public key (fresh ephemeral keypair in core).
        const { ePub, wrappedKey } = await sealToRequest(rPub, contentKey)

        // 5. Metadata first, then the chunks; the caller POSTs the form.
        const form = new FormData()
        form.append(
          'metadata',
          JSON.stringify({
            name_encrypted: nameEncrypted,
            size_bytes: file.size,
            sender_ephemeral_pubkey: toBase64(ePub),
            wrapped_key: toBase64(wrappedKey),
            id,
          }),
        )
        chunks.forEach((chunk, i) => form.append(`chunk_${i}`, chunk))
        return form
      } finally {
        // 6. Discard the content key.
        contentKey.fill(0)
      }
    },
    [rPub],
  )

  async function handleUpload() {
    if (!token || !requestInfo || isWorking || reading > 0) return
    if (window.location.hash !== openedHash.current) {
      window.location.reload()
      return
    }
    if (sendable.length === 0) return

    refusedDrop.current = false
    setPhase('working')
    setErrorMsg(null)
    setAddNotice(null)

    const outcome = await deliverFiles({
      tasks: sendable.map(({ id, file, open }) => ({ id, file, open })),
      limits: requestInfo,
      ports: {
        prepare: prepareUpload,
        send: (form) => uploadToFileRequest(token, form),
        counts: () => getFileRequestPublic(token),
        wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      },
      onState: (id, state) =>
        setItems((prev) =>
          prev.map((it) => (it.id === id ? { id, file: it.file, progress: 0, ...state } : it)),
        ),
    })

    const counts = outcome.counts
    if (counts) {
      setRequestInfo({
        ...requestInfo,
        files_received: counts.files_received,
        total_bytes_received: counts.total_bytes_received,
      })
    }

    if (window.location.hash !== openedHash.current) {
      setLinkChanged(true)
      setPhase('idle')
      setErrorMsg('The link was changed while you were sending. Anything that was sent went to the earlier link. Open the new link and send your files again.')
      return
    }

    // Nothing is added or removed during a run, so this covers the whole list.
    const openBefore = items.some((it) => it.status === 'unsure')
    if (outcome.failed === 0 && outcome.unsure === 0 && !openBefore) {
      // Files dropped meanwhile can still be added: stay on the list, with the notice.
      const canTakeMore = counts !== null && counts.files_received < requestInfo.max_files
      setPhase(refusedDrop.current && canTakeMore ? 'idle' : 'done')
      return
    }
    setPhase('idle')
    const delivered = deliveredCount + outcome.delivered
    setErrorMsg(
      // Only when trying again is the right answer for every file.
      outcome.retryable === items.length
        ? 'Upload failed. Please try again.'
        : `${delivered} of ${items.length} file${items.length === 1 ? '' : 's'} delivered. Check the list.`,
    )
  }

  function removeItem(id: string) {
    const rest = items.filter((it) => it.id !== id)
    setItems(rest)
    setErrorMsg(null)
    setAddNotice(null)
    // Only delivered files left: there is nothing more to do here.
    if (rest.length > 0 && rest.every((it) => it.status === 'done')) setPhase('done')
  }

  // ─── Loading ─────────────────────────────────────────────────────────────
  if (phase === 'loading') {
    return (
      <div className="min-h-screen flex items-center justify-center bg-paper">
        <svg className="animate-spin h-6 w-6 text-amber" viewBox="0 0 24 24" fill="none">
          <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3" />
          <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
        </svg>
      </div>
    )
  }

  // ─── Incomplete link (no/invalid #R_pub fragment) ─────────────────────────
  if (phase === 'incomplete') {
    return (
      <Shell>
        <div className="bg-paper border border-line-2 rounded-xl shadow-3 p-8 text-center">
          <div className="w-14 h-14 mx-auto mb-4 rounded-2xl bg-red/10 flex items-center justify-center">
            <Icon name="shield" size={24} className="text-red-text" />
          </div>
          <h2 className="text-lg font-semibold text-ink mb-2">This link is incomplete</h2>
          <p className="text-sm text-ink-3 leading-relaxed">
            The encryption key is missing from this link, so files uploaded here could never be
            decrypted. Ask the person who shared it to send you the full link — it should end
            with <span className="font-mono">#…</span>.
          </p>
        </div>
      </Shell>
    )
  }

  // ─── Unreachable (connection or temporary server failure) ─────────────────
  if (phase === 'unreachable') {
    return (
      <Shell>
        <div className="bg-paper border border-line-2 rounded-xl shadow-3 p-8 text-center">
          <div className="w-14 h-14 mx-auto mb-4 rounded-2xl bg-red/10 flex items-center justify-center">
            <Icon name="shield" size={24} className="text-red-text" />
          </div>
          <h2 className="text-lg font-semibold text-ink mb-2">This page could not be loaded</h2>
          <p className="text-sm text-ink-3 mb-4">Check your connection and try again.</p>
          <BBButton type="button" onClick={() => void loadInfo()}>
            Try again
          </BBButton>
        </div>
      </Shell>
    )
  }

  // ─── Error (dead link) ─────────────────────────────────────────────────────
  if (phase === 'error') {
    return (
      <Shell>
        <div className="bg-paper border border-line-2 rounded-xl shadow-3 p-8 text-center">
          <div className="w-14 h-14 mx-auto mb-4 rounded-2xl bg-red/10 flex items-center justify-center">
            <Icon name="shield" size={24} className="text-red-text" />
          </div>
          <h2 className="text-lg font-semibold text-ink mb-2">Link unavailable</h2>
          <p className="text-sm text-ink-3">This link has expired or is no longer active.</p>
        </div>
      </Shell>
    )
  }

  // ─── Success ─────────────────────────────────────────────────────────────
  if (phase === 'done') {
    return (
      <Shell>
        <div className="bg-paper border border-line-2 rounded-xl shadow-3 overflow-hidden">
          <div className="p-8 text-center">
            <div className="w-14 h-14 mx-auto mb-4 rounded-2xl bg-green/10 flex items-center justify-center">
              <Icon name="check" size={24} className="text-green-text" />
            </div>
            <h2 className="text-[18px] font-semibold text-ink mb-2">
              {deliveredCount === 1 ? 'File delivered securely' : `${deliveredCount} files delivered securely`}
            </h2>
            <p className="text-[13px] text-ink-3 leading-relaxed">
              {deliveredCount === 1 ? 'Your file was' : 'Your files were'} encrypted in your browser
              before being sent. Only the recipient can open {deliveredCount === 1 ? 'it' : 'them'}.
            </p>
          </div>
          <div className="px-8 py-4 bg-paper-2 border-t border-line">
            <div className="flex items-center justify-center gap-1.5 text-[11px] text-ink-3">
              <Icon name="lock" size={11} className="text-amber-deep" />
              End-to-end encrypted with Beebeeb
            </div>
          </div>
        </div>
        <p className="text-center text-[12px] text-ink-3 mt-4">
          Want encrypted storage for your own files?{' '}
          <a href="/signup" className="text-amber-deep hover:underline">Start a 14-day free trial</a>
        </p>
      </Shell>
    )
  }

  // ─── Upload form (idle / working) ──────────────────────────────────────────
  const hasFiles = items.length > 0
  const canAddMore = !isWorking && !linkChanged && room > 0
  const isRetry = sendable.length > 0 && sendable.every((it) => it.status === 'error')

  return (
    <Shell>
      <div className="bg-paper border border-line-2 rounded-xl shadow-3 overflow-hidden">
        {/* Header */}
        <div className="px-8 pt-7 pb-5 border-b border-line">
          <h1 className="text-[18px] font-semibold text-ink mb-1 text-center">
            {requestInfo?.title ?? 'Upload a file'}
          </h1>
          {requestInfo?.description && (
            <p className="text-[13px] text-ink-3 text-center leading-relaxed mt-1">
              {requestInfo.description}
            </p>
          )}
          {requestInfo && (
            <p className="text-[11px] text-ink-3 text-center font-mono mt-2">
              {requestInfo.files_received} of {requestInfo.max_files} received
              {requestInfo.max_total_bytes != null && (
                <> · up to {formatBytes(requestInfo.max_total_bytes)} total</>
              )}
            </p>
          )}
        </div>

        <div className="px-8 py-6">
          {isFull && !hasFiles ? (
            <div className="rounded-lg bg-paper-2 border border-line px-4 py-6 text-center">
              <p className="text-[13px] font-medium text-ink">This request is full</p>
              <p className="text-[11px] text-ink-3 mt-1">
                It has already received the maximum number of files.
              </p>
            </div>
          ) : (
            <>
              {/* Drop zone */}
              <div
                ref={dropRef}
                onClick={() => canAddMore && fileInputRef.current?.click()}
                className={`
                  relative rounded-xl border-2 border-dashed transition-colors
                  has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-amber-deep
                  flex flex-col items-center justify-center gap-3 py-10 px-4
                  ${isWorking ? 'border-line bg-paper-2 cursor-not-allowed opacity-60' :
                    !canAddMore ? 'border-line bg-paper-2 cursor-not-allowed opacity-60' :
                    'border-line hover:border-amber/40 hover:bg-paper-2 cursor-pointer'}
                `}
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple={remainingFiles > 1}
                  className="sr-only"
                  disabled={!canAddMore}
                  onChange={(e) => {
                    if (e.target.files) addFiles(e.target.files)
                    e.target.value = ''
                  }}
                />
                <div className="w-12 h-12 rounded-xl bg-paper-3 flex items-center justify-center">
                  <Icon name="upload" size={22} className="text-ink-3" />
                </div>
                <div className="text-center">
                  <div className="text-[13px] font-medium text-ink">
                    {remainingFiles > 1 ? 'Drop files or click to browse' : 'Drop a file or click to browse'}
                  </div>
                  <div className="text-[11px] text-ink-3 mt-1">
                    {remainingFiles > 1
                      ? `Any file type · up to ${remainingFiles} files`
                      : 'Any file type'}
                  </div>
                </div>
              </div>

              {/* Selected files */}
              {hasFiles && (
                <ul className="mt-4 space-y-2">
                  {items.map((it) => (
                    <li
                      key={it.id}
                      className="flex items-center gap-3 rounded-lg border border-line bg-paper-2 px-3 py-2"
                    >
                      <div className="w-8 h-8 shrink-0 rounded-lg bg-amber/10 flex items-center justify-center">
                        <Icon
                          name={it.status === 'done' ? 'check' : 'file'}
                          size={16}
                          className={it.status === 'done' ? 'text-green-text' : 'text-amber-deep'}
                        />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="text-[12px] font-medium text-ink truncate">{it.file.name}</div>
                        <div className="text-[10px] text-ink-3 font-mono">
                          {formatBytes(it.file.size)}
                          {it.status === 'encrypting' && ' · encrypting…'}
                          {it.status === 'uploading' && (it.waiting ? ' · too many uploads right now, waiting…' : ' · sending…')}
                          {it.status === 'done' && ' · delivered'}
                          {(it.status === 'error' || it.status === 'unsure') && (
                            <span className="text-red-text"> · {it.error ?? 'failed'}</span>
                          )}
                        </div>
                        {(it.status === 'encrypting' || it.status === 'uploading') && (
                          <div className="mt-1 h-1 rounded-full bg-paper-3 overflow-hidden">
                            <div
                              className="h-full bg-amber rounded-full transition-all duration-300"
                              style={{ width: `${it.progress}%` }}
                            />
                          </div>
                        )}
                      </div>
                      {!isWorking && !linkChanged && it.status !== 'done' && (
                        <button
                          type="button"
                          onClick={() => removeItem(it.id)}
                          className="text-[11px] text-ink-3 hover:text-red-text transition-colors cursor-pointer"
                        >
                          Remove
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              )}

              {(errorMsg ?? addNotice) && (
                <div role="alert" className="mt-3 rounded-lg bg-red/5 border border-red/20 px-3 py-2 text-[12px] text-red-text">
                  {errorMsg ? <p>{errorMsg}</p> : null}
                  {addNotice ? <p>{addNotice}</p> : null}
                </div>
              )}

              {/* Submit */}
              <div className="mt-5">
                <BBButton
                  disabled={isWorking || reading > 0 || (sendable.length === 0 && !linkChanged)}
                  onClick={handleUpload}
                  className="w-full"
                >
                  {isWorking ? (
                    <span className="flex items-center gap-2">
                      <span className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" />
                      Encrypting & sending…
                    </span>
                  ) : linkChanged ? 'Open the new link' : isRetry ? 'Try again' : sendable.length > 1 ? `Send ${sendable.length} files securely` : 'Send file securely'}
                </BBButton>
              </div>
            </>
          )}
        </div>

        {/* Footer — zero-knowledge badge */}
        <div className="px-8 py-4 bg-paper-2 border-t border-line">
          <div className="flex items-start gap-2.5 select-none" role="note">
            <div className="w-0.5 self-stretch bg-amber-deep rounded-full shrink-0 mt-0.5" />
            <div>
              <div className="flex items-center gap-1.5 mb-0.5">
                <Icon name="lock" size={11} className="text-amber-deep shrink-0" />
                <span className="text-[12px] font-semibold text-ink">Encrypted in your browser</span>
              </div>
              <p className="text-[11px] text-ink-3 leading-relaxed">
                Your {items.length > 1 ? 'files are' : 'file is'} encrypted before {items.length > 1 ? 'they leave' : 'it leaves'} this
                device, sealed so only the recipient can open {items.length > 1 ? 'them' : 'it'}. Beebeeb cannot read {items.length > 1 ? 'them' : 'it'}.
              </p>
            </div>
          </div>
        </div>
      </div>
    </Shell>
  )
}
