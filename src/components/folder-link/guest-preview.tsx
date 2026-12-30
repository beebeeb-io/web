// The guest folder-link preview overlay for one file.
import { useEffect, useRef, useState } from 'react'
import { PreviewChrome } from '../preview/preview-chrome'
import { ImagePreview } from '../preview/image-preview'
import { VideoPreview } from '../preview/video-preview'
import { PdfPreview } from '../preview/pdf-preview'
import { TextPreview } from '../preview/text-preview'
import { getFileType } from '../file-icon'
import { VIDEO_EXTENSIONS_SET, getExtension } from '../../lib/preview-load-policy'
import { formatBytes } from '../../lib/format'
import {
  GUEST_PREVIEW_MAX_BYTES,
  GuestPreviewTooLargeError,
  fetchGuestDownloadBlob,
  fetchGuestPlaintextBlob,
} from '../../lib/guest-bytes'
import type { Proof } from '../../lib/folder-link-types'
import { saveBlob } from '../../lib/share-content'
import type { GuestNode } from './use-guest-listing'

/**
 * Task 2237b — guest preview.
 *
 * Same leaves as the Drive preview, fed from the public byte source. No share,
 * star or edit controls: a guest link owns nothing here.
 */
export function GuestPreview(props: {
  token: string
  node: GuestNode
  proof: Proof | null
  onClose: () => void
  onPrev?: () => void
  onNext?: () => void
  hasPrev?: boolean
  hasNext?: boolean
}) {
  const { node } = props
  const name = node.name ?? "can't read name"
  const kind = getFileType(name, false)
  // Only what the player takes; other video formats get the download notice.
  const shows = kind === 'video'
    ? VIDEO_EXTENSIONS_SET.has(getExtension(name))
    : kind === 'image' || kind === 'pdf' || isTextKind(kind, node.mimeType, name)
  /** What came of opening one version of one file; for any other file it does not count. */
  const file = `${node.item.id}/${node.item.version_number}`
  const [opened, setOpened] = useState<{ file: string; blob?: Blob; failed?: 'too_large' | 'broken' } | null>(null)
  const here = opened?.file === file ? opened : null
  const blob = here?.blob ?? null
  const failed = node.fileKey ? here?.failed ?? null : 'missing'
  const [zoom, setZoom] = useState(1)
  const rotation = 0
  /** The files being saved right now; the guest can have gone on to the next one. */
  const [saving, setSaving] = useState<ReadonlySet<string>>(new Set())
  const busy = saving.has(node.item.id)
  const onScreen = useRef(file)
  onScreen.current = file

  // A list that was read again does not open the same version again.
  useEffect(() => {
    setOpened(null)
    setZoom(1)
    // A kind that can't be shown here is not fetched to find that out.
    if (!node.fileKey || !shows) return
    let live = true
    const controller = new AbortController()
    void fetchGuestPlaintextBlob({
      token: props.token,
      item: node.item,
      fileKey: node.fileKey,
      proof: props.proof,
      signal: controller.signal,
    })
      .then((next) => {
        if (live) setOpened({ file, blob: next })
      })
      .catch((err) => {
        if (!live) return
        setOpened({ file, failed: err instanceof GuestPreviewTooLargeError ? 'too_large' : 'broken' })
      })
    return () => {
      live = false
      controller.abort()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file, shows, props.token, props.proof])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') props.onClose()
      else if (event.key === 'ArrowLeft' && props.hasPrev) props.onPrev?.()
      else if (event.key === 'ArrowRight' && props.hasNext) props.onNext?.()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [props])

  const download = async () => {
    if (!node.fileKey || busy) return
    const { id } = node.item
    setSaving((current) => new Set(current).add(id))
    try {
      saveBlob(blob ?? await fetchGuestDownloadBlob({
        token: props.token,
        item: node.item,
        fileKey: node.fileKey,
        proof: props.proof,
      }), name)
    } catch {
      if (onScreen.current === file) setOpened({ file, failed: 'broken' })
    } finally {
      setSaving((current) => new Set([...current].filter((other) => other !== id)))
    }
  }

  const leaves = () => {
    if (failed === 'missing') {
      return <Notice text="This file can't be opened here." />
    }
    if (!shows || failed === 'too_large' || failed === 'broken') {
      return (
        <Notice
          text="Download to open this file."
          action={
            <button
              type="button"
              onClick={download}
              disabled={busy}
              className="mt-3 rounded-lg bg-amber hover:brightness-95 active:brightness-90 px-3 py-1.5 text-sm font-semibold text-on-amber disabled:opacity-50"
            >
              Download
            </button>
          }
        />
      )
    }
    if (!blob) return <p className="text-sm text-ink-3">Opening file…</p>

    if (kind === 'image') {
      return (
        <ImagePreview
          blob={blob}
          filename={name}
          zoom={zoom}
          rotation={rotation}
          onZoomChange={setZoom}
          onClose={props.onClose}
          onPrev={props.onPrev}
          onNext={props.onNext}
          hasPrev={props.hasPrev}
          hasNext={props.hasNext}
        />
      )
    }
    if (kind === 'video') return <VideoPreview blob={blob} filename={name} />
    if (kind === 'pdf') return <PdfPreview blob={blob} />
    return <TextPreview blob={blob} filename={name} />
  }

  return (
    <PreviewChrome
      filename={name}
      kind={kind}
      size={formatBytes(node.item.size_bytes)}
      onClose={props.onClose}
      decrypted={blob !== null}
      onDownload={node.fileKey ? download : undefined}
      downloading={busy}
    >
      {leaves()}
    </PreviewChrome>
  )
}

export function isTextKind(kind: string, mimeType: string | null, name: string): boolean {
  if (mimeType?.startsWith('text/')) return true
  if (kind === 'word') {
    const lower = name.toLowerCase()
    return lower.endsWith('.txt') || lower.endsWith('.text')
  }
  return ['md', 'code', 'data'].includes(kind)
}

function Notice(props: { text: string; action?: React.ReactNode }) {
  return (
    <div className="flex h-full flex-col items-center justify-center p-8 text-center text-sm text-ink-3">
      <p>{props.text}</p>
      {props.action}
    </div>
  )
}

export { GUEST_PREVIEW_MAX_BYTES }
