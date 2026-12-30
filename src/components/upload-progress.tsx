// One upload as the cards show it.
export interface UploadItem {
  id: string
  name: string
  size: number
  progress: number
  stage: 'Queued' | 'Preparing' | 'Encrypting' | 'Uploading' | 'Done' | 'Error'
  /** Bytes uploaded so far — used for speed calculation */
  bytesUploaded?: number
  uploadedChunks?: number
  totalChunks?: number
  chunkSizeBytes?: number
  storageRegion?: string | null
  /** Timestamp when uploading stage started */
  startedAt?: number
  /** Whether this upload is paused */
  paused?: boolean
  /** Country where the ciphertext is stored (task 2050), when known — used in stage labels. Never a city. */
  storageCountry?: string
  /** Human-readable failure reason — surfaced when stage === 'Error' */
  errorMessage?: string
  /** Started on the Photos page, which shows only these cards. */
  fromPhotos?: true
  /** Chosen in one go with more than three files: one card for all of them. */
  group?: { id: string; files: number }
  /** The request is waiting until the connection comes back. */
  waiting?: boolean
}
