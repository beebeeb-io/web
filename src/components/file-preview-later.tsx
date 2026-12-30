// The preview's code comes after the first list: its frame shows the wait, then the preview itself.
import { useEffect, useState, type ComponentProps } from 'react'
import { BBButton, Icon } from '@beebeeb/shared'
import { LateSpinner } from './late-spinner'
import { reloadForCode } from '../lib/lazy-page'

type Preview = typeof import('./preview/file-preview')['FilePreview']

let loaded: Preview | null = null
let coming: Promise<Preview> | null = null

/** Fetches the preview's code once. A failure lets the next call ask again. */
export function fetchPreviewCode(): Promise<void> {
  if (loaded) return Promise.resolve()
  if (!coming) {
    coming = import('./preview/file-preview').then(
      (m) => {
        loaded = m.FilePreview
        coming = null
        return m.FilePreview
      },
      (error: unknown) => {
        coming = null
        throw error
      },
    )
  }
  return coming.then(() => undefined)
}

function waitOnline(): Promise<void> {
  if (navigator.onLine) return Promise.resolve()
  return new Promise((resolve) => window.addEventListener('online', () => resolve(), { once: true }))
}

/**
 * The preview, with the frame it draws while its code is still on its way. The code is asked once more
 * after the connection returns; when it stays away the tab loads itself again, or says so and offers a retry.
 */
export function FilePreviewLater(props: ComponentProps<Preview>) {
  // Chosen once for each mount, so that the preview is never swapped out halfway.
  const [Loaded, setLoaded] = useState<Preview | null>(() => loaded)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const { onClose, decryptedName } = props

  useEffect(() => {
    if (Loaded) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [Loaded, onClose])

  useEffect(() => {
    if (Loaded) return
    let here = true
    const ask = async () => {
      try {
        await fetchPreviewCode()
      } catch {
        await waitOnline()
        try {
          await fetchPreviewCode()
        } catch {
          if (reloadForCode()) return
          if (here) setFailed(true)
          return
        }
      }
      if (here && loaded) setLoaded(() => loaded)
    }
    void ask()
    return () => {
      here = false
    }
  }, [Loaded, attempt])

  if (Loaded) return <Loaded {...props} />

  return (
    <div
      className="absolute inset-0 z-30 flex flex-col bg-paper text-ink"
      role="dialog"
      aria-modal="true"
      aria-busy="true"
    >
      <div className="flex shrink-0 items-center gap-2.5 border-b border-line bg-paper px-3 py-2">
        <button
          type="button"
          onClick={onClose}
          aria-label="Close preview"
          data-testid="preview-close-button"
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-paper-2 text-ink transition-colors hover:bg-paper-3"
        >
          <Icon name="chevron-right" size={13} className="rotate-180" />
        </button>
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="inline-flex h-[20px] w-[20px] shrink-0 items-center justify-center rounded-[4px] bg-paper-2">
              <Icon name="file" size={11} />
            </span>
            <span className="min-w-0 truncate text-[13px] font-medium text-ink">
              {decryptedName ?? 'Encrypted file'}
            </span>
          </div>
        </div>
      </div>
      {failed ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
          <p className="text-[13px] text-ink-2">The preview could not be loaded.</p>
          <BBButton
            variant="default"
            size="md"
            onClick={() => {
              setFailed(false)
              setAttempt((n) => n + 1)
            }}
          >
            Try again
          </BBButton>
        </div>
      ) : (
        <div className="flex flex-1 items-center justify-center">
          <LateSpinner />
        </div>
      )}
    </div>
  )
}
