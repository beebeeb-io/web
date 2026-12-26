/**
 * What an upload card remembers of the attempt it made, so that a Retry never
 * sends a file that had arrived, never replaces a version the person did not
 * see, and a Cancel leaves nothing half-sent behind.
 */
import { abandonUpload, ApiError, getFile, listVersions, uploadSessionIsOpen, type DriveFile } from './api'
import { readFileMetadata } from './crypto'
import { removeUploadState } from './upload-resume'

/** One attempt that reached the server, or may have. */
export interface SentUpload {
  fileId: string
  /** The id was minted for this attempt, so no other upload can hold it. */
  isNew: boolean
  /** The session this attempt proposed, and then the one the server answered with. */
  sessionId?: string
  /** The object version this attempt writes. Known once the server answered. */
  versionId?: string
}

type ServerRow = DriveFile & { is_uploading?: boolean }

const hasStatus = (err: unknown, ...statuses: number[]) =>
  err instanceof ApiError && statuses.includes(err.status)

/**
 * Ends what is left of an attempt that has settled. The server's abandon is
 * file-wide: it is only sent while OUR session is the open one, so an upload
 * from another device or tab is never ended. A new file whose start got no
 * answer is ended by its id, which was minted for this attempt.
 */
export async function endSentUpload(sent: SentUpload): Promise<void> {
  const known = !!sent.sessionId && (!!sent.versionId || !sent.isNew)
  const open = known ? await uploadSessionIsOpen(sent.sessionId!) : sent.isNew
  try {
    if (open) await abandonUpload(sent.fileId)
  } catch (err) {
    // The server never opened it, or already removed it.
    if (!hasStatus(err, 404)) throw err
  } finally {
    // Never offered again as a paused upload.
    await removeUploadState(sent.fileId).catch(() => {})
  }
}

/**
 * The person cancelled the attempt or took its card away: it is not offered
 * again as a paused upload, also when the server can't be reached to end it.
 */
export async function forgetSentUpload(sent: SentUpload): Promise<void> {
  await removeUploadState(sent.fileId).catch(() => {})
  await endSentUpload(sent).catch(() => {})
}

/**
 * The file an earlier attempt created, when it did arrive and only the answer
 * was lost. Otherwise null, and what was left of the attempt is ended.
 */
export async function newFileThatLanded(sent: SentUpload): Promise<DriveFile | null> {
  let row: ServerRow | null
  try {
    row = await getFile(sent.fileId)
  } catch (err) {
    if (!hasStatus(err, 404)) throw err
    row = null
  }
  // With a finished version it did arrive, also while another device uploads the next one.
  if (row?.id === sent.fileId && (row.is_uploading === false || row.download_version)) {
    await removeUploadState(sent.fileId).catch(() => {})
    return row.is_trashed ? null : row
  }
  await endSentUpload(sent)
  return null
}

/** The version of a file that a new upload replaces. */
export interface ReplacedVersion {
  /** Null while the name is not readable here. */
  name: string | null
  versionId?: string
  versionNumber?: number
  /** What it takes of the storage now, which a new version gives back. */
  sizeBytes?: number
}

export function listedVersion(row: DriveFile, name: string | null | undefined): ReplacedVersion {
  return {
    name: name ?? null,
    versionId: row.download_version?.object_version_id,
    versionNumber: row.version_number,
    sizeBytes: row.size_bytes,
  }
}

/** The file as the server has it now, never as the list on screen has it. */
export async function readReplacedFile(
  fileId: string,
  fileKey: Uint8Array,
): Promise<{ row: DriveFile; current: ReplacedVersion; versionIds: Set<string> }> {
  // The versions first: a version saved between the two reads then makes the
  // number too old, which the server refuses, and never too new.
  const history = await listVersions(fileId).catch((err: unknown) => {
    // Only the owner can read them.
    if (hasStatus(err, 404)) return null
    throw err
  })
  const row = await getFile(fileId)
  const name = await readFileMetadata(fileKey, row.name_encrypted).then((m) => m.name, () => null)
  return {
    row,
    current: { ...listedVersion(row, name), versionNumber: history?.current_version },
    versionIds: new Set((history?.versions ?? []).map((v) => v.id)),
  }
}

/** True when the file was renamed or got another version; what is unknown on one side is not compared. */
export function replacedVersionChanged(agreed: ReplacedVersion, current: ReplacedVersion): boolean {
  if (agreed.name !== null && current.name !== null && agreed.name !== current.name) return true
  if (agreed.versionId && current.versionId) return agreed.versionId !== current.versionId
  if (agreed.versionNumber === undefined || current.versionNumber === undefined) return false
  return agreed.versionNumber !== current.versionNumber
}
