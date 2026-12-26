/**
 * Request body for the v2 upload init (`POST /api/v1/uploads/init`).
 *
 * Extracted from `initUpload()` in `api.ts` so the exact wire body is unit-
 * testable without importing `api.ts` (several suites `mock.module` that file
 * process-wide — see test/helpers/upload-share-mocks.ts).
 */
export interface UploadInitMetadata {
  file_id?: string
  name_encrypted: string
  size_bytes: number
  chunk_count: number
  parent_id?: string | null
  /** True when the file is an image or video. Set by the client at upload time
   *  because MIME types are encrypted — the server cannot infer media type. */
  is_media?: boolean
  /** True when this upload is the Keep Both result of a same-name conflict. */
  conflict_created?: boolean
  /** The sealed name carrying this upload's version commitment (CLI 0.17.5 order). */
  version_metadata_encrypted?: string
  /** A new version of a file: the version it replaces. The server refuses the init when that is no longer the current one. */
  base_version_number?: number
  /** The session id this client proposes, so that it recognises its own session when the answer is lost. */
  upload_session_id?: string
}

/** The id of one upload session, proposed at init. It names a session, never a file: file ids come from core. */
export function newUploadSessionId(): string {
  return crypto.randomUUID()
}

export function buildUploadInitV2Body(metadata: UploadInitMetadata): Record<string, unknown> {
  return {
    // The id of the file this upload targets. For a same-name re-upload
    // (auto-version) or the conflict dialog's "Replace", it is the EXISTING
    // file's id — the server (InitUploadV2Request.file_id) then writes a new
    // object version of that file and applies the quota replace-credit. For a
    // fresh upload it is the client-generated UUID the file key was derived
    // from; the server inserts the row under it. L13 (SF-0001): every upload
    // sends one (`initUpload` requires it) and aborts on an answer naming any
    // other id; there is no server-issued-id path any more. An undefined
    // field is still dropped by JSON.stringify (this builder's own tests).
    file_id: metadata.file_id,
    file_name: metadata.name_encrypted,
    file_size_bytes: metadata.size_bytes,
    parent_id: metadata.parent_id,
    profile: 'web',
    is_media: metadata.is_media ?? false,
    conflict_created: metadata.conflict_created ?? false,
    ...(metadata.version_metadata_encrypted !== undefined
      ? { version_metadata_encrypted: metadata.version_metadata_encrypted }
      : {}),
    ...(metadata.base_version_number !== undefined ? { base_version_number: metadata.base_version_number } : {}),
    ...(metadata.upload_session_id !== undefined ? { upload_session_id: metadata.upload_session_id } : {}),
  }
}
