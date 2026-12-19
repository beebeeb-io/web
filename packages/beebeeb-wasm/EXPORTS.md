# beebeeb-wasm exports — core @ 57e8116

Built from core `main` at 57e8116 (`wasm-pack build beebeeb-wasm --target web`, wasm-pack 0.14.0), replacing the
vendored build of tag drop-confirm-3-web-wasm-mkn @ 7f67353.

- `beebeeb_wasm_bg.wasm` sha256: `0ddc1ca7ac49e28b9e8d70d149297a07c936e512f06bfa782d0eb01b750afb78`
- files: `beebeeb_wasm.js`, `beebeeb_wasm.d.ts`, `beebeeb_wasm_bg.wasm`, `beebeeb_wasm_bg.wasm.d.ts` (package.json kept).
- vectors: `test/vectors/core-vectors.v18.json` (core's test-vectors/vectors.json at 57e8116).

## Export diff vs the previous vendored build (7f67353)

Names in `beebeeb_wasm.d.ts`: 149 before, 216 now.

- Changed signatures of existing exports (web ported in the same commit set):
  - `WasmChunkDecryptor.fromFileKey(fileKey, fileId, metadata)` and `new WasmChunkDecryptor(masterKey, fileId, metadata)`:
    `metadata` (the object `decrypt_file_metadata*` returns: `chunk_format`, `version_id`, `version_counter`) replaces the pin.
  - `decrypt_chunk_frame(fileKey, fileId, metadata, index, isLast, frame)`: `metadata` replaces `version_id` and `format`.
  - `formatCompact` can throw.
- Removed: decompress_gzip, list_archive, list_tar_entries. (web calls none of them.)
- Added (70): AccountFlow, AuthApproval, AuthDeviceRequest, AuthSignIn, AuthStepUp, PhraseRecovery, ShareCreateLink, ShareCreateRequest, ShareFolderInvite, ShareMemberInvite, SignupFlow, WasmAccountKeyMaterial, WasmArchiveExtraction, WasmArchiveSession, WasmExtractionPlan, WasmNewDeviceLink, WasmTypedApproval, WasmTypedReceiver, answerSessionKeyProof, apiDescriptor, archiveCountLabel, archiveSizeLabel, archiveText, backupAgainAction, backupCheckAppMutation, backupCheckDriveMutation, backupCheckFailedWords, backupCheckRootMutation, backupFirstPassBaseline, backupIsHiddenItem, backupNoticeOverlapMs, backupNoticeReason, backupNoticesSince, backupParseManifest, backupPassGate, backupPassGateV2, backupPositionAtDepth, backupProtectionMany, backupRootBadge, backupStop, backupStopV2, backupStopWords, encryptNameCarryingVersion, encryptNameForNewItemVersion, encryptNameForRestore, encryptNameForTargetVersion, encrypt_name_with_version, fileRequestRebuildLink, normalizeEmail, passkeyEscrowBody, passkeyParseAssertionStart, passkeyParseRegistrationStart, passkeyPrfEvalInput, passkeyUnwrapVaultKey, passkeyWrapVaultKey, rateLimitWaitMs, recoveryUnknownWordPositions, scannedDeviceLinkName, sealDeviceLink, sealRequestRenameWithVersion, shareApproveFileInviteRequest, shareCreateBundle, shareOpenMemberFileKey, shareRebuildBundleLink, shareRebuildFolderLink, shareRebuildLink, shareSafetyNumber, shareUnwrapKey, shareWrapKey, signupPolicyRequest.
