/**
 * The encrypted upload of "Welcome to Beebeeb.md" (task 1037 split — see
 * `welcome-file.ts` for when it runs). Same pipeline as any drive upload:
 * `encryptedUpload` with the master key, under an id this client mints; the
 * per-file key is derived in core from that id (L13: the upload aborts if the
 * server answers with any other).
 */

import { getAuthStamp } from '@beebeeb/shared'
import { encryptedUpload } from './encrypted-upload'
import { ownedItem } from './owned-item'
import { deriveFileKey } from './crypto'
import { getPreference, setPreference } from './api'
import { WELCOME_FILE_NAME, WELCOME_FILE_PREF, ensureDeferredWelcomeFile, welcomeFileContent } from './welcome-file'

/** `check` runs right before the file goes out; what it throws stops the upload. */
export async function uploadWelcomeFile(masterKey: Uint8Array, check?: () => void): Promise<void> {
  const file = new File([new TextEncoder().encode(welcomeFileContent())], WELCOME_FILE_NAME, {
    type: 'text/markdown',
  })
  // F9: the create's id is core's; its tag travels with the upload.
  const newItemId = await ownedItem.mint(masterKey, 'owner')
  const fileId = newItemId.idText
  const fileKey = await deriveFileKey(masterKey, fileId)
  check?.()
  await encryptedUpload(
    file,
    fileId,
    fileKey,
    masterKey,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { newItemId },
  )
}

/** Record that onboarding skipped the welcome file (needs_plan). */
export async function markWelcomeFilePending(): Promise<void> {
  await setPreference(WELCOME_FILE_PREF, 'pending')
}

/** Upload the deferred welcome file once, if it is still pending. */
export function flushDeferredWelcomeFile(userId: string, masterKey: Uint8Array): Promise<boolean> {
  // Another account can sign in in this tab between these steps: the file and the note stay with their own.
  const check = () => {
    if (getAuthStamp().userId !== userId) throw new DOMException('Account changed', 'AbortError')
  }
  return ensureDeferredWelcomeFile(userId, {
    getPref: async () => {
      const pref = await getPreference<string>(WELCOME_FILE_PREF)
      check()
      return pref
    },
    setPref: async (v) => {
      check()
      await setPreference(WELCOME_FILE_PREF, v)
    },
    upload: () => uploadWelcomeFile(masterKey, check),
  })
}
