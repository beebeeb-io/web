// The share-link route that resolves and renders a share.
import { useState, useEffect, useCallback, useMemo } from 'react'
import { useLocation, useParams } from 'react-router-dom'
import { BBLogo } from '@beebeeb/shared'
import { BBButton } from '@beebeeb/shared'
import { BBChip } from '@beebeeb/shared'
import { Icon } from '@beebeeb/shared'
import { ReportDialog } from '../components/report-dialog'
import { formatExpiry, useShareMetaTags } from './share-view/share-meta'
import { ServerViewPanel, UrlAnnotation, ZeroBanner } from './share-view/glassbox'
import { AcquisitionCTA } from './share-view/acquisition-cta'
import { keyErrorMessage, KEY_BYTES, type KeyOutcome, type KeyErrorKind } from './share-view/share-key-outcome'
import { UnknownShareTypeCard } from './share-view/unknown-share-type'
import { KNOWN_SHARE_TYPES } from './share-view/bundle-share-view'
import { BundleShareView } from './share-view/bundle-share-view'
import { LinkPicture, type OpenedShareFile } from './share-view/link-picture'
import { createLinkOpen, linkOpensLeft } from '../lib/link-preview-rule'
import { openLockedShare } from '../lib/link-passphrase'
import {
  getShare,
  verifySharePassphrase,
  downloadSharedFile,
  ApiError,
  type ShareView as ShareViewData,
} from '../lib/api'
import { useAuth, isAuthenticated } from '../lib/auth-context'
import { shareContentRef, V2_NEEDS_FILE_ID_COPY } from './share-view/share-content-ref'
import { fromBase64, toBase64url, unwrapKeyFromShare, initCrypto, readFileMetadata, readNameMetadata, type PinnedMetadata } from '../lib/crypto'
import { UNVERIFIED_FILE_COPY } from '../lib/encrypted-download'
import { isDroppedLine, readShareContent, saveBlob } from '../lib/share-content'
import { withNetworkRetry } from '../lib/net-retry'
import { ensureWasm, formatBytes, isWasmReady } from '../lib/format'
import { userFriendlyError } from '../lib/user-friendly-error'
import { parseShareKey, extractShareKeyToken, decodeShareKeyToken } from '../lib/share-key'
// Task 2238 — the honest page for a folder link minted before this task.
import {
  LEGACY_FOLDER_LINK_COPY,
  isFolderDownloadRefusal,
  isFolderTarget,
} from '../lib/legacy-folder-link'

// ─── Page ─────────────────────────────────────────────────────────────────────

export function ShareViewPage() {
  const { token } = useParams<{ token: string }>()
  // Changes when the whole link is opened again in the same tab with another key.
  const { hash } = useLocation()
  // Task 1471 — the acquisition CTA below used to gate on `!getToken()` (the
  // legacy `bb_session` localStorage slot), which reads a real signed-in
  // Beebeeb user viewing their own shared link as logged out (same bug as
  // pricing.tsx's `isLoggedIn`). Derive from the auth context instead; while
  // it's still loading, show neither state rather than flash the CTA at a
  // visitor who is about to be recognized as signed in.
  const { user: authUser, loading: authLoading } = useAuth()
  const [shareData, setShareData] = useState<ShareViewData | null>(null)
  const [decryptedName, setDecryptedName] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  // Distinct heading for the load-error card — set from the typed server codes
  // (share_revoked / share_expired / not-found) so each reads honestly (0708).
  const [errorTitle, setErrorTitle] = useState<string | null>(null)
  const [passphrase, setPassphrase] = useState('')
  const [verifying, setVerifying] = useState(false)
  const [verifyError, setVerifyError] = useState<string | null>(null)
  const [shaking, setShaking] = useState(false)
  const [downloading, setDownloading] = useState(false)
  /** The open whose file Download has saved. */
  const [savedOpen, setSavedOpen] = useState<unknown>(null)
  const [downloadError, setDownloadError] = useState<string | null>(null)
  const [manualKey, setManualKey] = useState('')
  const [unlockError, setUnlockError] = useState<string | null>(null)
  // Tracks whether we have a usable key (from fragment or manual entry).
  // Lazily initialised from the fragment (task 1531) — getKeyFromFragment is a
  // hoisted function declaration below, so it's callable here despite the
  // textual order — so the key-entry form never flashes for a split second on
  // first paint when a key IS present in the URL (it used to start `false`
  // unconditionally and only flip true once the effect below ran).
  const [keyAvailable, setKeyAvailable] = useState(() => !!getKeyFromFragment())
  // Core reads the key in the link and writes out the sizes. Its module can
  // still be on its way when this page opens: the question about the link, a
  // password and a refusal do not wait for it, only the files do.
  const [core, setCore] = useState<'coming' | 'here' | 'failed'>(() => (isWasmReady() ? 'here' : 'coming'))
  // Precise key-resolution failure (null = no hard error). Surfaced instead of
  // the generic locked UI so the recipient knows what's actually wrong (0709).
  const [keyError, setKeyError] = useState<KeyErrorKind | null>(null)
  // Task 2238 — this `file` share points at a folder: a link minted before
  // folder links existed. Irreparably broken (one wrapper key, no item list),
  // so the page says so instead of failing a download. Set from the server
  // metadata when present, else from the download refusal itself.
  const [legacyFolderLink, setLegacyFolderLink] = useState(false)
  const [reportOpen, setReportOpen] = useState(false)

  // Recipients are anonymous — we never display the share creator's name.
  // See task 0452.
  useShareMetaTags()

  /** Check if raw name looks like encrypted JSON (not a human-readable filename). */
  function isEncryptedName(raw: string | null | undefined): boolean {
    if (!raw) return false
    try {
      const parsed = JSON.parse(raw)
      return parsed && typeof parsed === 'object' && ('nonce' in parsed || 'ciphertext' in parsed)
    } catch {
      return false
    }
  }

  /** Get the display name: decrypted if available, "Encrypted file" if raw is encrypted JSON, raw otherwise. */
  function displayName(): string {
    if (decryptedName) return decryptedName
    if (isEncryptedName(shareData?.name_encrypted)) return 'Encrypted file'
    return shareData?.name_encrypted ?? 'Unknown file'
  }

  // Extract the raw key bytes from the URL fragment (#key=...).
  // For standard shares: this IS the file key.
  // For double-encrypted shares: this is K_c; call resolveFileKeyOutcome() to unwrap.
  function getKeyFromFragment(): Uint8Array | null {
    const hash = window.location.hash
    if (!hash) return null
    // Shared with handleUnlock() below (src/lib/share-key.ts, task 1531) — the
    // manual form used to call fromBase64() directly, which throws on the
    // '-'/'_' that a base64url key (how every key is minted, toBase64url())
    // contains ~75% of the time. Deliberately not URLSearchParams: it decodes
    // '+' as a space, which would corrupt a standard-base64 key.
    const token = extractShareKeyToken(hash)
    if (!token) return null
    try {
      // Length is NOT asserted here — resolveFileKeyOutcome() below needs to
      // tell "a key, but the wrong length" (malformed-key) apart from "no key
      // at all" (no-key), which requires seeing a decoded-but-short array.
      return decodeShareKeyToken(token)
    } catch {
      return null
    }
  }

  /**
   * Resolve the actual file decryption key, discriminating every failure mode.
   * - legacy (pre-0538) share: the fragment IS the file key (32 bytes).
   * - double-encrypted share: the fragment is K_c → unwrap wrapped_file_key.
   *
   * The previous code silently returned the fragment as the file key whenever
   * `double_encrypted` was falsy — so a modern share whose flag was dropped fed
   * K_c in as the file key and decryption failed under a generic message. We now
   * treat a flag/wrapped_file_key disagreement as a hard `damaged-link`, never a
   * silent wrong-key guess, and assert every resolved key is exactly 32 bytes.
   */
  async function resolveFileKeyOutcome(shareData: ShareViewData | null): Promise<KeyOutcome> {
    const fragment = getKeyFromFragment()
    if (!fragment) return { kind: 'no-key' }
    if (fragment.length !== KEY_BYTES) return { kind: 'malformed-key' }

    const isDouble = shareData?.double_encrypted === true
    const hasWrapped = !!shareData?.wrapped_file_key

    // Inconsistent metadata ⇒ the share record/link is damaged. Do NOT fall back
    // to treating K_c as the file key (the old silent bug).
    if (isDouble !== hasWrapped) return { kind: 'damaged-link' }

    // Legacy share: the fragment is the file key directly.
    if (!isDouble) return { kind: 'ok', key: fragment }

    // Double-encrypted: unwrap wrapped_file_key with K_c (the fragment).
    try {
      await initCrypto()
    } catch {
      return { kind: 'crypto-unavailable' }
    }
    try {
      const wrappedBytes = fromBase64(shareData!.wrapped_file_key!)
      const fileKey = await unwrapKeyFromShare(fragment, wrappedBytes)
      // A wrong K_c fails AES-GCM auth (caught below); a successful unwrap that
      // is not 32 bytes means a corrupt wrapped_file_key — treat as wrong-key.
      if (fileKey.length !== KEY_BYTES) return { kind: 'wrong-key' }
      return { kind: 'ok', key: fileKey }
    } catch {
      return { kind: 'wrong-key' }
    }
  }

  useEffect(() => {
    if (core !== 'coming') return
    let live = true
    void ensureWasm().then(() => {
      if (!live) return
      // Together, so that the form for a key never shows for a link that has one.
      setKeyAvailable(!!getKeyFromFragment())
      setCore(isWasmReady() ? 'here' : 'failed')
    })
    return () => { live = false }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [core])

  // Re-evaluate the key fragment whenever the token or the fragment changes
  // (navigating between share links in the same tab should not carry over a
  // previous share's key).
  useEffect(() => {
    setKeyAvailable(!!getKeyFromFragment())
  }, [token, hash])

  // K_c is a bundle's single fragment key; a truncated/absent fragment → no key
  // (the view prompts the recipient to re-copy the whole link). One key per
  // link: the bundle view opens its list again whenever this changes.
  const bundleKey = useMemo(() => {
    const fragment = getKeyFromFragment()
    return fragment && fragment.length === KEY_BYTES ? fragment : null
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, hash, core])

  useEffect(() => {
    if (!token) return
    // Reset all share-specific state immediately so we never show stale data
    // from a previous share (e.g. a passphrase form from share A briefly
    // appearing while share B — which is open — is loading).
    setShareData(null)
    setDecryptedName(null)
    setError(null)
    setErrorTitle(null)
    setPassphrase('')
    setVerifyError(null)
    setDownloadError(null)
    setLegacyFolderLink(false)
    setUnlockError(null)
    setKeyError(null)
    // Defensive (0709 cross-pollination from mobile 0710): also clear the
    // manually-entered key and any open report dialog so nothing from share A
    // carries into share B on an SPA route change. (The decryption key itself is
    // read live from the URL fragment and the decrypted blob is revoked
    // immediately in handleDownload — neither is ever held in per-share state.)
    setManualKey('')
    setReportOpen(false)
    setLoading(true)
    const ac = new AbortController()
    // 429s are retried by the fetch wrapper (rate-limit-backoff), the one owner.
    // A line that drops for a moment is ridden out here.
    withNetworkRetry(() => getShare(token), ac.signal)
      .then((data) => {
        if (ac.signal.aborted) return
        setShareData(data)
        // Task 2238: a `file` share whose target is a folder (a link minted
        // before folder links existed) cannot download anything. Detect it from
        // the metadata when the server reports `is_folder`, so the recipient
        // reads the truth immediately rather than after a failed download.
        if (isFolderTarget(data)) setLegacyFolderLink(true)
        setLoading(false)
      })
      .catch((e) => {
        if (ac.signal.aborted) return
        // Typed server codes (0708): expired → 410, revoked → 403, not-found → 404.
        // Split them so the recipient reads the truth, not a generic failure.
        if (e instanceof ApiError && (e.status === 410 || e.message === 'share_expired')) {
          setErrorTitle('This link has expired')
          setError('The sender set a time limit on this share. Ask them for a new link.')
        } else if (e instanceof ApiError && (e.status === 403 || e.message === 'share_revoked')) {
          setErrorTitle('This link was revoked')
          setError('The sender turned off this share link. Ask them for a new one.')
        } else if (e instanceof ApiError && e.status === 404) {
          setErrorTitle('Share not found')
          setError('This link could not be found. Check that you copied the whole link.')
        } else {
          setErrorTitle('This link could not be opened')
          setError(userFriendlyError(e))
        }
        setLoading(false)
      })
    return () => ac.abort()
  }, [token])

  // Decrypt the filename using the resolved file key.
  // For double-encrypted shares, resolveFileKeyOutcome() unwraps the wrapped_file_key first.
  useEffect(() => {
    if (!shareData?.name_encrypted) return
    let cancelled = false
    async function decrypt() {
      try {
        const nameEnc = shareData!.name_encrypted!

        // Legacy plaintext name (stored before encryption was added)
        if (!nameEnc.startsWith('{')) {
          if (!cancelled) setDecryptedName(nameEnc)
          return
        }

        await initCrypto()
        const outcome = await resolveFileKeyOutcome(shareData)
        if (cancelled) return
        // Hard key errors are surfaced by the dedicated effect below; here we
        // simply leave the name as the encrypted placeholder.
        if (outcome.kind !== 'ok') return
        const fileKey = outcome.key
        // Core's display reader: the name subkey first (names sealed since core
        // 1908), then the legacy raw key; a JSON {name, mime_type} or a bare
        // legacy filename inside (task 1943).
        const { name: displayName } = await readNameMetadata(fileKey, nameEnc)
        if (!cancelled) setDecryptedName(displayName)
      } catch {
        // Can't decrypt -- will show encrypted placeholder
      }
    }
    decrypt()
    return () => { cancelled = true }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shareData, keyAvailable, hash])

  // Surface a precise key-resolution error as soon as the share metadata is
  // known and a #key= fragment is present — so a damaged / wrong / truncated
  // link shows actionable copy instead of the generic locked state.
  useEffect(() => {
    if (!shareData || shareData.error || shareData.requires_passphrase || !keyAvailable) {
      setKeyError(null)
      return
    }
    let cancelled = false
    resolveFileKeyOutcome(shareData).then((outcome) => {
      if (cancelled) return
      setKeyError(outcome.kind === 'ok' || outcome.kind === 'no-key' ? null : outcome.kind)
    })
    return () => { cancelled = true }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shareData, keyAvailable, hash])

  /**
   * Handle manual key entry to unlock the file. Accepts everything
   * getKeyFromFragment() does — base64url or standard base64, padded or not,
   * a bare key, a `#key=…` value, or a whole pasted share link — via the
   * SAME parser (src/lib/share-key.ts, task 1531). Pre-1531 this called
   * fromBase64() directly, which threw on the '-'/'_' every base64url key
   * (how every key is minted) has a ~75% chance of containing.
   */
  const handleUnlock = useCallback(async () => {
    const trimmed = manualKey.trim()
    if (!trimmed) return

    setUnlockError(null)

    let keyBytes: Uint8Array
    try {
      keyBytes = parseShareKey(trimmed)
    } catch {
      setUnlockError('Invalid key format. Check that you pasted the full key.')
      return
    }

    // Always re-emit as canonical base64url — whatever form the user pasted
    // (standard base64, a bare fragment, or a whole URL), the fragment
    // getKeyFromFragment() reads back must be a clean `#key=<base64url>`.
    window.location.hash = '#key=' + encodeURIComponent(toBase64url(keyBytes))
    setKeyAvailable(true)
  }, [manualKey])

  const handleVerify = useCallback(async () => {
    if (!token || !passphrase.trim()) return
    setVerifying(true)
    setVerifyError(null)
    try {
      const { data, passphrase: accepted } = await openLockedShare(passphrase, (p) => verifySharePassphrase(token, p))
      setPassphrase(accepted)
      setShareData(data)
    } catch (e) {
      if (!(e instanceof ApiError)) {
        setVerifyError('Something went wrong. Try again.')
      } else if (e.status === 401) {
        setVerifyError('Incorrect password — try again')
      } else if (e.status === 429) {
        // The server's own sentence: too many attempts, try again later.
        setVerifyError(e.message)
      } else if (e.status === 410 || e.message === 'share_expired') {
        setVerifyError('This link has expired')
      } else if (e.status === 403 || e.message === 'share_revoked') {
        setVerifyError('This link was revoked')
      } else {
        setVerifyError(userFriendlyError(e))
      }
      setShaking(true)
      setTimeout(() => setShaking(false), 450)
    } finally {
      setVerifying(false)
    }
  }, [token, passphrase])

  const hasKey = keyAvailable

  // One open per link: the picture above the name and Download share the
  // bytes it fetched, so there is no second fetch and no second open.
  const linkOpen = useMemo(
    () =>
      createLinkOpen<OpenedShareFile>(async (shouldReport) => {
        if (!token || !shareData) return null

        // Resolve the file key — distinct, honest message per failure (no silent
        // generic "Decryption failed"). Surfaces the same precise error card.
        const outcome = await resolveFileKeyOutcome(shareData)
        if (outcome.kind !== 'ok') {
          if (shouldReport()) {
            if (outcome.kind === 'no-key') {
              setDownloadError('Add the decryption key from the share link to open this file.')
            } else {
              // The dedicated key-error card renders the precise message — don't also
              // duplicate it in the small download-error box.
              setKeyError(outcome.kind)
            }
          }
          return null
        }
        const fileKey = outcome.key
        if (shouldReport()) setDownloadError(null)

        try {
          // Ensure WASM crypto worker is ready before we try to decrypt — the
          // filename-decrypt useEffect may have failed silently, leaving the
          // worker uninitialized when the user clicks Download.
          await initCrypto()

          // The content pin from the file's authenticated metadata (core's FILE
          // reader, task 1943). Unreadable: refuse before downloading anything.
          let metadata: PinnedMetadata
          try {
            metadata = await readFileMetadata(fileKey, shareData.name_encrypted ?? '')
          } catch {
            if (shouldReport()) setDownloadError(UNVERIFIED_FILE_COPY)
            return null
          }
          // Every v2 frame binds the file id. A server that predates `file_id` on
          // the single-file share response cannot open a v2-pinned file here.
          const contentRef = shareContentRef(shareData.file_id, metadata)
          if (!contentRef) {
            if (shouldReport()) setDownloadError(V2_NEEDS_FILE_ID_COPY)
            return null
          }

          // Ride out transient network blips (fetch-throws → ApiError status 0);
          // HTTP errors (expired/revoked/passphrase) bubble immediately, not retried.
          const download = await withNetworkRetry(() => downloadSharedFile(token, passphrase || undefined))
          const file = await readShareContent({
            download,
            fileKey,
            content: contentRef,
            mimeType: shareData.mime_type || 'application/octet-stream',
            size: shareData.size_bytes,
            chunkCount: shareData.chunk_count,
          })
          return { blob: file, name: metadata.name }
        } catch (err) {
          // A picture that started by itself stays silent: the sign of today stands there and Download works on.
          // A press on the picture or on Download reports the error.
          if (!shouldReport()) return null
          // Task 2238: a folder link from before folder links existed. The server
          // refuses the download itself ("cannot download a folder") — show the
          // explanation, never the raw refusal. Servers that report `is_folder` in
          // the metadata already flipped this on load; this covers the rest.
          if (isFolderDownloadRefusal(err)) {
            setLegacyFolderLink(true)
            return null
          }
          // Log the real error so devtools surfaces WASM init failures, size
          // calculation errors, or anything else hiding behind the generic
          // user-facing message below.
          if (import.meta.env.DEV) console.error('[share-view] download failed:', err)
          // Distinguish a dropped line and server errors (ApiError with a real
          // message) from local decryption failures, so users see actionable text
          // instead of a misleading "incorrect key" hint.
          if (isDroppedLine(err)) {
            setDownloadError(userFriendlyError(new ApiError('Network error', 0)))
          } else if (err instanceof ApiError && err.message) {
            setDownloadError(err.message)
          } else {
            setDownloadError('Decryption failed. The share link may have an incorrect key.')
          }
          return null
        }
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [token, shareData, passphrase],
  )

  // The bytes and their address go away when the page closes or the link changes.
  useEffect(() => () => linkOpen.clear(), [linkOpen])

  const handleDownload = useCallback(async () => {
    if (!token || !shareData) return
    setDownloading(true)
    try {
      const opened = await linkOpen.load(true)
      if (opened) {
        saveBlob(opened.blob, decryptedName ?? opened.name)
        setSavedOpen(linkOpen)
      }
    } finally {
      setDownloading(false)
    }
  }, [token, shareData, linkOpen, decryptedName])

  // Save-Data: the line is counted, so the picture asks before fetching.
  const saveData = useMemo(() => {
    if (typeof navigator === 'undefined') return false
    const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection
    return Boolean(connection?.saveData)
  }, [])

  // Honeycomb background pattern
  const honeycombBg = (
    <div
      className="absolute inset-0 opacity-[0.04]"
      style={{
        backgroundImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='56' height='100' viewBox='0 0 56 100'%3E%3Cpath d='M28 66L0 50L0 16L28 0L56 16L56 50L28 66Z' fill='none' stroke='%23000' stroke-width='1'/%3E%3C/svg%3E")`,
        backgroundSize: '56px 100px',
      }}
    />
  )

  const waiting = (
    <div className="min-h-screen flex items-center justify-center bg-paper">
      <svg className="animate-spin h-6 w-6 text-amber" viewBox="0 0 24 24" fill="none">
        <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3" />
        <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
      </svg>
    </div>
  )

  if (loading) return waiting

  // Expired or max opens reached
  if (shareData?.error) {
    const isExpired = shareData.error === 'expired'
    return (
      <div className="min-h-screen flex items-center justify-center bg-paper relative overflow-hidden">
        {honeycombBg}
        <div className="relative w-full max-w-[28rem] mx-4">
          <div className="text-center">
            <div><BBLogo size={16} /></div>

            {/* E2EE badge */}
            <div className="mt-4 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full border border-amber/30 bg-amber-bg text-[11.5px] font-medium text-amber-deep">
              <Icon name="lock" size={11} className="shrink-0" />
              Beebeeb — End-to-end encrypted
            </div>

            <div className="mt-6 bg-paper border border-line-2 rounded-xl shadow-3 overflow-hidden">
              <div className="p-8 text-center">
                <div className={`w-14 h-14 mx-auto mb-5 rounded-2xl flex items-center justify-center ${
                  isExpired ? 'bg-amber-bg' : 'bg-red/10'
                }`}>
                  <Icon
                    name={isExpired ? 'clock' : 'shield'}
                    size={26}
                    className={isExpired ? 'text-amber-deep' : 'text-red-text'}
                  />
                </div>
                <h2 className="text-[17px] font-semibold text-ink mb-2">
                  {isExpired ? 'This link has expired' : 'Link unavailable'}
                </h2>
                <p className="text-[13px] text-ink-3 leading-relaxed">
                  {isExpired
                    ? 'The sender set a time limit on this share. Ask them to send a new link.'
                    : (shareData.message ?? 'This share link is no longer accessible.')}
                </p>
                <a
                  href="https://app.beebeeb.io/signup"
                  className="mt-6 inline-flex items-center gap-2 px-5 py-2 bg-amber text-on-amber text-[13px] font-semibold rounded-lg hover:brightness-95 active:brightness-90 transition-all no-underline"
                >
                  Try Beebeeb free for 14 days
                </a>
              </div>
              <div className="px-8 py-3.5 bg-paper-2 border-t border-line">
                <div className="flex items-center justify-center gap-1.5 text-[11px] text-ink-3">
                  <Icon name="shield" size={11} className="text-amber-deep" />
                  End-to-end encrypted · Stored in the EU
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    )
  }

  // General error
  const failure = (title: string, body: string) => (
    <div className="min-h-screen flex items-center justify-center bg-paper relative overflow-hidden">
      {honeycombBg}
      <div className="relative w-full max-w-[28rem] mx-4">
        <div className="text-center">
          <BBLogo size={16} />
          <div className="mt-8 bg-paper border border-line-2 rounded-xl shadow-3 p-8 text-center">
            <div className="w-14 h-14 mx-auto mb-4 rounded-2xl bg-red/10 flex items-center justify-center">
              <Icon name="x" size={24} className="text-red-text" />
            </div>
            <h2 className="text-lg font-semibold text-ink mb-2">{title}</h2>
            <p className="text-sm text-ink-3">{body}</p>
          </div>
        </div>
      </div>
    </div>
  )

  if (error) return failure(errorTitle ?? 'Share not found', error)

  // Passphrase required — explicit boolean check so open shares (where the
  // server omits this field entirely) never accidentally trigger the form.
  if (shareData?.requires_passphrase === true) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-paper relative overflow-hidden">
        {honeycombBg}
        <div className="relative w-full max-w-[28rem] mx-4">
          <div className="text-center mb-8">
            <BBLogo size={16} />
          </div>
          <div className="bg-paper border border-line-2 rounded-xl shadow-3 overflow-hidden">
            <div className="px-6 py-4 border-b border-line flex items-center gap-2.5">
              <Icon name="lock" size={14} className="text-amber-deep" />
              <span className="text-sm font-semibold">Password protected</span>
            </div>
            <div className="p-6">
              <p className="text-sm text-ink-3 mb-4">
                This file is protected with a password. Enter it below to open the file.
              </p>
              <div className={`flex items-center gap-2 border rounded-md bg-paper px-3 py-2 mb-3 focus-within:ring-2 focus-within:ring-amber/30 transition-colors ${verifyError ? 'border-red/60 focus-within:border-red/60' : 'border-line focus-within:border-amber-deep'} ${shaking ? 'shake' : ''}`}>
                <Icon name="key" size={14} className="text-ink-3 shrink-0" />
                <input
                  type="password"
                  value={passphrase}
                  onChange={(e) => { setPassphrase(e.target.value); setVerifyError(null) }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleVerify()
                  }}
                  placeholder="Enter password"
                  aria-label="Share password"
                  className="flex-1 bg-transparent text-sm text-ink outline-none placeholder:text-ink-4"
                  autoFocus
                />
              </div>
              {verifyError && (
                <p className="text-xs text-red-text mb-3 flex items-center gap-1">
                  <span>{verifyError}</span>
                </p>
              )}
              <BBButton
                variant="amber"
                size="md"
                className="w-full justify-center gap-2"
                onClick={handleVerify}
                disabled={verifying || !passphrase.trim()}
              >
                <Icon name="lock" size={13} />
                {verifying ? 'Verifying...' : 'Unlock file'}
              </BBButton>
            </div>
            <div className="px-6 py-3 bg-paper-2 border-t border-line">
              <div className="flex items-center justify-center gap-1.5 text-[11px] text-ink-3">
                <Icon name="shield" size={11} className="text-amber-deep" />
                End-to-end encrypted with Beebeeb
              </div>
            </div>
          </div>
        </div>
      </div>
    )
  }

  // ── Unknown share_type guard (task 0417 §5) — MUST come before any single-
  //    file rendering. A share_type this client doesn't implement (a future
  //    type added server-side) renders an honest upgrade card, never a
  //    misrendered single-file view. `undefined`/'file' → single-file (legacy).
  if (shareData?.share_type && !KNOWN_SHARE_TYPES.has(shareData.share_type)) {
    return <UnknownShareTypeCard shareType={shareData.share_type} />
  }

  // From here on the page shows what core reads and writes out.
  if (core === 'coming') return waiting
  if (core === 'failed') {
    const { title, body } = keyErrorMessage('crypto-unavailable')
    return failure(title, body)
  }

  // ── Bundle branch (task 0417): ordered multi-file manifest ──────────────────
  if (shareData?.share_type === 'bundle' && token) {
    return <BundleShareView token={token} data={shareData} clientKey={bundleKey} passphrase={passphrase || undefined} />
  }

  // ── Legacy folder link (task 2238) — a `file` share whose target is a folder.
  //    Irreparably broken; say what is true instead of failing a download. ────
  if (legacyFolderLink && token) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-paper relative overflow-hidden py-8">
        {honeycombBg}
        <div className="relative w-full max-w-[28rem] mx-4">
          <div className="text-center mb-4">
            <div><BBLogo size={16} /></div>
            <div className="mt-3 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full border border-amber/30 bg-amber-bg text-[11.5px] font-medium text-amber-deep">
              <Icon name="lock" size={11} className="shrink-0" />
              Beebeeb — End-to-end encrypted
            </div>
          </div>
          <div className="bg-paper border border-line-2 rounded-xl shadow-3 overflow-hidden">
            <div className="px-6 py-4 border-b border-line flex items-center gap-2.5">
              <Icon name="share" size={14} className="text-ink" />
              <span className="text-sm font-semibold">Shared folder</span>
            </div>
            <div className="p-6" role="status">
              <div className="flex items-start gap-3">
                <div className="w-11 h-[52px] border rounded-md flex items-center justify-center shrink-0 bg-amber-bg border-amber-deep/30">
                  <Icon name="lock" size={18} className="text-amber-deep" />
                </div>
                <p className="text-[13px] text-ink leading-relaxed">{LEGACY_FOLDER_LINK_COPY}</p>
              </div>
            </div>
            <div className="px-6 py-3 bg-paper-2 border-t border-line">
              <div className="flex items-center justify-center gap-1.5 text-[11px] text-ink-3">
                <Icon name="shield" size={11} className="text-amber-deep" />
                End-to-end encrypted with Beebeeb
              </div>
            </div>
          </div>
        </div>
      </div>
    )
  }

  // File info view
  return (
    <div className="min-h-screen flex items-center justify-center bg-paper relative overflow-hidden py-8">
      {honeycombBg}
      <div className="relative w-full max-w-[28rem] mx-4">
        <div className="text-center mb-4">
          <div><BBLogo size={16} /></div>
          {/* Prominent E2EE badge below logo */}
          <div className="mt-3 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full border border-amber/30 bg-amber-bg text-[11.5px] font-medium text-amber-deep">
            <Icon name="lock" size={11} className="shrink-0" />
            Beebeeb — End-to-end encrypted
          </div>
        </div>

        {/* ── Glassbox: zero-knowledge banner — only shown when key is present ── */}
        {hasKey && !keyError && <ZeroBanner />}

        {/* ── Main file card ── */}
        <div className="bg-paper border border-line-2 rounded-xl shadow-3 overflow-hidden">
          {/* Header */}
          <div className="px-6 py-4 border-b border-line flex items-center gap-2.5">
            <Icon name="share" size={14} className="text-ink" />
            <span className="text-sm font-semibold">Shared file</span>
            <BBChip variant="amber">
              <span className="flex items-center gap-1 text-[9.5px]">
                <Icon name="lock" size={9} /> E2EE
              </span>
            </BBChip>
            {shareData?.double_encrypted && (
              <BBChip variant="amber">
                <span className="flex items-center gap-1 text-[9.5px]">
                  <Icon name="shield" size={9} /> Double encrypted
                </span>
              </BBChip>
            )}
          </div>

          {/* What was sent stands above its name, full width of the card: a
              photo, a PDF's first page, a film with a play button, or the sign
              of today. */}
          {hasKey && !keyError && decryptedName && shareData && (
            <LinkPicture
              key={`${token ?? ''}:${hash}`}
              name={decryptedName}
              mime={shareData.mime_type}
              sizeBytes={shareData.size_bytes}
              opensLeft={linkOpensLeft(shareData.max_opens, shareData.open_count)}
              saveData={saveData}
              load={(wantReport = false) => linkOpen.load(wantReport)}
              opened={savedOpen === linkOpen}
            />
          )}

          {/* File info */}
          <div className="p-6">
            {(!hasKey || keyError || !decryptedName || !shareData) && (
              <div className="flex items-start gap-3 mb-5">
                <div className={`w-11 h-[52px] border rounded-md flex items-center justify-center shrink-0 ${
                  hasKey && decryptedName
                    ? 'bg-paper-2 border-line'
                    : 'bg-amber-bg border-amber-deep/30'
                }`}>
                  <Icon
                    name={hasKey && decryptedName ? 'file' : 'lock'}
                    size={18}
                    className={hasKey && decryptedName ? 'text-ink-3' : 'text-amber-deep'}
                  />
                </div>
                <div className="flex-1 min-w-0">
                  <h2 className="text-[15px] font-semibold text-ink leading-snug break-all">
                    {displayName()}
                  </h2>
                  <div className="flex items-center gap-1.5 mt-1.5 flex-wrap">
                    {shareData?.size_bytes != null && (
                      <span className="font-mono text-[11.5px] text-ink-3 bg-paper-2 border border-line rounded px-1.5 py-0.5">
                        {formatBytes(shareData.size_bytes)}
                      </span>
                    )}
                    {(!hasKey || !decryptedName) && (
                      <span className="flex items-center gap-1 text-[11.5px] text-amber-deep font-medium">
                        <Icon name="lock" size={10} className="shrink-0" />
                        Encrypted
                      </span>
                    )}
                  </div>
                </div>
              </div>
            )}
            {hasKey && !keyError && decryptedName && shareData && (
              <div>
                <h2 className="text-[15px] font-semibold text-ink leading-snug break-all">
                  {displayName()}
                </h2>
                {shareData.size_bytes != null && (
                  <div className="flex items-center gap-1.5 mt-1.5 flex-wrap">
                    <span className="inline-block font-mono text-[11.5px] leading-[17px] text-ink-3 bg-paper-2 border border-line rounded px-1.5 py-0.5">
                      {formatBytes(shareData.size_bytes)}
                    </span>
                  </div>
                )}
              </div>
            )}

            {/* Details */}
            {/* Recipients are anonymous — we deliberately do not show "Shared
                by …" here. The creator's identity is never exposed to
                unauthenticated viewers. See task 0452. */}
            <div className="grid gap-2 mt-5 mb-5 text-xs leading-[18px]">
              {shareData?.expires_at !== undefined && (
                <div className="flex gap-3">
                  <span className="text-ink-3 w-[80px] shrink-0">Expires</span>
                  <span className="text-ink-2">{formatExpiry(shareData.expires_at)}</span>
                </div>
              )}
              {shareData?.open_count != null && shareData?.max_opens != null && (
                <div className="flex gap-3">
                  <span className="text-ink-3 w-[80px] shrink-0">Opens</span>
                  <span className="text-ink-2">{shareData.open_count} / {shareData.max_opens}</span>
                </div>
              )}
            </div>

            {/* Precise key-resolution error — the link is damaged / truncated /
                wrong-key, or crypto failed to load. Honest, actionable copy
                instead of the generic locked state (0709). */}
            {keyError && (() => {
              const msg = keyErrorMessage(keyError)
              return (
                <div className="border border-red/30 bg-red/5 rounded-lg p-4" role="alert">
                  <div className="flex items-center gap-2 mb-1.5">
                    <Icon name="shield" size={14} className="text-red-text shrink-0" />
                    <span className="text-sm font-semibold text-ink">{msg.title}</span>
                  </div>
                  <p className="text-xs text-ink-2 leading-relaxed">{msg.body}</p>
                </div>
              )
            })()}

            {/* Download button — only when a usable decryption key is in the URL */}
            {hasKey && !keyError && (
              <BBButton
                variant="amber"
                size="lg"
                className="w-full justify-center gap-2"
                onClick={handleDownload}
                disabled={downloading}
              >
                <Icon name="download" size={14} />
                {downloading ? 'Downloading…' : 'Download'}
              </BBButton>
            )}

            {/* Key entry form — when no key is present */}
            {!hasKey && !keyError && (
              <div className="border border-line-2 rounded-lg bg-paper-2 p-4">
                <div className="flex items-center gap-2 mb-2">
                  <Icon name="lock" size={14} className="text-amber-deep" />
                  <span className="text-sm font-medium text-ink">This file is encrypted</span>
                </div>
                <p className="text-xs text-ink-3 mb-3">
                  Enter the decryption key to access this file.
                </p>
                <div className="flex items-center gap-2 border border-line rounded-md bg-paper px-3 py-2 mb-3 focus-within:border-amber-deep focus-within:ring-2 focus-within:ring-amber/30 transition-colors">
                  <Icon name="key" size={13} className="text-ink-3 shrink-0" />
                  <input
                    type="text"
                    value={manualKey}
                    onChange={(e) => {
                      setManualKey(e.target.value)
                      setUnlockError(null)
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') handleUnlock()
                    }}
                    placeholder="Paste decryption key"
                    className="flex-1 bg-transparent font-mono text-xs text-ink outline-none placeholder:text-ink-4"
                    autoFocus
                  />
                </div>
                {unlockError && (
                  <p className="text-xs text-red-text mb-3">{unlockError}</p>
                )}
                <BBButton
                  variant="amber"
                  size="md"
                  className="w-full justify-center gap-2"
                  onClick={handleUnlock}
                  disabled={!manualKey.trim()}
                >
                  <Icon name="lock" size={13} />
                  Unlock file
                </BBButton>
              </div>
            )}

            {downloadError && (
              <div className="mt-3 px-3 py-2 bg-red/10 border border-red/30 rounded-md text-xs text-red-text text-center">
                {downloadError}
              </div>
            )}

            {/* ── Glassbox: URL annotation + server view — only when key present ── */}
            {hasKey && !keyError && token && (
              <>
                <UrlAnnotation />
                <ServerViewPanel
                  token={token}
                  passphrase={passphrase || undefined}
                  decryptedName={decryptedName}
                  nameEncrypted={shareData?.name_encrypted}
                  limitedOpens={shareData?.max_opens != null}
                />
              </>
            )}
          </div>

          {/* Footer */}
          <div className="px-6 py-3 bg-paper-2 border-t border-line">
            <div className="flex items-center justify-center gap-1.5 text-[11px] text-ink-3">
              <Icon name="shield" size={11} className="text-amber-deep" />
              End-to-end encrypted with Beebeeb
            </div>
            {/* Learn more + Report */}
            <div className="flex items-center justify-center gap-3 mt-1.5">
              <a
                href="https://beebeeb.io/security"
                target="_blank"
                rel="noopener noreferrer"
                className="text-[11px] text-ink-3 hover:text-ink-2 transition-colors underline-offset-2 hover:underline"
              >
                Learn more about our encryption →
              </a>
              <span className="text-ink-4">·</span>
              <button
                type="button"
                onClick={() => setReportOpen(true)}
                className="text-[11px] text-ink-3 hover:text-ink-2 transition-colors underline-offset-2 hover:underline"
              >
                Report this link
              </button>
            </div>
          </div>
        </div>

        {token && (
          <ReportDialog
            open={reportOpen}
            onClose={() => setReportOpen(false)}
            shareToken={token}
          />
        )}

        {/* Acquisition CTA — only for unauthenticated visitors.
            We do NOT pass a sharer name: the server no longer returns one,
            and we deliberately keep the recipient anonymous. See task 0452. */}
        {!authLoading && !isAuthenticated(authUser) && (() => {
          const sharerId = shareData?.sharer_id
          const params = new URLSearchParams({ ref: 'share' })
          if (sharerId) params.set('sharer', sharerId)
          const signupUrl = `https://app.beebeeb.io/signup?${params.toString()}`
          return (
            <AcquisitionCTA signupUrl={signupUrl} />
          )
        })()}
      </div>
    </div>
  )
}
