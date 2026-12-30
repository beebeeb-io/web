/**
 * File editor (task 1563) — CodeMirror 6 editing surface for a file already
 * open in FilePreview. Owns: the doc/dirty state, the ⌘S save flow (encrypt
 * client-side, upload as a NEW VERSION of the same file through the
 * existing `encryptedUpload` path — no new server endpoints), the
 * pre-save conflict check, find/replace (via CodeMirror's own panel),
 * soft-wrap, and the markdown split view.
 *
 * Does NOT own the "close the whole preview while dirty" guard — that's
 * FilePreview's job, since it owns the close button. This component reports
 * dirty state up (`onDirtyChange`) and asks before it exits edit mode on its
 * own "Done editing" button (`onRequestExitEdit` is only called once this
 * component has itself confirmed there's nothing to lose) — distinct from
 * PreviewChrome's own back button, which always closes the whole preview.
 * This component's own toolbar (Done / Split preview / Wrap / Save) renders
 * via a PORTAL into a DOM node PreviewChrome's top bar owns
 * (`toolbarSlotEl`), so the filename/back control and the editor's controls
 * share ONE header row instead of two stacked ones (PR #103 review: "double
 * header" — the filename used to appear both in PreviewChrome's bar and in
 * this component's own header).
 */

import { forwardRef, memo, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import Markdown from 'react-markdown'
import { Icon, BBButton } from '@beebeeb/shared'
import type { DriveFile } from '../../lib/api'
import { getFile, listVersions } from '../../lib/api'
import { endSentUpload, type SentUpload } from '../../lib/sent-upload'
import { discardInFlightUpload } from '../../lib/upload-discard'
import { decryptToBlob } from '../../lib/encrypted-download'
import { OWNER_REPAIR_READ_ONLY, isOwnerRepairReadOnly } from '../../lib/owner-repair'
import { assertCurrentVersionWritable } from '../../lib/owner-write-guard'
import { encryptedUpload } from '../../lib/encrypted-upload'
import { readFileMetadata } from '../../lib/crypto'
import { fileChangedSince } from '../../lib/upload-resume'
import { contentKeyBytes, isRequestUpload } from '../../lib/request-row'
import { editorSaveFailure, freshSaveTargetFor } from '../../lib/owner-save-target'
import { useKeys } from '../../lib/key-context'
import {
  hasVersionConflict,
  insertBeforeExtension,
  resolveConflictAction,
  type ConflictAction,
} from '../../lib/editor-conflict'
import { CodeMirrorEditor, type CursorPosition } from './codemirror-editor'
import { ConflictDialog } from './conflict-dialog'
import { MarkdownSafeLink } from '../preview/markdown-safe-link'
import { formatClock } from '../../lib/dates'
import { Draft, readText, writeText, type TextForm } from './draft'

interface ConflictState {
  latestVersionNumber: number
  latestText: string | null
  /** The other version could not be opened here: there is nothing to wait for. */
  latestUnreadable?: boolean
}

interface FileEditorProps {
  file: DriveFile
  decryptedName: string
  initialText: string
  mimeType: string | null
  isMarkdown: boolean
  language: string | undefined
  openedVersionNumber: number | null
  /** How the file writes its lines and whether it starts with a byte order mark. */
  form: TextForm
  onDirtyChange: (dirty: boolean) => void
  /** Fires after ANY successful save that changed THIS file's own version
   *  history (not the Keep Both sibling-file case). */
  onSaved: (updatedFile: DriveFile, savedText: string) => void
  /** Fires after a Keep Both save created a sibling file, so the caller can
   *  refresh the listing — the current preview keeps showing the original. */
  onSiblingCreated: (newFile: DriveFile) => void
  /** DOM node (owned by PreviewChrome's merged top bar) to portal this
   *  component's Done / Split preview / Wrap / Save controls into. Null on
   *  the very first render before the ref callback fires — nothing renders
   *  there yet for that one frame. */
  toolbarSlotEl: HTMLDivElement | null
  /** Exits edit mode back to read mode (dirty-guarded by the caller) —
   *  distinct from PreviewChrome's own back button, which always closes the
   *  WHOLE preview. Only called once this component has confirmed there's
   *  nothing to lose. */
  onRequestExitEdit: () => void
}

export interface FileEditorHandle {
  /** Aborts whichever save/conflict-resolution upload is currently in
   *  flight, if any (no-op otherwise). Called by FilePreview right before
   *  it unmounts this component via "Discard changes" (PR #103 review
   *  thread). */
  abortSave: () => void
}

const LANGUAGE_LABEL: Record<string, string> = {
  markdown: 'Markdown',
  javascript: 'JavaScript',
  typescript: 'TypeScript',
  jsx: 'JSX',
  tsx: 'TSX',
  json: 'JSON',
  css: 'CSS',
  html: 'HTML',
  python: 'Python',
  rust: 'Rust',
  sql: 'SQL',
  yaml: 'YAML',
  xml: 'XML',
  cpp: 'C++',
  c: 'C',
}

function languageLabel(isMarkdown: boolean, language: string | undefined): string {
  if (isMarkdown) return 'Markdown'
  if (!language) return 'Plain Text'
  return LANGUAGE_LABEL[language] ?? language.charAt(0).toUpperCase() + language.slice(1)
}

/** True for the DOMException `encryptedUpload` throws when its AbortSignal
 *  fires mid-upload (PR #103 review thread). A deliberate cancel (the user
 *  chose "Discard changes" while a save was still in flight) is not a save
 *  FAILURE — surfacing it as one would flash a red error banner on a
 *  component that's unmounting anyway. */
function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError'
}

const SplitPreview = memo(function SplitPreview({ text }: { text: string }) {
  return (
    <div className="w-1/2 overflow-auto bg-paper p-5" data-testid="editor-split-preview">
      <div className="prose-editor max-w-none text-[13px] leading-[1.7] text-ink-2">
        <Markdown
          components={{
            // Split preview renders arbitrary file content — a same-tab
            // link click would navigate the page away and unmount this
            // editor with an unsaved draft still in memory, bypassing
            // the unsaved-changes guard entirely (the browser leaves
            // the page; no React unmount handler runs). Opening in a
            // new tab instead means the current tab, and the draft,
            // never move (PR #103 review thread).
            a: ({ href, children }) => (
              <MarkdownSafeLink href={href} className="text-amber-deep underline underline-offset-2">
                {children}
              </MarkdownSafeLink>
            ),
          }}
        >
          {text}
        </Markdown>
      </div>
    </div>
  )
})

export const FileEditor = forwardRef<FileEditorHandle, FileEditorProps>(function FileEditor({
  file,
  decryptedName,
  initialText,
  mimeType,
  isMarkdown,
  language,
  openedVersionNumber,
  form,
  onDirtyChange,
  onSaved,
  onSiblingCreated,
  toolbarSlotEl,
  onRequestExitEdit,
}, ref) {
  const { getFileKey, getFileKeyForFile, getMasterKey, getResidentUserId } = useKeys()
  // SF-0002: a file repaired from the iOS Files-app convention opens and
  // downloads, but every write would have to re-key an existing object.
  const ownerReadOnly = isOwnerRepairReadOnly(file.id)

  const [doc, setDoc] = useState(initialText)
  const draftRef = useRef(new Draft(initialText))
  const [dirty, setDirty] = useState(false)
  const [wrap, setWrap] = useState(true)
  const [splitView, setSplitView] = useState(false)
  const [splitText, setSplitText] = useState(initialText)
  const [cursor, setCursor] = useState<CursorPosition>({ line: 1, col: 1 })
  const [versionNumber, setVersionNumber] = useState<number | null>(openedVersionNumber)
  const versionRef = useRef<number | null>(openedVersionNumber)
  function setVersion(n: number) {
    versionRef.current = n
    setVersionNumber(n)
  }
  // A save that is running when another save is asked for: the newer text is saved right after it.
  const saveAgainRef = useRef(false)
  const [lastSavedAt, setLastSavedAt] = useState<Date | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [conflict, setConflict] = useState<ConflictState | null>(null)
  // The AbortController for whichever save/conflict-resolution upload is
  // CURRENTLY in flight, if any. Exposed via `abortInFlightSave` (below) so
  // FilePreview can cancel it BEFORE unmounting this component on "Discard
  // changes" — otherwise an upload started before the user chose to discard
  // keeps running in the background and can still land as a new version
  // AFTER the dialog said the edit would be discarded (PR #103 review
  // thread).
  const inFlightUploadRef = useRef<AbortController | null>(null)
  // The server file_id that upload targets (task 1571) — `abort()` above
  // only cancels the client's OWN fetch; it does nothing about a v2
  // `initUpload` that already landed server-side and set
  // `files.is_uploading = TRUE` before the abort fired. Without this, that
  // file stays wedged and 409s every subsequent save (task 1563) until the
  // 7-day TTL sweep reaches it. Set together with `inFlightUploadRef`
  // (before the same first `await`), cleared together in the same
  // `finally` blocks.
  const inFlightFileIdRef = useRef<string | null>(null)
  // The session that save opened. The server's abandon covers the whole file, so a discard only
  // ends the upload while this session is the open one, never another device's.
  const inFlightSessionRef = useRef<Pick<SentUpload, 'sessionId' | 'versionId'>>({})
  const endInFlightUpload = useCallback(
    (fileId: string) => endSentUpload({ fileId, isNew: false, ...inFlightSessionRef.current }),
    [],
  )
  // The Promise for whichever save (handleSave's write-ahead check +
  // performUpload, or handleConflictAction's performUpload) is CURRENTLY
  // running, set together with the two refs above before that async work's
  // first `await`. `abortInFlightSave` awaits this before calling
  // `abandonUpload` — see `discardInFlightUpload`'s doc comment (task 1571
  // web PR #106, Codex P1) for the race this closes: calling abandon
  // WHILE `initUpload` might still be in flight can see `is_uploading =
  // false`, no-op, and then have the late init response wedge the file
  // right after.
  const inFlightUploadPromiseRef = useRef<Promise<unknown> | null>(null)

  const abortInFlightSave = useCallback(() => {
    // Fire-and-forget from the caller's side (the discard dialog doesn't
    // wait on this) — but internally this now waits for the in-flight save
    // to fully settle before telling the server to abandon it.
    void discardInFlightUpload(
      inFlightUploadRef.current,
      inFlightFileIdRef.current,
      inFlightUploadPromiseRef.current,
      endInFlightUpload,
    )
  }, [endInFlightUpload])

  useImperativeHandle(ref, () => ({ abortSave: abortInFlightSave }), [abortInFlightSave])

  // A number that is known never changes by a new prop; a newer version from somebody else stays a conflict.
  useEffect(() => {
    if (versionRef.current === null && openedVersionNumber !== null) setVersion(openedVersionNumber)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openedVersionNumber])

  const handleChange = useCallback(
    (next: string) => {
      draftRef.current.text = next
      setDoc(next)
      const nowDirty = draftRef.current.dirty
      setDirty(nowDirty)
      onDirtyChange(nowDirty)
    },
    [onDirtyChange],
  )

  const savedUpTo = useCallback(
    (sent: string) => {
      draftRef.current.saved = sent
      const still = draftRef.current.dirty
      setDirty(still)
      onDirtyChange(still)
    },
    [onDirtyChange],
  )

  // The split preview is worked out when the typing stops, not at every key.
  useEffect(() => {
    if (!splitView) return
    const timer = setTimeout(() => setSplitText(doc), 250)
    return () => clearTimeout(timer)
  }, [doc, splitView])
  function toggleSplitView() {
    setSplitView((v) => {
      const next = !v
      if (next) setSplitText(doc)
      return next
    })
  }

  // Takes the caller's OWN AbortSignal rather than creating one internally —
  // the caller (handleSave / handleConflictAction) must register its
  // controller in `inFlightUploadRef` BEFORE its first `await` (including
  // any pre-upload network call, e.g. handleSave's write-ahead
  // `listVersions()`), or a "Discard changes" landing during that earlier
  // window would call `abortInFlightSave()` while the ref is still null —
  // a no-op — and the upload would go on to actually start moments later
  // with a signal nobody ever aborts (reproduced live: the discard dialog
  // closed immediately, but the backgrounded save still completed several
  // seconds later and landed as a new version).
  async function performUpload(
    targetFileId: string | undefined,
    conflictCreated: boolean,
    signal: AbortSignal,
    /** The version this save goes on top of; the server refuses it on any other. */
    baseVersionNumber: number | undefined,
    written: string,
    nameOverride?: string,
  ): Promise<DriveFile> {
    // A9b: a save that targets a REQUEST row's own id mints a fresh owner item
    // and lands there — never as a version under the request row's id and never
    // under its content key C. Every other save keeps its id and replaces the
    // row's current version.
    const { target, current } = await freshSaveTargetFor({ file, targetFileId, masterKey: getMasterKey(), fetchFile: getFile })
    const uploadFileId = target.uploadFileId
    // SF-0002 review: a new version under this id needs the CURRENT version's
    // content writable, not only a mark set when the file was opened. A request
    // row is never versioned here (it saves as a new owner item), so it skips
    // the check with its content key untouched.
    if (target.replaceOf) {
      await assertCurrentVersionWritable(current, getMasterKey(), { viewerId: getResidentUserId() })
    }
    // A same-row save goes through the RESOLVED key (SF-0002: a binary-convention
    // or repair row opens under its own key, not the plain derivation). A new
    // item's key is the plain derivation of its freshly minted id.
    const fileKey = target.replaceOf ? contentKeyBytes(await getFileKeyForFile(current)) : await getFileKey(uploadFileId)
    // A new version keeps the name the file has now, also when it was renamed since it was opened.
    const name = nameOverride ?? (target.replaceOf
      ? await readFileMetadata(fileKey, current.name_encrypted).then((m) => m.name, () => decryptedName)
      : decryptedName)
    const effectiveType = mimeType ?? (isMarkdown ? 'text/markdown' : 'text/plain')
    const uploadFile = new File([written], name, { type: effectiveType })
    const masterKey = getMasterKey()
    inFlightSessionRef.current = {}
    return encryptedUpload(
      uploadFile,
      uploadFileId,
      fileKey,
      masterKey,
      file.parent_id ?? undefined,
      undefined,
      undefined,
      undefined,
      signal,
      {
        conflictCreated,
        // Same file id = a new version of THIS file: its recorded pin decides
        // the format (task 1943). Keep Both is a new file and has none. A
        // request row's edit is a new owner item and has none either.
        replaceOf: target.replaceOf,
        baseVersionNumber,
        newItemId: target.newItemId,
        onSession: (session) => { inFlightSessionRef.current = session },
      },
    )
  }

  const saveDoc = useCallback(async function save(checkedAgain: boolean): Promise<void> {
    if (isOwnerRepairReadOnly(file.id)) {
      setSaveError(OWNER_REPAIR_READ_ONLY)
      return
    }
    // Both the toolbar Save button (disabled via `saving || !dirty`) AND the
    // keyboard paths (CodeMirror's own Mod-s keymap, plus the document-level
    // fallback listener below) call this same handler — the button's
    // disabled state alone doesn't stop ⌘S from firing with editor focus.
    // Without this check, pressing ⌘S right after opening a file (or again
    // right after a successful save) uploaded the UNCHANGED content as a
    // redundant new version (PR #103 review thread).
    if (inFlightUploadRef.current !== null) {
      saveAgainRef.current = true
      return
    }
    if (!draftRef.current.dirty) return
    setSaving(true)
    setSaveError(null)
    // Registered BEFORE the very first await below (the write-ahead
    // `listVersions()` call) — not just before the actual upload — so a
    // "Discard changes" landing at ANY point during this save (including
    // while that pre-check is still in flight) has a real controller to
    // abort. See performUpload's comment for the failure this closed.
    const controller = new AbortController()
    inFlightUploadRef.current = controller
    // A9b: a request row's edit lands as a NEW owner item whose id is minted
    // inside performUpload, so this caller never knows the upload id to
    // abandon — same gap as "Keep Both". Abandoning the REQUEST row's id would
    // target the wrong row, so leave it null.
    const requestSave = isRequestUpload(file)
    inFlightFileIdRef.current = requestSave ? null : file.id
    // The whole operation below, captured as ITS OWN promise before the
    // first await, so `abortInFlightSave` can wait for it to fully settle
    // before calling `abandonUpload` (task 1571 web PR #106, Codex P1) —
    // see `inFlightUploadPromiseRef`'s doc comment.
    let checkAgain = false
    let done = false
    const runSave = (async () => {
      let baseVersionNumber: number | undefined
      try {
        // A request row is never versioned by the owner's editor (A9b: the edit
        // becomes a new owner item), so its request-side version history is not
        // this save's baseline and must not raise a conflict dialog.
        if (!requestSave) {
          // Write-ahead conflict check (design: "checks the latest version
          // before it saves") — never upload blind.
          //
          // Uses listVersions(), NOT getFile(): GET /api/v1/files/:id (server
          // beebeeb-api/src/routes/files.rs get_file()) never selects/returns
          // version_number at all, so `getFile(id).version_number` is always
          // undefined and every conflict check silently no-ops (reproduced live
          // via the task-1563 concurrent-edit e2e test — a second save landed
          // as a plain new version, no dialog). GET .../versions
          // (beebeeb-api/src/routes/versions.rs:114) reads `files.version_number`
          // directly and is what the rest of this file already uses for the
          // version scrubber, so this fix adds no new server surface.
          const { current_version: serverVersion } = await listVersions(file.id)
          baseVersionNumber = serverVersion
          if (controller.signal.aborted) return // discarded while the pre-check was in flight
          if (hasVersionConflict({ openedVersion: versionRef.current ?? serverVersion, serverVersion })) {
            setConflict({ latestVersionNumber: serverVersion, latestText: null })
            // Decrypt the racing (current LIVE) content for the diff view. This
            // is NOT a historical version lookup — serverVersion IS the file's
            // current version by definition here, so its bytes come from the
            // normal download path (decryptToBlob), using getFile() ONLY for
            // its accurate chunk_count/size_bytes (the version_number field is
            // the one that's missing from that response — see the comment
            // above; size_bytes/chunk_count are both present and correct).
            try {
              const latest = await getFile(file.id)
              const fileKey = await getFileKeyForFile(latest)
              const { plaintext } = await decryptToBlob(
                file.id,
                fileKey,
                latest.name_encrypted,
                mimeType ?? undefined,
                latest.chunk_count,
                latest.size_bytes,
                { masterKey: getMasterKey() },
              )
              const { text } = readText(new Uint8Array(await plaintext.arrayBuffer()))
              // Not when the dialog was closed in the meantime.
              setConflict((open) => open && { ...open, latestText: text })
            } catch {
              // The dialog still offers all three actions, and says that the
              // other side can't be shown.
              setConflict((open) => open && { ...open, latestUnreadable: true })
            }
            return
          }
        }

        const sent = draftRef.current.text
        const written = writeText(sent, form)
        const updated = await performUpload(file.id, false, controller.signal, baseVersionNumber, written)
        savedUpTo(sent)
        setLastSavedAt(new Date())
        if (updated.id === file.id) {
          done = true
          setVersion(updated.version_number ?? (baseVersionNumber ?? 0) + 1)
          onSaved(updated, written)
        } else {
          // A9b: the request row's edit is now a separate owner item. This
          // session belongs to it, so the conflict baseline must move with it
          // (same rule as Keep Both in handleConflictAction): leaving the
          // original's opened version behind would disable the write-ahead
          // check on the new item until its own version climbed past it.
          setVersion(updated.version_number ?? 1)
          onSiblingCreated(updated)
        }
      } catch (err) {
        if (fileChangedSince(err) && !checkedAgain && !controller.signal.aborted) {
          checkAgain = true
        } else if (!isAbortError(err)) {
          setSaveError(editorSaveFailure(err).message)
        }
      } finally {
        setSaving(false)
        if (inFlightUploadRef.current === controller) {
          inFlightUploadRef.current = null
          inFlightFileIdRef.current = null
        }
      }
    })()
    inFlightUploadPromiseRef.current = runSave
    await runSave
    // Somebody saved between the check and the upload: check again, which asks what to do.
    if (checkAgain) return save(true)
    // Save pressed while this one was on its way: save the newer text right after it.
    if (saveAgainRef.current) {
      saveAgainRef.current = false
      if (done && draftRef.current.dirty) return save(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file, mimeType, onDirtyChange, onSaved, onSiblingCreated, form, decryptedName, getFileKey, getFileKeyForFile, getMasterKey, getResidentUserId, isMarkdown, savedUpTo])

  const handleSave = useCallback(() => saveDoc(false), [saveDoc])

  const handleConflictAction = useCallback(
    async (action: ConflictAction) => {
      if (!conflict) return
      const resolution = resolveConflictAction(action, file.id)
      if (resolution === null) return // 'show-differences' — the dialog reveals its own diff, nothing to upload
      // Guard against a double-click (or a repeated click while a slow
      // upload is still in flight) launching a SECOND resolution upload —
      // "Keep both" clicked twice creates two sibling files, "Save as
      // version" clicked twice races two uploads against the same file id
      // (PR #103 review thread). ConflictDialog also disables its own
      // buttons while `saving`, but this guard is the actual source of
      // truth — a synthetic/fast double-click can still land before React
      // re-renders the disabled attribute.
      if (saving) return

      setSaving(true)
      setSaveError(null)
      // Registered before the upload starts (this path has no earlier await
      // to race, unlike handleSave's pre-check) — see performUpload's
      // comment.
      const controller = new AbortController()
      inFlightUploadRef.current = controller
      // "Keep both" (resolution.fileId undefined) mints a brand-new random
      // id INSIDE performUpload, which this caller never sees — a discard
      // during THAT specific upload can't be abandoned by id here. It's not
      // a correctness gap: a discarded "Keep both" upload has no previous
      // version to protect (this module's whole reason to exist), so it
      // still resolves exactly like an ordinary abandoned first-ever upload
      // once the server's 7-day TTL sweep (task 1571) reaches it — just not
      // as immediately as the reused-file_id case below.
      //
      // A9b: a request row's "Save as version" names the request row's id but
      // saveTargetFor mints a fresh OWNER id inside performUpload — abandoning
      // the request row's id would target the wrong row, so leave it null
      // (same gap as "Keep both").
      inFlightFileIdRef.current = isRequestUpload(file) ? null : (resolution.fileId ?? null)
      // Captured as its own promise for the same reason as handleSave's
      // `runSave` — see `inFlightUploadPromiseRef`'s doc comment.
      let checkAgain = false
      const runResolution = (async () => {
        try {
          const nameOverride = resolution.nameSuffix
            ? insertBeforeExtension(decryptedName, resolution.nameSuffix)
            : undefined
          const sent = draftRef.current.text
          const written = writeText(sent, form)
          const updated = await performUpload(
            resolution.fileId,
            resolution.conflictCreated,
            controller.signal,
            conflict.latestVersionNumber,
            written,
            nameOverride,
          )
          savedUpTo(sent)
          setConflict(null)

          if (updated.id === file.id) {
            setVersion(updated.version_number ?? conflict.latestVersionNumber + 1)
            setLastSavedAt(new Date())
            onSaved(updated, written)
          } else {
            // Keep Both created a sibling file. This session's original file
            // is untouched — hand the new file to the caller, which forces
            // the exit back to read mode itself directly (dirty was just
            // cleared above in this same batch, so a PARENT guard callback
            // closed over the pre-update `dirty` from its last render would
            // still see the stale `true` and wrongly pop the discard-changes
            // dialog on a save that already succeeded).
            onSiblingCreated(updated)
          }
        } catch (err) {
          if (fileChangedSince(err) && !controller.signal.aborted) {
            checkAgain = true
          } else if (!isAbortError(err)) {
            setSaveError(editorSaveFailure(err).message)
          }
        } finally {
          setSaving(false)
          if (inFlightUploadRef.current === controller) {
            inFlightUploadRef.current = null
            inFlightFileIdRef.current = null
          }
        }
      })()
      inFlightUploadPromiseRef.current = runResolution
      await runResolution
      if (checkAgain) {
        // Yet another version since the question: ask again about that one.
        setConflict(null)
        await saveDoc(true)
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [conflict, saving, file, decryptedName, onDirtyChange, onSaved, onSiblingCreated, saveDoc, form, savedUpTo],
  )

  // ⌘S is bound inside CodeMirrorEditor itself (so it works with editor
  // focus); this top-level listener is a FALLBACK for when focus is on a
  // toolbar button instead of the editor content. Guarded on
  // `e.defaultPrevented`: CodeMirror's own Mod-s keymap binding runs first
  // (bubble phase, innermost element first) and calls preventDefault() —
  // without this guard, a ⌘S pressed with editor focus fired handleSave()
  // TWICE (once from each listener), racing two concurrent saves.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.defaultPrevented) return
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault()
        handleSave()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [handleSave])

  const langLabel = languageLabel(isMarkdown, language)
  const statusRight = conflict
    ? 'not saved · conflict'
    : dirty
      ? 'unsaved changes'
      : lastSavedAt
        ? `saved as version ${versionNumber} · ${formatClock(lastSavedAt)}`
        : versionNumber === null
          ? ''
          : `version ${versionNumber}`

  // Done / Split preview / Wrap / Save — portaled into the DOM node
  // PreviewChrome's merged top bar renders (`toolbarSlotEl`) instead of a
  // second header row here, so the filename/back control and these controls
  // share ONE header row (PR #103 review: "double header" — the filename
  // used to appear in both rows; it now lives ONLY in PreviewChrome's own
  // filename block, which also grew the unsaved dot for edit mode — see
  // preview-chrome.tsx's `editing`/`dirty` props). "Done" exits edit mode
  // back to read mode within the SAME open preview — distinct from
  // PreviewChrome's own back button, which always closes the whole preview.
  const toolbar = (
    <>
      <button
        type="button"
        onClick={onRequestExitEdit}
        className="flex items-center gap-1 rounded-md px-2 py-1 text-[11.5px] text-ink-2 hover:bg-paper-3 hover:text-ink"
        aria-label="Done editing"
        data-testid="editor-done"
      >
        <Icon name="chevron-right" size={12} className="rotate-180" />
        Done
      </button>
      {isMarkdown && (
        <button
          type="button"
          onClick={toggleSplitView}
          aria-pressed={splitView}
          data-testid="editor-split-toggle"
          className={`flex items-center gap-1 rounded-md px-2 py-1 text-[11.5px] transition-colors ${
            splitView ? 'bg-paper-3 text-ink' : 'text-ink-2 hover:bg-paper-3 hover:text-ink'
          }`}
        >
          <Icon name="columns" size={12} />
          Split preview
        </button>
      )}
      <button
        type="button"
        onClick={() => setWrap((v) => !v)}
        aria-pressed={wrap}
        data-testid="editor-wrap-toggle"
        className={`flex items-center gap-1 rounded-md px-2 py-1 text-[11.5px] transition-colors ${
          wrap ? 'bg-paper-3 text-ink' : 'text-ink-2 hover:bg-paper-3 hover:text-ink'
        }`}
      >
        Wrap
      </button>
      <BBButton
        size="sm"
        variant="amber"
        onClick={handleSave}
        disabled={saving || !dirty || ownerReadOnly}
        data-testid="editor-save"
      >
        <Icon name="lock" size={12} className="mr-1" />
        {saving ? 'Saving…' : 'Save'}
        <span className="ml-1.5 font-mono text-[10px] opacity-70">⌘S</span>
      </BBButton>
    </>
  )

  return (
    <div className="relative flex h-full w-full flex-col overflow-hidden rounded-md border border-line bg-paper" data-testid="file-editor">
      {toolbarSlotEl && createPortal(toolbar, toolbarSlotEl)}

      {saveError && (
        <div className="shrink-0 border-b border-red-border bg-red-bg px-3 py-1.5 text-[11.5px] text-red-text" data-testid="editor-save-error">
          {saveError}
        </div>
      )}

      {/* Body */}
      <div className="flex min-h-0 flex-1">
        <div className={splitView ? 'w-1/2 border-r border-line' : 'w-full'}>
          <CodeMirrorEditor
            initialDoc={initialText}
            language={language}
            wrap={wrap}
            readOnly={conflict !== null || (saving && isRequestUpload(file))}
            onChange={handleChange}
            onCursorChange={setCursor}
            onSave={handleSave}
            ariaLabel={`Editing ${decryptedName}`}
          />
        </div>
        {splitView && <SplitPreview text={splitText} />}
      </div>

      {/* Status bar */}
      <div className="flex shrink-0 items-center gap-2.5 border-t border-line bg-paper-2 px-3 py-1.5 font-mono text-[10.5px] text-ink-3" data-testid="editor-status-bar">
        <span>{langLabel}</span>
        <span>UTF-8</span>
        <span>
          Ln {cursor.line}, Col {cursor.col}
        </span>
        <span className="ml-auto flex items-center gap-1.5 text-amber-deep">
          <Icon name="lock" size={11} />
          Encrypted
        </span>
        <span data-testid="editor-status-saved">{statusRight}</span>
      </div>

      {conflict && (
        <ConflictDialog
          latestVersionNumber={conflict.latestVersionNumber}
          openedVersionNumber={versionNumber ?? conflict.latestVersionNumber}
          latestText={conflict.latestText}
          latestUnreadable={conflict.latestUnreadable}
          localText={doc}
          saving={saving}
          onAction={handleConflictAction}
          onCancel={() => setConflict(null)}
        />
      )}
    </div>
  )
})
