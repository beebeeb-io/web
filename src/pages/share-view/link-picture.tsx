// The picture of what a share link holds, standing above the file's name: a
// photo, a PDF's first page, a film with a play button, or the sign of today.
// It opens the file the same way Download does; both share one open.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { BBButton, Icon } from '@beebeeb/shared'
import { PdfPreview } from '../../components/preview/pdf-preview'
import { VideoPreview } from '../../components/preview/video-preview'
import { heicToJpeg } from '../../lib/heic-decode-worker-client'
import { extractRawPreview } from '../../lib/raw-preview-worker-client'
import { streamTypeOf } from '../../lib/media-stream/path'
import { getExtension } from '../../lib/preview-load-policy'
import { linkMediaKind, linkPreviewRule } from '../../lib/link-preview-rule'

/** What the open with Download gives back: the decrypted file and its name. */
export interface OpenedShareFile {
  blob: Blob
  name: string
}

export interface LinkPictureProps {
  /** The decrypted file name; the picture starts once it is here. */
  name: string | null
  mime?: string | null
  sizeBytes?: number | null
  /** Opens left on a limited link, null when it is not limited, undefined when the server did not say. */
  opensLeft?: number | null
  /** True on a line that is counted (Save-Data). */
  saveData?: boolean
  /** Opens the file the way Download does. One open per link, kept for Download. */
  load: (report?: boolean) => Promise<OpenedShareFile | null>
  /** The file is here already: showing it is no new open. */
  opened?: boolean
}

const SIGN = 'border-b border-line bg-paper-2 px-6 py-[30px] flex flex-col items-center justify-center overflow-hidden'
const SIGN_TILE = 'w-11 h-[52px] border border-line rounded-md flex items-center justify-center shrink-0 bg-paper text-ink-3'

export function LinkPicture({ name, mime, sizeBytes, opensLeft, saveData, load, opened = false }: LinkPictureProps) {
  const rule = useMemo(
    () => linkPreviewRule({ name, mime, sizeBytes, opensLeft, saveData }),
    [name, mime, sizeBytes, opensLeft, saveData],
  )
  const kind = useMemo(() => linkMediaKind(name, mime), [name, mime])
  const countsAsOpen = typeof opensLeft === 'number' && !opened
  const [status, setStatus] = useState<'idle' | 'loading' | 'ready' | 'failed'>('idle')
  const [blob, setBlob] = useState<Blob | null>(null)
  const [decoded, setDecoded] = useState<Blob | null>(null)
  const [decodeFailed, setDecodeFailed] = useState(false)
  const aliveRef = useRef(true)

  useEffect(() => {
    // Set here too: in development React runs this clean-up once right after the first mount.
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      setBlob(null)
      setDecoded(null)
    }
  }, [])

  const begin = useCallback(() => {
    setStatus('loading')
    setDecoded(null)
    setDecodeFailed(false)
    // Started by itself: silent. A press is told why it failed.
    void load(rule === 'ask').then(
      (file) => {
        if (!aliveRef.current) return
        if (file) {
          setBlob(file.blob)
          setStatus('ready')
        } else {
          setStatus('failed')
        }
      },
      () => {
        if (aliveRef.current) setStatus('failed')
      },
    )
  }, [load, rule])

  // `show` starts on its own once the file's name is there; `ask` waits for the person.
  useEffect(() => {
    if (rule !== 'show' || !name || status !== 'idle') return
    begin()
  }, [rule, name, status, begin])

  // HEIC and RAW go the way the preview has for them; a failed decode leaves the sign of today.
  useEffect(() => {
    if (!blob || (kind !== 'heic' && kind !== 'raw')) return
    let live = true
    setDecoded(null)
    setDecodeFailed(false)
    const work = kind === 'heic'
      ? heicToJpeg(blob)
      : extractRawPreview(blob).then((r) => r.previewBlob)
    void work.then(
      (out) => {
        if (!live) return
        if (out) setDecoded(out)
        else setDecodeFailed(true)
      },
      () => {
        if (live) setDecodeFailed(true)
      },
    )
    return () => { live = false }
  }, [blob, kind])

  // Safari plays a film only when the blob says it is one. Download keeps the plain blob, without a type the sender chose.
  const film = useMemo(
    () =>
      blob && kind === 'film'
        ? blob.slice(0, blob.size, streamTypeOf([], getExtension(name ?? '')) || 'video/mp4')
        : null,
    [blob, kind, name],
  )

  if (!name) return null
  const failed = status === 'failed' || decodeFailed
  const sign = (busy = false) => (
    <div className={SIGN} aria-busy={busy || undefined}>
      <span className={SIGN_TILE}>
        <Icon name="file" size={18} />
      </span>
      {busy && <div className="mt-3"><Busy /></div>}
    </div>
  )

  if (rule === 'none') return sign()

  if (blob && !failed) {
    if (kind === 'pdf') {
      return (
        <div className="border-b border-line bg-paper-2 pt-[22px] flex justify-center overflow-hidden">
          <div className="w-[232px] max-w-full h-[262px] rounded-t-[3px] bg-white shadow-[0_4px_18px_rgb(0_0_0/0.18)] overflow-hidden [&_iframe]:pointer-events-none [&_iframe]:min-h-0 [&_iframe]:h-full [&_iframe]:rounded-none">
            <PdfPreview blob={blob} still />
          </div>
        </div>
      )
    }
    if (kind === 'film') {
      return (
        <div className="relative aspect-video w-full bg-black overflow-hidden [&>div]:h-full [&>div]:w-full [&>div>div]:rounded-none! [&>div>div]:shadow-none!">
          <VideoPreview blob={film ?? blob} autoPlay onUnplayable={() => setDecodeFailed(true)} />
        </div>
      )
    }
    const picture = kind === 'photo' ? blob : decoded
    if (!picture) {
      return (
        <div className="border-b border-line bg-paper-2 aspect-[448/300] w-full flex items-center justify-center overflow-hidden" aria-busy="true">
          <Busy />
        </div>
      )
    }
    return (
      <div className="w-full overflow-hidden border-b border-line bg-paper-2">
        <Photo blob={picture} onUndecodable={() => setDecodeFailed(true)} />
      </div>
    )
  }

  // What was fetched cannot be drawn here: asking again would not help. The sign of today stays, Download works on.
  if (decodeFailed) return sign()

  // A film: the play button stands where the others have "Show it here". Nothing is fetched before the press.
  if (kind === 'film') {
    const busy = status === 'loading'
    return (
      <div
        className="flex aspect-video w-full flex-col items-center justify-center overflow-hidden bg-black"
        aria-busy={busy || undefined}
      >
        {busy ? <Busy /> : (
          <button
            type="button"
            aria-label="Play"
            onClick={begin}
            className="grid h-16 w-16 place-items-center rounded-full border-[1.5px] border-white/80 bg-black/50 text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber"
          >
            <Icon name="play" size={24} className="fill-current" />
          </button>
        )}
        {!busy && countsAsOpen && <small className="mt-2 text-xs leading-4 text-white/75">This counts as one open.</small>}
      </div>
    )
  }

  if (status === 'loading') return sign(true)

  if (rule === 'ask') {
    return (
      <div className={SIGN}>
        <span className={SIGN_TILE}>
          <Icon name="file" size={18} />
        </span>
        <BBButton variant="default" size="md" className="mt-4 justify-center" onClick={begin}>
          Show it here
        </BBButton>
        {countsAsOpen && <small className="mt-2 text-xs leading-4 text-ink-3">This counts as one open.</small>}
      </div>
    )
  }

  return sign()
}

/** The photo whole, as wide as the card: no zoom and no wheel, so the page scrolls on over it. */
function Photo({ blob, onUndecodable }: { blob: Blob; onUndecodable: () => void }) {
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    const next = URL.createObjectURL(blob)
    setUrl(next)
    return () => URL.revokeObjectURL(next)
  }, [blob])
  if (!url) return null
  return (
    <img
      src={url}
      alt=""
      draggable={false}
      onError={onUndecodable}
      className="block h-auto max-h-[70vh] w-full select-none object-contain"
    />
  )
}

function Busy() {
  return (
    <svg className="animate-spin h-6 w-6 text-amber" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3" />
      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
    </svg>
  )
}
