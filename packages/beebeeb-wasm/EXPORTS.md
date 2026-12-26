# beebeeb-wasm exports — core @ be4de7c

Built from core `main` at be4de7c (`wasm-pack build beebeeb-wasm --target web`, wasm-pack 0.14.0), replacing the
vendored build of dd8798e.

- `beebeeb_wasm_bg.wasm` sha256: `c6d1571049c070f3986989f4bef50c28b4c3ad30a44eb49a6271c26cfdc1b693`
- files: `beebeeb_wasm.js`, `beebeeb_wasm.d.ts`, `beebeeb_wasm_bg.wasm`, `beebeeb_wasm_bg.wasm.d.ts` (package.json kept).
- vectors: `test/vectors/core-vectors.v18.json` (core's test-vectors/vectors.json at be4de7c, the same file as at dd8798e).

## Export diff vs the previous vendored build (dd8798e)

Names in `beebeeb_wasm.d.ts`: 216 before, 244 now.

- Changed signatures of existing exports, each with one more optional argument at the end (no caller has to change):
  - `sealRequestRename(masterKey, itemId, pin, filename, mimeType?, takenMs?)` and
    `sealRequestRenameWithVersion(masterKey, itemId, pin, versionId, versionCounter, filename, mimeType?, takenMs?)`:
    the day of the photo, `renameTarget.takenMs`; without it the new name has no day.
  - `AccountFlow.deleteAccount(password, code?, storeRenewalKnown?)`.
- Results that existed and carry the day now (milliseconds since 1970, UTC):
  - `decrypt_name_metadata`, `decrypt_name_metadata_with_key`, `decrypt_file_metadata`, `decrypt_file_metadata_with_key`:
    `taken_ms`, `undefined` for a record without a day.
  - `resolveOwnedKey`: `name.takenMs`; `resolveRequestRow`: `renameTarget.takenMs`; both only there when the record has a day.
- Removed: none.
- Added (28): KeyEntryFlow, RecordsRun, WasmAccountKey, WasmApproval, WasmProductKeys, WasmScannedLink, WasmSignIn, addNameDay, catalogRequest, defaultCatalog, deriveProductKey, deriveRecordsKey, offersMerge, openPhotoDays, openPhotoPreview, parseCatalog, recordsAfterWipe, recordsAnswerEmptied, recordsBehind, recordsMaxBodyBytes, recordsNewId, recordsRowWaiting, recordsStartOver, recordsWipeRequest, sealPhotoDays, sealPhotoPreview, takenDayFromHead, takenDayFromMoov.
- Added to classes that existed: `PhraseRecovery.verifyRequest`, `PhraseRecovery.onVerifyResponse`, `WasmAccountKeyMaterial.answerApprovalKeyProof`, `WasmNewDeviceLink.qrPayloadV3`, `WasmNewDeviceLink.openScanned`, `WasmSignupCeremony.keyEntryDraft`, `WasmTypedApproval.sealWithAccountKey`.

The day of a photo or video:

- `addNameDay(fileKey, nameEncrypted, takenMs)`: the sealed name with the day in it; a name that has a day comes back unchanged.
- `takenDayFromHead(head, name, nowMs)`: the day in the first 262,144 bytes of a file, else in its name. `takenDayFromMoov(moov, nowMs)`:
  the day in the `moov` box of a video, from the box's own header on. Both answer `TakenDayFound | undefined`.
- `sealPhotoDays(masterKey, accountId, plaintext)`, `openPhotoDays(masterKey, accountId, sealed)`: the list of days of an account, sealed for the browser.
