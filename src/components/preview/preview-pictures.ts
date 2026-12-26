// What the preview has ready before a photo itself is there: its small picture, and the pictures of the files beside it.
import type { DriveFile } from '../../lib/api'
import { isRequestUpload } from '../../lib/request-row'
import { fetchAndDecryptLargeThumbnail, fetchAndDecryptThumbnail, listedPictureBytes } from '../../lib/thumbnail'
import { thumbnailPolicyFor } from '../../lib/thumbnail-policy'
import type { StandIn } from './image-preview'

/** Previous and next in a list, for the preview of `current`. A folder has no preview, so it is passed over. */
export function besidePreview(files: readonly DriveFile[], current: DriveFile, open: (file: DriveFile) => void) {
  const at = files.findIndex((file) => file.id === current.id)
  let before = at - 1
  while (before >= 0 && files[before].is_folder) before--
  let after = at < 0 ? files.length : at + 1
  while (after < files.length && files[after].is_folder) after++
  const prev: DriveFile | undefined = files[before]
  const next: DriveFile | undefined = files[after]
  return {
    hasPrev: !!prev,
    hasNext: !!next,
    onPrev: prev && (() => open(prev)),
    onNext: next && (() => open(next)),
    // The next one first: that way most people go.
    neighbours: [next, prev].filter((file) => file !== undefined),
  }
}

/** A photo under this many bytes can be smaller than its large picture may be; then its small picture is not stretched. */
const SURELY_LARGE_BYTES = 150_000

/**
 * The small picture as a stand-in that takes the place its photo will take. `photoPx`: the longest side of what
 * comes after it, without one that of a large picture. Null when this browser can't show it.
 */
export async function standInFrom(url: string, file: DriveFile, photoPx?: number): Promise<StandIn | null> {
  const image = new Image()
  image.src = url
  try {
    await image.decode()
  } catch {
    return null
  }
  const longest = Math.max(image.naturalWidth, image.naturalHeight)
  // As long as one of its steps: it was made smaller, so the photo is longer.
  const madeSmaller = thumbnailPolicyFor('medium').steps.some((step) => step.maxDimension === longest)
  const density = madeSmaller && file.size_bytes > SURELY_LARGE_BYTES
    ? longest / (photoPx ?? thumbnailPolicyFor('large').targetPx)
    : 1
  return { url, density }
}

/** Fetches the pictures of these files one after the other, so that the arrow key only has to show them. */
export async function preparePictures(
  files: readonly DriveFile[],
  getFileKey: (file: DriveFile) => Promise<unknown>,
  signal: AbortSignal,
): Promise<void> {
  if ((navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData) return
  for (const file of files) {
    if (isRequestUpload(file) || (!file.has_thumbnail && !file.has_large_thumbnail)) continue
    const fileKey = await getFileKey(file).catch(() => null)
    if (signal.aborted) return
    if (!(fileKey instanceof Uint8Array)) continue
    if (file.has_large_thumbnail) await fetchAndDecryptLargeThumbnail(file, fileKey, signal)
    // Small enough to go on when the preview goes to this file before it is there.
    else await fetchAndDecryptThumbnail(file.id, fileKey, { listed: listedPictureBytes(file) })
    if (signal.aborted) return
  }
}
