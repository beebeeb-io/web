/**
 * Constellation peer transfer — web receiver.
 *
 * Lightweight unauthenticated page at /receive that lets anyone (with or
 * without a Beebeeb account) receive a file from a Beebeeb sender.
 *
 * Flow:
 *   1. Receiver enters the 6-digit code shown on the sender's screen
 *      (or arrives with ?code=XXXXXX prefilled).
 *   2. POST /transfer/join-by-code with a generated receiver_pk →
 *      session_id + sender_pk + download_token.
 *   3. Derive 4 SAS words from session_id + keys; user verbally verifies
 *      against the sender's screen.
 *   4. Poll /transfer/{id}/status until the sender approves + uploads.
 *   5. GET /transfer/{id}/blob → decrypt under the agreed transfer_key →
 *      "Save to device" triggers a browser download of the TRUE plaintext.
 *   6. POST /transfer/{id}/ack so the server drops the blob.
 *   7. Transfer Receipt is shown with SHA-256 fingerprint of the file.
 *
 * Crypto (real, task 0855b): the receiver generates an ephemeral X25519
 * keypair and sends its public key. After join it performs ECDH against the
 * sender's public key and derives BOTH the AES-256-GCM transfer key and the 4
 * SAS words from the same shared secret + session id — so the SAS words
 * authenticate the real key agreement (MITM protection). The downloaded blob
 * (and the encrypted file_name_hint) are decrypted with the transfer key.
 *
 * Save to vault: if the receiver is logged in with an unlocked vault,
 * a "Save to my Beebeeb" button is shown. On click the DECRYPTED plaintext is
 * uploaded — single-encrypted under the user's master key via the standard
 * chunked upload path (no transfer-layer double-encrypt).
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { BBLogo } from '@beebeeb/shared'
import { BBButton } from '@beebeeb/shared'
import { Icon } from '@beebeeb/shared'
import {
  ApiError,
  ackTransfer,
  downloadTransferBlob,
  getTransferStatus,
  joinTransferByCode,
} from '../lib/api'
import {
  decryptTransferBlob,
  deriveTransferSession,
  fromBase64,
  toBase64,
  transferDecrypt,
  transferGenerateKeypair,
} from '../lib/crypto'
import { useAuth } from '../lib/auth-context'
import { formatBinarySize as formatBytes } from '../lib/format'
import { useKeys } from '../lib/key-context'
import { encryptedUpload } from '../lib/encrypted-upload'
import { ownedItem } from '../lib/owned-item'
import { withNetworkRetry } from '../lib/net-retry'
import { isDroppedLine, saveBlob } from '../lib/share-content'
import { userFriendlyError } from '../lib/user-friendly-error'
import { formatDateTime } from '../lib/dates'

type Phase =
  | 'idle'        // code input shown
  | 'joining'     // POST /join in flight
  | 'verifying'   // SAS shown; waiting for sender approval
  | 'receiving'   // sender approved; downloading
  | 'received'    // bytes in memory; offering "Save to device"
  | 'cancelled'
  | 'error'

const POLL_INTERVAL_MS = 2_000

/**
 * The file as the server keeps it until it is picked up; a line that drops
 * while it comes in is tried again.
 */
function fetchBlob(sessionId: string, token: string): Promise<Blob> {
  return withNetworkRetry(async () => {
    try {
      return await downloadTransferBlob(sessionId, token)
    } catch (err) {
      throw isDroppedLine(err) ? new ApiError('Check your connection and try again.', 0) : err
    }
  })
}

/**
 * Compute SHA-256 of the file's bytes. Returns lowercase hex string.
 * Uses Web Crypto API — available in all modern browsers.
 */
async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const hashBuf = await crypto.subtle.digest('SHA-256', bytes as BufferSource)
  return Array.from(new Uint8Array(hashBuf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

type VaultSavePhase = 'idle' | 'saving' | 'saved' | 'error'

interface ProofData {
  fileName: string
  fileSizeBytes: number
  sha256Hash: string
  sessionId: string
  timestamp: string
}

export function Receive() {
  const [searchParams] = useSearchParams()
  const initialCode = (searchParams.get('code') ?? '').replace(/\D/g, '').slice(0, 6)

  const { user } = useAuth()
  const { isUnlocked, getFileKey, getMasterKey } = useKeys()

  const [phase, setPhase] = useState<Phase>('idle')
  const [errorText, setErrorText] = useState<string | null>(null)
  /** The line dropped while the file came in: the code is used, but this session can still fetch it. */
  const [canGoOn, setCanGoOn] = useState(false)
  const [codeInput, setCodeInput] = useState(initialCode)

  const [sessionId, setSessionId] = useState<string | null>(null)
  const [downloadToken, setDownloadToken] = useState<string | null>(null)
  // The 4 SAS words, derived from the REAL ECDH shared secret + session id.
  const [sasWords, setSasWords] = useState<string[] | null>(null)

  const [savedBlob, setSavedBlob] = useState<Blob | null>(null)
  const [savedFilename, setSavedFilename] = useState<string>('beebeeb-transfer')
  const [proofData, setProofData] = useState<ProofData | null>(null)

  const [vaultSavePhase, setVaultSavePhase] = useState<VaultSavePhase>('idle')
  const [vaultSaveError, setVaultSaveError] = useState<string | null>(null)

  // Mirrors sessionId for the polling timer; lets the closure observe the
  // current session without rebinding every state change.
  const activeSessionRef = useRef<string | null>(null)
  // Receiver's ephemeral X25519 private key, kept off React state (never
  // rendered) and zeroized-on-reset implicitly by dropping the ref.
  const receiverSkRef = useRef<Uint8Array | null>(null)
  // The agreed AES-256-GCM transfer key; used to decrypt the blob + filename.
  const transferKeyRef = useRef<Uint8Array | null>(null)
  // The encrypted filename hint (base64), surfaced on the status response and
  // decrypted with the transfer key once the blob arrives.
  const fileNameHintRef = useRef<string | null>(null)

  const handleSubmitCode = useCallback(async () => {
    const code = codeInput.replace(/\D/g, '')
    if (code.length !== 6) return
    setPhase('joining')
    setErrorText(null)
    setCanGoOn(false)
    fileNameHintRef.current = null
    try {
      // Generate a real ephemeral X25519 keypair; keep the private half in a
      // ref (never rendered) and send the public half as receiver_pk.
      const kp = await transferGenerateKeypair()
      receiverSkRef.current = kp.private
      const res = await joinTransferByCode(code, toBase64(kp.public))

      // Real key agreement: ECDH against the sender's public key, then derive
      // the AES transfer key AND the SAS words from the same shared secret +
      // session id (salted with the 16 raw UUID bytes). The matching SAS words
      // on both screens are the MITM check.
      const { transferKey, sasWords: words } = await deriveTransferSession(
        kp.private,
        fromBase64(res.sender_pk),
        res.session_id,
      )
      transferKeyRef.current = transferKey

      setSessionId(res.session_id)
      setDownloadToken(res.download_token)
      setSasWords(words)
      activeSessionRef.current = res.session_id
      setPhase('verifying')
    } catch (err) {
      setErrorText(userFriendlyError(err))
      setPhase('error')
    }
  }, [codeInput])

  // Auto-submit when the page loads with a valid code in the URL.
  useEffect(() => {
    if (initialCode.length === 6 && phase === 'idle') {
      void handleSubmitCode()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Poll status while waiting for sender approval + upload.
  useEffect(() => {
    if (phase !== 'verifying' || !sessionId || !downloadToken) return
    let stopped = false
    let asking = false
    const tick = async () => {
      if (stopped || asking || activeSessionRef.current !== sessionId) return
      asking = true
      try {
        const status = await getTransferStatus(sessionId, downloadToken)
        if (stopped) return
        if (status.status === 'cancelled' || status.status === 'expired') {
          setPhase('cancelled')
          return
        }
        // The server returns the (transfer_key-encrypted) filename hint on the
        // status response; capture it so we can decrypt the real name on pickup.
        if (status.file_name_hint) {
          fileNameHintRef.current = status.file_name_hint
        }
        if (status.status === 'ready' || (status.blob_size != null && status.blob_size > 0)) {
          setPhase('receiving')
        }
      } catch (err) {
        // Ran out and was cleaned up. Anything else is asked again at the next tick.
        if (!stopped && err instanceof ApiError && err.status === 404) setPhase('cancelled')
      } finally {
        asking = false
      }
    }
    const id = setInterval(tick, POLL_INTERVAL_MS)
    void tick()
    return () => {
      stopped = true
      clearInterval(id)
    }
  }, [phase, sessionId, downloadToken])

  // Download once the sender's blob is ready.
  useEffect(() => {
    if (phase !== 'receiving' || !sessionId || !downloadToken) return
    let cancelled = false
    ;(async () => {
      try {
        const transferKey = transferKeyRef.current
        if (!transferKey) throw new Error('Transfer key not derived')

        const ciphertextBlob = await fetchBlob(sessionId, downloadToken)
        if (cancelled) return

        // Decrypt the blob under the agreed transfer key → the TRUE plaintext.
        const plaintext = await decryptTransferBlob(
          transferKey,
          new Uint8Array(await ciphertextBlob.arrayBuffer()),
        )
        if (cancelled) return
        const plainBlob = new Blob([plaintext as BlobPart], { type: 'application/octet-stream' })
        setSavedBlob(plainBlob)

        // Decrypt the filename hint (transfer_key-encrypted, base64). Falls back
        // to a generic name if the sender omitted it or decryption fails.
        let filename = 'beebeeb-transfer'
        const hint = fileNameHintRef.current
        if (hint) {
          try {
            const nameBytes = await transferDecrypt(transferKey, fromBase64(hint))
            const decoded = new TextDecoder().decode(nameBytes).trim()
            if (decoded) filename = decoded
          } catch {
            // Corrupt/forged hint — keep the generic fallback name.
          }
        }
        setSavedFilename(filename)

        // SHA-256 of the DECRYPTED bytes for the transfer receipt, which
        // appears once it is there: saving does not wait for it.
        const timestamp = new Date().toISOString()
        sha256Hex(plaintext).then(
          (sha256Hash) => setProofData({
            fileName: filename,
            fileSizeBytes: plainBlob.size,
            sha256Hash,
            sessionId,
            timestamp,
          }),
          () => {},
        )

        // ACK so the server drops the blob. Best-effort — server's expiry
        // sweep cleans up after 24h regardless.
        ackTransfer(sessionId, downloadToken).catch(() => {})
        activeSessionRef.current = null
        setPhase('received')
      } catch (err) {
        if (cancelled) return
        setErrorText(userFriendlyError(err))
        setCanGoOn(err instanceof ApiError && (err.status === 0 || err.status >= 500))
        setPhase('error')
      }
    })()
    return () => { cancelled = true }
  }, [phase, sessionId, downloadToken])

  const handleSave = useCallback(() => {
    if (savedBlob) saveBlob(savedBlob, savedFilename)
  }, [savedBlob, savedFilename])

  const handleSaveToVault = useCallback(async () => {
    if (!savedBlob || !user || !isUnlocked) return
    setVaultSavePhase('saving')
    setVaultSaveError(null)
    try {
      // F9: the create's id is core's; its tag travels with the upload.
      const newItemId = await ownedItem.mint(getMasterKey(), 'owner')
      const fileId = newItemId.idText
      const fileKey = await getFileKey(fileId)
      // savedBlob is already the DECRYPTED plaintext — upload it directly so it
      // is single-encrypted under the user's master key (no transfer-layer
      // double-encrypt). savedFilename is the real decrypted name.
      const file = new File([savedBlob], savedFilename, {
        type: savedBlob.type || 'application/octet-stream',
      })
      await encryptedUpload(file, fileId, fileKey, getMasterKey(), undefined, undefined, undefined, undefined, undefined, { newItemId })
      setVaultSavePhase('saved')
    } catch (err) {
      setVaultSaveError(userFriendlyError(err))
      setVaultSavePhase('error')
    }
  }, [savedBlob, savedFilename, user, isUnlocked, getFileKey, getMasterKey])

  return (
    <div className="min-h-screen flex flex-col bg-[#0C0C0D] text-white">
      {/* Header */}
      <header className="px-5 py-4 border-b border-white/10 flex items-center justify-between">
        <BBLogo size={16} />
        <span className="text-[11px] text-white/50 tracking-wide uppercase">
          Receive
        </span>
      </header>

      {/* Body */}
      <main className="flex-1 flex flex-col items-center justify-start px-5 pt-10 pb-8">
        <div className="w-full max-w-[384px]">
          {phase === 'idle' && (
            <CodeEntry
              code={codeInput}
              onChange={setCodeInput}
              onSubmit={handleSubmitCode}
            />
          )}

          {phase === 'joining' && (
            <CenterStatus title="Connecting…" />
          )}

          {phase === 'verifying' && sasWords && (
            <SasVerify words={sasWords} />
          )}

          {phase === 'receiving' && (
            <CenterStatus title="Receiving file…" subtitle="Don't close this tab." />
          )}

          {phase === 'received' && (
            <Received
              filename={savedFilename}
              size={savedBlob?.size ?? 0}
              onSave={handleSave}
              isLoggedIn={!!user && isUnlocked}
              vaultSavePhase={vaultSavePhase}
              vaultSaveError={vaultSaveError}
              onSaveToVault={() => { void handleSaveToVault() }}
              proof={proofData}
            />
          )}

          {phase === 'cancelled' && (
            <ErrorState
              title="Transfer cancelled"
              message="The other side ended this transfer."
              onReset={() => {
                setPhase('idle')
                setSessionId(null)
                setSasWords(null)
                setDownloadToken(null)
                receiverSkRef.current = null
                transferKeyRef.current = null
                fileNameHintRef.current = null
              }}
            />
          )}

          {phase === 'error' && (
            <ErrorState
              title="Transfer failed"
              message={errorText ?? 'Please try again.'}
              onReset={() => {
                setPhase(canGoOn ? 'receiving' : 'idle')
                setErrorText(null)
              }}
            />
          )}
        </div>
      </main>

      {/* Footer — relay disclosure + onboarding CTA */}
      <footer className="px-5 pb-8 pt-4 text-center">
        <p className="text-[11px] text-white/40 mb-6 flex items-center justify-center gap-1.5">
          <Icon name="shield" size={11} className="text-amber" />
          Encrypted relay in the EU. File deleted after pickup.
        </p>
        <a
          href="https://beebeeb.io"
          className="inline-flex items-center gap-2 text-sm text-white/80 hover:text-white transition-colors"
        >
          <span className="font-semibold">Get Beebeeb</span>
          <span className="text-white/50">— encrypted cloud storage</span>
          <Icon name="chevron-right" size={12} className="text-white/50" />
        </a>
      </footer>
    </div>
  )
}

// ─── Sub-views ──────────────────────────────────────

function CodeEntry({
  code,
  onChange,
  onSubmit,
}: {
  code: string
  onChange: (s: string) => void
  onSubmit: () => void
}) {
  return (
    <div className="flex flex-col items-center text-center">
      <h1 className="text-2xl font-semibold text-white mb-2">Receive a file</h1>
      <p className="text-sm text-white/60 mb-8 leading-relaxed">
        Enter the 6-digit code shown on the sender's device.
      </p>

      <input
        type="text"
        inputMode="numeric"
        autoComplete="one-time-code"
        autoFocus
        value={code}
        onChange={(e) => onChange(e.target.value.replace(/\D/g, '').slice(0, 6))}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && code.length === 6) onSubmit()
        }}
        placeholder="000000"
        aria-label="Six-digit transfer code"
        className="w-full font-mono text-center text-amber bg-transparent border-b border-white/15 focus:border-amber outline-none transition-colors py-3 mb-8"
        style={{ fontSize: '40px', letterSpacing: '12px', paddingLeft: '12px' }}
      />

      <BBButton
        variant="amber"
        size="lg"
        className="w-full justify-center"
        onClick={onSubmit}
        disabled={code.length !== 6}
      >
        Continue
      </BBButton>
    </div>
  )
}

function SasVerify({ words }: { words: string[] }) {
  return (
    <div className="flex flex-col items-center text-center">
      <h1 className="text-2xl font-semibold text-white mb-2">Verify with sender</h1>
      <p className="text-sm text-white/60 mb-8 leading-relaxed">
        These four words must match exactly on both screens.
      </p>

      <div className="w-full bg-white/[0.04] border border-amber/30 rounded-xl p-6 mb-6">
        <div
          className="font-mono font-bold text-amber text-center break-words"
          style={{ fontSize: '22px', letterSpacing: '1px', lineHeight: '1.6' }}
        >
          {words.join('  ')}
        </div>
      </div>

      <div className="flex items-center gap-2 text-sm text-white/60">
        <Spinner />
        <span>Waiting for sender to approve…</span>
      </div>
    </div>
  )
}

function CenterStatus({ title, subtitle }: { title: string; subtitle?: string }) {
  return (
    <div className="flex flex-col items-center text-center pt-12">
      <Spinner large />
      <h1 className="text-lg font-semibold text-white mt-6 mb-1">{title}</h1>
      {subtitle && <p className="text-sm text-white/60">{subtitle}</p>}
    </div>
  )
}

// ─── Transfer Receipt card ───────────────────────────────────────────────────

function TransferReceipt({ proof }: { proof: ProofData }) {
  const [copied, setCopied] = useState(false)
  const [receiptExpanded, setReceiptExpanded] = useState(false)

  const proofJson = JSON.stringify({
    session_id: proof.sessionId,
    file_name: proof.fileName,
    file_size_bytes: proof.fileSizeBytes,
    sha256_hash: proof.sha256Hash,
    timestamp: proof.timestamp,
  }, null, 2)

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(proofJson)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      // Clipboard not available — ignore
    }
  }

  const handleDownloadText = () => {
    saveBlob(
      new Blob([proofJson], { type: 'application/json' }),
      `beebeeb-receipt-${proof.sessionId.slice(0, 8)}.json`,
    )
  }

  const handlePrint = () => {
    // Open a minimal print window with the receipt
    const localTime = formatDateTime(proof.timestamp)
    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Beebeeb Transfer Receipt</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
           background: #fff; color: #111; padding: 48px; max-width: 600px; margin: auto; }
    h1 { font-size: 20px; font-weight: 700; margin-bottom: 4px; }
    .sub { font-size: 13px; color: #666; margin-bottom: 28px; }
    .grid { display: grid; grid-template-columns: 140px 1fr; gap: 10px 16px; }
    .label { font-size: 12px; color: #888; font-weight: 500; padding-top: 1px; }
    .value { font-size: 13px; color: #111; word-break: break-all; }
    .mono { font-family: 'JetBrains Mono', 'Courier New', monospace; font-size: 12px; }
    hr { border: none; border-top: 1px solid #e5e5e5; margin: 24px 0; }
    .footer { font-size: 11px; color: #aaa; margin-top: 28px; }
  </style>
</head>
<body>
  <h1>Transfer Receipt</h1>
  <p class="sub">Beebeeb Constellation — verifiable transfer proof</p>
  <div class="grid">
    <span class="label">File name</span>
    <span class="value">${escapeHtml(proof.fileName)}</span>
    <span class="label">Size</span>
    <span class="value">${formatBytes(proof.fileSizeBytes)}</span>
    <span class="label">Timestamp</span>
    <span class="value">${escapeHtml(localTime)} (${escapeHtml(proof.timestamp)})</span>
    <span class="label">Session ID</span>
    <span class="value mono">${escapeHtml(proof.sessionId)}</span>
    <span class="label">SHA-256</span>
    <span class="value mono">${escapeHtml(proof.sha256Hash)}</span>
  </div>
  <hr />
  <p class="footer">This receipt was generated by Beebeeb (beebeeb.io). The SHA-256 hash is computed
  client-side from the received file bytes and can be verified independently with any standard tool.</p>
</body>
</html>`
    const w = window.open('', '_blank', 'width=700,height=600')
    if (!w) return
    w.document.write(html)
    w.document.close()
    w.focus()
    w.print()
  }

  const shortHash = `${proof.sha256Hash.slice(0, 16)}…`

  return (
    <div className="mt-6 w-full">
      <button
        onClick={() => setReceiptExpanded((v) => !v)}
        className="w-full flex items-center justify-between text-left px-4 py-3 bg-white/[0.04] border border-white/10 rounded-lg hover:bg-white/[0.06] transition-colors"
        aria-expanded={receiptExpanded}
      >
        <div className="flex items-center gap-2.5">
          <Icon name="shield" size={14} className="text-amber shrink-0" />
          <span className="text-sm font-medium text-white">Transfer receipt</span>
          <span className="text-xs text-white/40 font-mono">{shortHash}</span>
        </div>
        <Icon
          name="chevron-down"
          size={14}
          className={`text-white/40 shrink-0 transition-transform ${receiptExpanded ? 'rotate-180' : ''}`}
        />
      </button>

      {receiptExpanded && (
        <div className="mt-1 border border-white/10 border-t-0 rounded-b-lg overflow-hidden">
          {/* Receipt rows */}
          <div className="px-4 pt-4 pb-2 space-y-3">
            <ReceiptRow label="File name" value={proof.fileName} />
            <ReceiptRow label="Size" value={formatBytes(proof.fileSizeBytes)} />
            <ReceiptRow
              label="Timestamp"
              value={formatDateTime(proof.timestamp)}
              sub={proof.timestamp}
            />
            <ReceiptRow
              label="Session ID"
              value={proof.sessionId}
              mono
            />
            <ReceiptRow
              label="SHA-256"
              value={proof.sha256Hash}
              mono
            />
          </div>

          {/* Action row */}
          <div className="px-4 pb-4 pt-2 flex gap-2">
            <button
              onClick={() => { void handleCopy() }}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs text-white/70 bg-white/[0.05] hover:bg-white/[0.09] border border-white/10 transition-colors"
            >
              <Icon name={copied ? 'check' : 'copy'} size={12} className={copied ? 'text-amber' : ''} />
              {copied ? 'Copied' : 'Copy proof'}
            </button>
            <button
              onClick={handleDownloadText}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs text-white/70 bg-white/[0.05] hover:bg-white/[0.09] border border-white/10 transition-colors"
            >
              <Icon name="download" size={12} />
              Download JSON
            </button>
            <button
              onClick={handlePrint}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs text-white/70 bg-white/[0.05] hover:bg-white/[0.09] border border-white/10 transition-colors"
            >
              <Icon name="file" size={12} />
              Export PDF
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

function ReceiptRow({
  label,
  value,
  sub,
  mono = false,
}: {
  label: string
  value: string
  sub?: string
  mono?: boolean
}) {
  return (
    <div className="grid grid-cols-[100px_1fr] gap-2 items-start">
      <span className="text-[11px] text-white/40 pt-0.5 font-medium uppercase tracking-wide">
        {label}
      </span>
      <div>
        <span
          className={`text-xs break-all text-white/80 ${mono ? 'font-mono' : ''}`}
        >
          {value}
        </span>
        {sub && (
          <div className="text-[10px] font-mono text-white/30 mt-0.5 break-all">{sub}</div>
        )}
      </div>
    </div>
  )
}

// ─── Received view ───────────────────────────────────────────────────────────

function Received({
  filename,
  size,
  onSave,
  isLoggedIn,
  vaultSavePhase,
  vaultSaveError,
  onSaveToVault,
  proof,
}: {
  filename: string
  size: number
  onSave: () => void
  isLoggedIn: boolean
  vaultSavePhase: VaultSavePhase
  vaultSaveError: string | null
  onSaveToVault: () => void
  proof: ProofData | null
}) {
  // `filename` is the real decrypted name (or the generic fallback).
  const displayName = filename

  return (
    <div className="flex flex-col items-center text-center">
      <div className="w-14 h-14 rounded-2xl bg-amber/15 border border-amber/30 flex items-center justify-center mb-5">
        <Icon name="check" size={26} className="text-amber" />
      </div>
      <h1 className="text-2xl font-semibold text-white mb-2">Transfer complete</h1>
      <p className="text-sm text-white/60 mb-8 leading-relaxed">
        File received. Server copy is being deleted.
      </p>

      <div className="w-full bg-white/[0.04] border border-white/10 rounded-lg p-4 mb-6 flex items-center gap-3 text-left">
        <div className="w-10 h-12 border border-white/15 rounded-md bg-white/[0.04] flex items-center justify-center shrink-0">
          <Icon name="file" size={18} className="text-white/60" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium text-white truncate">{displayName}</div>
          <div className="text-xs text-white/50 mt-0.5">{formatBytes(size)}</div>
        </div>
      </div>

      {/* Primary action: save to device */}
      <BBButton
        variant="amber"
        size="lg"
        className="w-full justify-center gap-2 mb-3"
        onClick={onSave}
      >
        <Icon name="download" size={14} />
        Save to device
      </BBButton>

      {/* Save to vault — shown only when logged in with unlocked vault */}
      {isLoggedIn && vaultSavePhase !== 'saved' && (
        <BBButton
          variant="default"
          size="lg"
          className="w-full justify-center gap-2 bg-amber/10 text-amber border-amber/25 hover:bg-amber/20"
          onClick={onSaveToVault}
          disabled={vaultSavePhase === 'saving'}
        >
          {vaultSavePhase === 'saving' ? (
            <>
              <Spinner />
              Saving to vault…
            </>
          ) : (
            <>
              <Icon name="cloud" size={14} />
              Save to my Beebeeb
            </>
          )}
        </BBButton>
      )}

      {/* Vault save success */}
      {isLoggedIn && vaultSavePhase === 'saved' && (
        <div className="w-full flex flex-col items-center gap-2 mt-1">
          <div className="flex items-center gap-2 text-sm text-amber">
            <Icon name="check" size={14} />
            <span>Saved to your vault</span>
          </div>
          <a
            href="/"
            className="text-xs text-white/50 hover:text-white/80 transition-colors underline underline-offset-2"
          >
            Open Drive
          </a>
        </div>
      )}

      {/* Vault save error */}
      {vaultSavePhase === 'error' && vaultSaveError && (
        <p className="mt-2 text-xs text-red-400 text-center">{vaultSaveError}</p>
      )}

      {/* Not logged in — prompt to sign up */}
      {!isLoggedIn && (
        <a
          href="/signup?intent=save-constellation-file"
          className="mt-2 w-full inline-flex items-center justify-center gap-2 rounded-lg border border-white/10 px-4 py-2.5 text-sm text-white/70 hover:text-white hover:border-white/20 transition-colors"
        >
          <Icon name="cloud" size={14} />
          Create an account to save this file
        </a>
      )}

      {/* Transfer receipt — collapsible, shows SHA-256 fingerprint */}
      {proof && <TransferReceipt proof={proof} />}
    </div>
  )
}

function ErrorState({
  title,
  message,
  onReset,
}: {
  title: string
  message: string
  onReset: () => void
}) {
  return (
    <div className="flex flex-col items-center text-center">
      <div className="w-14 h-14 rounded-2xl bg-white/[0.04] border border-white/10 flex items-center justify-center mb-5">
        <Icon name="x" size={24} className="text-white/70" />
      </div>
      <h1 className="text-xl font-semibold text-white mb-2">{title}</h1>
      <p className="text-sm text-white/60 mb-8 leading-relaxed">{message}</p>
      <BBButton
        variant="default"
        size="md"
        className="w-full justify-center bg-white/[0.06] text-white border-white/15 hover:bg-white/10"
        onClick={onReset}
      >
        Try again
      </BBButton>
    </div>
  )
}

function Spinner({ large = false }: { large?: boolean }) {
  const cls = large ? 'h-8 w-8' : 'h-4 w-4'
  return (
    <svg className={`animate-spin ${cls} text-amber`} viewBox="0 0 24 24" fill="none">
      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3" />
      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
    </svg>
  )
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}
