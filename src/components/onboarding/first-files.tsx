// Sign-up step 4: the first-files card on a new account's first drive load.
import { useCallback, useEffect, useRef, useState, type DragEvent } from 'react'
import { BBButton, Icon } from '@beebeeb/shared'
import { AuthShellFrame } from '../auth-shell-frame'
import { useAuth } from '../../lib/auth-context'
import { readReturn } from '../../account/return'
import { extractDroppedItems, useBrowseFolders, type FolderFile } from '../upload-zone'
import { SIGNUP_STEP_LABELS } from './passkey-offer'
import { signupStep } from '../../lib/onboarding/step-count'

// One flag per account in this browser: set when the account is made, cleared when the card is
// dismissed or after the first upload, so it never comes back.
const key = (userId: string) => `bb_first_files:${userId}`

export function markFirstFilesPending(userId: string): void {
  try {
    localStorage.setItem(key(userId), 'pending')
  } catch {
    /* storage blocked: the card is simply not shown */
  }
}

export function firstFilesPending(userId: string | undefined): boolean {
  if (!userId) return false
  try {
    return localStorage.getItem(key(userId)) === 'pending'
  } catch {
    return false
  }
}

function clearFirstFiles(userId: string): void {
  try {
    localStorage.removeItem(key(userId))
  } catch {
    /* ignore */
  }
}

/** A phone is a coarse pointer below 768 px (frames F3). */
const PHONE_QUERY = '(pointer: coarse) and (max-width: 767px)'

function useIsPhone(): boolean {
  const read = () =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(PHONE_QUERY).matches
      : false
  const [phone, setPhone] = useState(read)
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mq = window.matchMedia(PHONE_QUERY)
    const onChange = () => setPhone(mq.matches)
    setPhone(mq.matches)
    if (typeof mq.addEventListener === 'function') mq.addEventListener('change', onChange)
    else mq.addListener?.(onChange)
    return () => {
      if (typeof mq.removeEventListener === 'function') mq.removeEventListener('change', onChange)
      else mq.removeListener?.(onChange)
    }
  }, [])
  return phone
}

interface FirstFilesProps {
  onFiles: (files: File[]) => void
  onFolderFiles: (folderFiles: FolderFile[], unreadable: string[], emptyFolders: string[]) => void
  onShown: (shown: boolean) => void
}

/** Drop or pick files or a folder (the drive's own upload path), or go on to Pass. Renders nothing once done. */
export function FirstFiles({ onFiles, onFolderFiles, onShown }: FirstFilesProps) {
  const { user } = useAuth()
  const userId = user?.user_id
  const [closed, setClosed] = useState(false)
  const [over, setOver] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const photos = useRef<HTMLInputElement>(null)
  const phone = useIsPhone()

  const shown = !closed && firstFilesPending(userId)

  const close = useCallback(() => {
    if (userId) clearFirstFiles(userId)
    setClosed(true)
  }, [userId])

  const take = useCallback(
    (list: FileList | File[] | null) => {
      const files = list ? Array.from(list) : []
      if (files.length === 0) return
      onFiles(files)
      close()
    },
    [onFiles, close],
  )

  const { browseFolder, HiddenFolderInput } = useBrowseFolders(
    useCallback(
      (folderFiles: FolderFile[]) => {
        onFolderFiles(folderFiles, [], [])
        close()
      },
      [onFolderFiles, close],
    ),
  )

  const shownRef = useRef<boolean | null>(null)
  useEffect(() => {
    if (shownRef.current === shown) return
    shownRef.current = shown
    onShown(shown)
  }, [shown, onShown])

  if (!shown) return null

  const bar = signupStep('first_files')
  const stepBar = bar ? { position: bar.position, total: bar.total, stepLabels: SIGNUP_STEP_LABELS } : {}

  return (
    <div className="fixed inset-0 z-[70] overflow-y-auto" data-testid="first-files" role="dialog" aria-label="Add your first files">
      <AuthShellFrame
        title="Add your first files"
        subtitle={phone ? undefined : 'They are encrypted in this browser before they upload.'}
        step={stepBar.position}
        totalSteps={stepBar.total}
        stepLabels={stepBar.stepLabels}
        hideTrust
      >
        <input
          ref={input}
          type="file"
          multiple
          hidden
          data-testid="first-files-input"
          onChange={(e) => {
            take(e.target.files)
            e.target.value = ''
          }}
        />
        {phone ? (
          <>
            <input
              ref={photos}
              type="file"
              accept="image/*,video/*"
              multiple
              hidden
              data-testid="first-files-photo-input"
              onChange={(e) => {
                take(e.target.files)
                e.target.value = ''
              }}
            />
            <div className="flex flex-col gap-2.5 mt-3.5" data-testid="first-files-phone">
              <BBButton
                variant="default"
                size="lg"
                className="w-full gap-2"
                onClick={() => photos.current?.click()}
                data-testid="first-files-choose-photos"
              >
                <Icon name="image" size={16} />
                Choose photos
              </BBButton>
              <BBButton
                variant="default"
                size="lg"
                className="w-full gap-2"
                onClick={() => input.current?.click()}
                data-testid="first-files-choose"
              >
                <Icon name="file" size={16} />
                Choose files
              </BBButton>
              <BBButton
                variant="amber"
                size="lg"
                className="w-full mt-2"
                onClick={close}
                data-testid="first-files-open-drive"
              >
                Open Drive
              </BBButton>
            </div>
            <div className="mt-3">
              <BBButton
                variant="ghost"
                className="gap-2 w-full justify-center"
                onClick={() => {
                  close()
                  window.location.href = readReturn('pass')?.url ?? 'https://pass.beebeeb.io/'
                }}
                data-testid="first-files-pass"
              >
                <Icon name="key" size={13} />
                Import passwords into Pass
              </BBButton>
            </div>
          </>
        ) : (
          <>
            <div
              onDragOver={(e: DragEvent) => {
                e.preventDefault()
                setOver(true)
              }}
              onDragLeave={() => setOver(false)}
              onDrop={(e: DragEvent) => {
                e.preventDefault()
                setOver(false)
                const files = Array.from(e.dataTransfer.files)
                // Read the items before the browser empties the drop after the first await.
                void extractDroppedItems(e.dataTransfer).then(
                  (dropped) => {
                    if (dropped) {
                      onFolderFiles(dropped.folderFiles, dropped.unreadable, dropped.emptyFolders)
                      close()
                    } else {
                      take(files)
                    }
                  },
                  () => take(files),
                )
              }}
              className={`flex flex-col items-center gap-1.5 rounded-lg border border-dashed px-4 py-8 text-center ${
                over ? 'border-amber bg-amber-bg' : 'border-line-2 bg-paper-2'
              }`}
              data-testid="first-files-drop"
            >
              <Icon name="upload" size={18} className="text-ink-2" />
              <div className="text-sm font-medium text-ink">Drop files or folders here</div>
              <div className="text-xs text-ink-3 mb-2">Any size.</div>
              <div className="flex gap-2">
                <BBButton variant="default" size="sm" onClick={() => input.current?.click()} data-testid="first-files-choose">
                  Choose files
                </BBButton>
                <BBButton variant="default" size="sm" onClick={browseFolder} data-testid="first-files-choose-folder">
                  Choose a folder
                </BBButton>
              </div>
              <HiddenFolderInput />
            </div>
            <div className="mt-4">
              <BBButton
                variant="amber"
                size="md"
                className="w-full"
                onClick={close}
                data-testid="first-files-open-drive"
              >
                Open Drive
              </BBButton>
            </div>
            <div className="mt-3">
              <BBButton
                variant="ghost"
                className="gap-2 w-full justify-center"
                onClick={() => {
                  close()
                  window.location.href = readReturn('pass')?.url ?? 'https://pass.beebeeb.io/'
                }}
                data-testid="first-files-pass"
              >
                <Icon name="key" size={13} />
                Import passwords into Pass
              </BBButton>
            </div>
          </>
        )}
      </AuthShellFrame>
    </div>
  )
}
