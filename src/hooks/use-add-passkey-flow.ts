// Drives the add-passkey flow: WebAuthn ceremony, naming, and error state.
import { useCallback, useRef, useState } from 'react'
import {
  startPasskeyRegistration,
  finishPasskeyRegistration,
  serverOptsToCreateOptions,
  credentialToRegistrationJSON,
  type PasskeyInfo,
} from '../lib/api'
import { prfExtensionInputs } from '../lib/passkey-vault'
import { newPasskeyWrapKey, storePasskeyCopy } from '../lib/passkey-copy'
import { passkeyErrorMessage } from '../lib/passkey-errors'

interface UseAddPasskeyFlowOptions {
  isUnlocked: boolean
  getMasterKey: () => Uint8Array
  /** `opensFiles`: the server has a copy of the master key that this passkey opens. */
  onAdded: (info: PasskeyInfo, opensFiles: boolean) => void
  onError: (message: string) => void
}

interface UseAddPasskeyFlowResult {
  /** Pass to <StepUpAuth open={stepUpOpen} .../>. */
  stepUpOpen: boolean
  /** True while the WebAuthn ceremony + finish call are running (after step-up closes). */
  adding: boolean
  /** Call from the "Add passkey" button. Opens the step-up modal; the actual
   *  registration ceremony runs only once step-up confirms. `name` is the
   *  optional device label sent to register-finish. */
  requestAddPasskey: (name?: string) => void
  /** Pass to <StepUpAuth onClose={closeStepUp} .../>. */
  closeStepUp: () => void
  /** Pass to <StepUpAuth onConfirmed={handleStepUpConfirmed} .../>. */
  handleStepUpConfirmed: (confirmToken: string) => void
}

/**
 * Shared "step-up, then add a passkey" flow (task 1493).
 *
 * The server now requires a fresh X-Confirm-Token (password or passkey
 * re-auth — see `StepUpAuth`) before `register-start` will issue a
 * registration challenge at all: a bare session can no longer add a
 * persistent sign-in passkey. This hook owns the full sequence —
 *   1. open the step-up modal (`requestAddPasskey`),
 *   2. once confirmed, call `register-start` WITH that token,
 *   3. run the WebAuthn CREATE ceremony,
 *   4. call `register-finish` with the resulting `reg_id`,
 *   5. lock a copy of the master key with the passkey, if the vault is unlocked
 *      (this can ask the device once more, see `newPasskeyWrapKey`),
 *   6. report success/failure back to the caller, and whether the passkey opens the files.
 *
 * Used identically by passkey-setup.tsx, security.tsx and
 * settings/security.tsx — do not fork this logic a fourth time; add a
 * fourth call site here instead.
 */
export function useAddPasskeyFlow({
  isUnlocked,
  getMasterKey,
  onAdded,
  onError,
}: UseAddPasskeyFlowOptions): UseAddPasskeyFlowResult {
  const [stepUpOpen, setStepUpOpen] = useState(false)
  const [adding, setAdding] = useState(false)
  const pendingNameRef = useRef<string | undefined>(undefined)

  const requestAddPasskey = useCallback((name?: string) => {
    pendingNameRef.current = name
    setStepUpOpen(true)
  }, [])

  const closeStepUp = useCallback(() => setStepUpOpen(false), [])

  const handleStepUpConfirmed = useCallback(
    (confirmToken: string) => {
      setStepUpOpen(false)
      setAdding(true)
      void (async () => {
        try {
          const startRes = await startPasskeyRegistration(confirmToken)
          const createOptions = serverOptsToCreateOptions(startRes.publicKey)

          const prfExt = prfExtensionInputs()
          const credential = (await navigator.credentials.create({
            publicKey: {
              ...createOptions,
              extensions: {
                ...createOptions.extensions,
                ...prfExt,
              },
            },
          })) as PublicKeyCredential | null

          if (!credential) {
            onError('Passkey creation was cancelled')
            return
          }

          const credentialData = credentialToRegistrationJSON(credential)
          const info = await finishPasskeyRegistration(credentialData, startRes.reg_id, pendingNameRef.current)

          // The passkey is there now and stays, with or without a copy of the master key.
          let opensFiles = false
          if (isUnlocked) {
            const wrapKey = await newPasskeyWrapKey(credential, createOptions.rp.id)
            if (wrapKey) {
              try {
                opensFiles = await storePasskeyCopy(credential.id, wrapKey, getMasterKey())
              } catch {
                // The files were locked in the meantime: no copy.
              } finally {
                wrapKey.fill(0)
              }
            }
          }

          onAdded({ ...info, prf: opensFiles }, opensFiles)
        } catch (err) {
          // Never toast webauthn-rs / DOMException wording raw (e.g. "The
          // clients relying party origin does not match our servers
          // information") — see lib/passkey-errors.ts.
          onError(passkeyErrorMessage(err))
        } finally {
          setAdding(false)
        }
      })()
    },
    [getMasterKey, isUnlocked, onAdded, onError],
  )

  return { stepUpOpen, adding, requestAddPasskey, closeStepUp, handleStepUpConfirmed }
}
