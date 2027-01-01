// The drive's upload cards and open questions. They live above the page, so opening another page loses neither.
import { createContext, useContext, useEffect, useRef, useState } from 'react'
import type { Dispatch, MutableRefObject, ReactNode, SetStateAction } from 'react'
import { useToast } from '../../components/toast'
import type { UploadItem } from '../../components/upload-progress'
import { useLeaveWarning } from '../../hooks/use-leave-warning'
import { sameAccount } from '../../lib/account-known'
import { getPreference, setPreference } from '../../lib/api'
import { useAuth } from '../../lib/auth-context'
import { releaseAllFailed, UPLOAD_FAILED_KEY } from '../../lib/running-uploads'
import { UploadQuotaLedger } from '../../lib/upload-quota'
import type { DedupWarning } from './drive-banners'
import type { PendingConflictUpload, PendingUpload } from './use-drive-uploads'

interface DriveUploadsState {
  uploads: UploadItem[]
  setUploads: Dispatch<SetStateAction<UploadItem[]>>
  uploadAbortRef: MutableRefObject<Map<string, AbortController>>
  /** What each upload card sends and where, so Retry on a failed item runs the same upload again. */
  uploadFilesRef: MutableRefObject<Map<string, PendingUpload>>
  /** Bytes reserved by uploads queued but not yet in the storage usage; see UploadQuotaLedger. */
  quotaLedgerRef: MutableRefObject<UploadQuotaLedger>
  /** The "already exists" question. */
  pendingConflict: PendingConflictUpload | null
  setPendingConflict: Dispatch<SetStateAction<PendingConflictUpload | null>>
  /** One question per selected file whose hash was already uploaded this session. */
  dedupWarnings: DedupWarning[]
  setDedupWarnings: Dispatch<SetStateAction<DedupWarning[]>>
  /** How many selected files are still being compared with what is there. */
  checking: number
  setChecking: Dispatch<SetStateAction<number>>
  /** Above 0 while Drive, where the questions are asked, is on screen. */
  onScreenRef: MutableRefObject<number>
}

const DriveUploadsContext = createContext<DriveUploadsState | null>(null)

export function useDriveUploadsState(): DriveUploadsState {
  const ctx = useContext(DriveUploadsContext)
  if (!ctx) throw new Error('useDriveUploadsState must be used inside DriveUploadsProvider')
  return ctx
}

export function DriveUploadsProvider({ children }: { children: ReactNode }) {
  const userId = useAuth().user?.user_id
  const { dismissToast, dismissNamed } = useToast()
  const [uploads, setUploads] = useState<UploadItem[]>([])
  const uploadAbortRef = useRef<Map<string, AbortController>>(new Map())
  const uploadFilesRef = useRef<Map<string, PendingUpload>>(new Map())
  const quotaLedgerRef = useRef(new UploadQuotaLedger())
  const [pendingConflict, setPendingConflict] = useState<PendingConflictUpload | null>(null)
  const [dedupWarnings, setDedupWarnings] = useState<DedupWarning[]>([])
  const [checking, setChecking] = useState(0)
  const onScreenRef = useRef(0)

  // Another account never sees the files of the one before it.
  useEffect(() => () => {
    setUploads([])
    setPendingConflict(null)
    setDedupWarnings([])
    uploadAbortRef.current = new Map()
    uploadFilesRef.current = new Map()
    quotaLedgerRef.current = new UploadQuotaLedger()
    releaseAllFailed()
    dismissToast(UPLOAD_FAILED_KEY)
    dismissNamed()
  }, [userId, dismissToast, dismissNamed])

  // A first upload that arrives while another page is open: Drive, which ticks the step itself, is not there.
  const tickedFor = useRef<string | null>(null)
  useEffect(() => {
    if (!userId) return
    const onArrived = () => {
      if (onScreenRef.current > 0 || tickedFor.current === userId) return
      tickedFor.current = userId
      const mine = sameAccount()
      void (async () => {
        const pref = await getPreference<{ seen?: boolean; completed?: string[] }>('welcome_tour')
        const completed = pref?.completed ?? []
        if (!mine() || completed.includes('upload')) return
        await setPreference('welcome_tour', { ...pref, completed: [...completed, 'upload'] })
      })().catch(() => { tickedFor.current = null })
    }
    window.addEventListener('beebeeb:file-uploaded', onArrived)
    return () => window.removeEventListener('beebeeb:file-uploaded', onArrived)
  }, [userId])

  useLeaveWarning(
    uploads.some((u) => u.stage !== 'Done' && u.stage !== 'Error')
      || pendingConflict !== null || dedupWarnings.length > 0 || checking > 0,
  )

  return (
    <DriveUploadsContext.Provider value={{
      uploads, setUploads, uploadAbortRef, uploadFilesRef, quotaLedgerRef,
      pendingConflict, setPendingConflict, dedupWarnings, setDedupWarnings, checking, setChecking, onScreenRef,
    }}>
      {children}
    </DriveUploadsContext.Provider>
  )
}
