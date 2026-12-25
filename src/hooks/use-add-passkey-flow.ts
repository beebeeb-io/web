// Drives the add-passkey flow: WebAuthn ceremony, naming, and error state.
import { useCallback, useRef, useState } from 'react'
import {
  startPasskeyRegistration,
  finishPasskeyRegistration,
  serverOptsToCreateOptions,
  credentialToRegistrationJSON,
  type PasskeyInfo,
} from '../lib/api'
import type { PasskeyRegisterStartResponse } from '@beebeeb/shared'
import { prfExtensionInputs } from '../lib/passkey-vault'
import { newPasskeyWrapKey, storePasskeyCopy } from '../lib/passkey-copy'
import { PASSKEY_TOOK_TOO_LONG, passkeyErrorMessage } from '../lib/passkey-errors'

/** The server keeps the challenge for 5 minutes; the rest is for the person's answer to the device. */
const NOTICE_LASTS_MS = 3 * 60_000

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
  /** Spread on <PasskeyCopyNotice />: what is stored with this passkey, before it is made. */
  copyNotice: { open: boolean; onContinue: () => void; onCancel: () => void }
  /** True from the moment step-up closes until the passkey is there, failed or was cancelled. */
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
 *   3. if the server will store a copy of the master key, say so and wait for Continue,
 *   4. run the WebAuthn CREATE ceremony,
 *   5. call `register-finish` with the resulting `reg_id`,
 *   6. after that notice only: lock a copy of the master key with the passkey
 *      (this can ask the device once more, see `newPasskeyWrapKey`),
 *   7. report success/failure back to the caller, and whether the passkey opens the files.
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

  const [noticeOpen, setNoticeOpen] = useState(false)
  const startedRef = useRef<{ start: PasskeyRegisterStartResponse; at: number } | null>(null)

  /** `storesCopy`: the person has read that a copy of the master key is stored. Without it none is made. */
  const makePasskey = useCallback(
    async (startRes: PasskeyRegisterStartResponse, storesCopy: boolean) => {
      try {
        const createOptions = serverOptsToCreateOptions(startRes.publicKey)

        // PRF is asked for in both cases: many devices only give it to a passkey that was made with it, and a
        // copy can still be made at a later sign-in.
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
        if (storesCopy) {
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
    },
    [getMasterKey, onAdded, onError],
  )

  const handleStepUpConfirmed = useCallback(
    (confirmToken: string) => {
      setStepUpOpen(false)
      setAdding(true)
      void (async () => {
        let start: PasskeyRegisterStartResponse
        try {
          start = await startPasskeyRegistration(confirmToken)
        } catch (err) {
          onError(passkeyErrorMessage(err))
          setAdding(false)
          return
        }
        if (start.stores_key_copy === true && isUnlocked) {
          startedRef.current = { start, at: Date.now() }
          setNoticeOpen(true)
        } else {
          await makePasskey(start, false)
        }
      })()
    },
    [isUnlocked, makePasskey, onError],
  )

  // The browser makes a passkey only from a press, so nothing waits between this press and the ceremony.
  const onContinue = useCallback(() => {
    const started = startedRef.current
    if (!started) return
    startedRef.current = null
    setNoticeOpen(false)
    if (Date.now() - started.at > NOTICE_LASTS_MS) {
      setAdding(false)
      onError(PASSKEY_TOOK_TOO_LONG)
      return
    }
    void makePasskey(started.start, true)
  }, [makePasskey, onError])

  const onCancel = useCallback(() => {
    startedRef.current = null
    setNoticeOpen(false)
    setAdding(false)
  }, [])

  return {
    stepUpOpen,
    copyNotice: { open: noticeOpen, onContinue, onCancel },
    adding,
    requestAddPasskey,
    closeStepUp,
    handleStepUpConfirmed,
  }
}
