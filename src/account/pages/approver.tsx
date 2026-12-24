// The approval flow shared by /authorize and /device: core's WasmApproval plus what the pages show.
// Core decides every state change; this hook sends requests, shows facts, and keeps the account key
// copy in WasmApproval only as long as the approval needs it.
import { useCallback, useEffect, useRef, useState } from 'react'
import type { WasmApproval } from 'beebeeb-wasm-account'
import { ApiError, IncorrectPasswordError } from '@beebeeb/shared'
import { pollGrantedScopes } from '../api'
import { confirmPassword } from '../confirm'
import { AccountKeyError, approveWithAccountKey, ensureKeyWasm, heldAccountKey } from '../key'
import { forgetFragment, noteClient, safeRedirect } from '../return'
import { chosenScopes, isStationFacts, scopesToSend, withScopes } from './review'
import {
  driveApproval,
  errorCode,
  proveSessionKey,
  SessionLockedError,
  type EndCode,
  type Outcome,
  type RequestFacts,
  type WireRequest,
} from './flow'

export type DenyReason = 'refused' | 'wrong_code'

export type ApproverState =
  | { kind: 'idle' }
  | { kind: 'lookup' }
  | { kind: 'review'; facts: RequestFacts; error?: string }
  /** Approve was pressed (or the session is locked) and no key is open here: sign in for the key first. */
  | { kind: 'need-key'; facts: RequestFacts | null }
  /** A Station (no keys): the person confirms with the password. */
  | { kind: 'confirm-station'; facts: RequestFacts; name: string; scopes: string[] | null; error?: string }
  | { kind: 'working'; facts: RequestFacts }
  | { kind: 'approved'; facts: RequestFacts; redirectTo?: string; scopes?: string[] | null }
  | { kind: 'ended'; reason: EndCode; facts: RequestFacts | null; redirectTo?: string; atLookup: boolean }
  | {
      kind: 'failed'
      code: string
      retryAfter?: number
      facts: RequestFacts | null
      atLookup: boolean
      deny?: DenyReason
    }

export interface Approver {
  state: ApproverState
  /** Start: make the approval (core reads the code or address) and look it up. */
  begin: (make: () => WasmApproval) => Promise<void>
  /** Approve. The person's account id is core's key-proof binding (AuthUser.user_id). */
  approve: (accountId: string) => Promise<void>
  /** The key is open now (after the confirm step): go on and approve. */
  keyReady: (accountId: string) => Promise<void>
  /** `scopes`: what the person left on (null: the Station asked for none). */
  askStationPassword: (name: string, scopes?: string[] | null) => void
  approveStation: (password: string) => Promise<void>
  deny: (reason: DenyReason) => Promise<void>
  backToReview: () => void
  reset: () => void
}

interface SendMeta {
  mode: 'approve' | 'deny' | 'station'
  deny?: DenyReason
  name?: string
  scopes?: string[] | null
}

function isAbort(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError'
}

/** Cancel the key copy WasmApproval may hold (never throws; nothing to cancel is fine). */
export function cancelApproval(a: WasmApproval | null) {
  if (!a) return
  try {
    a.cancel()
  } catch {
    // Already over or gone: nothing held.
  }
}

export function freeApproval(a: WasmApproval | null) {
  if (!a) return
  cancelApproval(a)
  try {
    a.free()
  } catch {
    // Already freed.
  }
}

export function useApprover(): Approver {
  const [state, setState] = useState<ApproverState>({ kind: 'idle' })
  const approval = useRef<WasmApproval | null>(null)
  const facts = useRef<RequestFacts | null>(null)
  const pendingMake = useRef<(() => WasmApproval) | null>(null)
  const mounted = useRef(true)
  // The proof of this page's own session, good for this page view (cleared by a new sign-in).
  const proved = useRef(false)
  const runId = useRef(0)
  const sending = useRef(false)
  const cancelledWhileSending = useRef(false)
  const pendingDeny = useRef<DenyReason | null>(null)

  const set = useCallback((next: ApproverState) => {
    if (mounted.current) setState(next)
  }, [])

  // Leaving, hiding or signing out: cancel the approval so no copy of the master key stays behind.
  // Signing out goes through /sign-out, which unmounts this hook and runs this cleanup as well.
  useEffect(() => {
    mounted.current = true
    const cancelNow = () => {
      if (sending.current) cancelledWhileSending.current = true
      cancelApproval(approval.current)
    }
    const onHidden = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') cancelNow()
    }
    window.addEventListener('pagehide', cancelNow)
    window.addEventListener('beforeunload', cancelNow)
    window.addEventListener('popstate', cancelNow)
    document.addEventListener('visibilitychange', onHidden)
    return () => {
      mounted.current = false
      runId.current++
      window.removeEventListener('pagehide', cancelNow)
      window.removeEventListener('beforeunload', cancelNow)
      window.removeEventListener('popstate', cancelNow)
      document.removeEventListener('visibilitychange', onHidden)
      freeApproval(approval.current)
      approval.current = null
    }
  }, [])

  // An ended request with a return address (a refusal or product_off): follow it, checked.
  useEffect(() => {
    if (state.kind !== 'ended' || !state.redirectTo) return
    const target = safeRedirect(state.redirectTo)
    if (target) window.location.replace(target)
  }, [state])

  /** Finish the key proof of this page's own session before a request that needs it (point 7). */
  const proveOwn = useCallback(async () => {
    if (proved.current) return
    const key = heldAccountKey()
    if (!key) return
    try {
      await proveSessionKey(key)
      proved.current = true
    } catch (err) {
      if (isAbort(err)) throw err
      // Flag off, or no key binding: the request itself will say if proof is required.
    }
  }, [])

  const settle = useCallback(
    (out: Outcome, atLookup: boolean) => {
      if (out.kind === 'review') {
        facts.current = out.facts
        noteClient(out.facts.client_id)
        set({ kind: 'review', facts: out.facts })
        return
      }
      forgetFragment()
      if (out.kind === 'approved') {
        set({ kind: 'approved', facts: facts.current!, redirectTo: out.redirectTo, scopes: null })
      } else {
        set({ kind: 'ended', reason: out.reason, facts: facts.current, redirectTo: out.redirectTo, atLookup })
      }
    },
    [set],
  )

  const fail = useCallback(
    (err: unknown, atLookup: boolean, meta?: SendMeta) => {
      if (isAbort(err)) return
      const f = facts.current
      // A failed request stops the key copy at once (point 3).
      cancelApproval(approval.current)
      let code: string
      let retryAfter: number | undefined
      if (err instanceof SessionLockedError) {
        code = 'session_locked'
      } else if (err instanceof ApiError && err.status === 0) {
        code = 'network'
      } else if (err instanceof TypeError) {
        code = 'network'
      } else {
        ;({ code, retryAfter } = errorCode(err))
      }
      if (code === 'wrong_state' && cancelledWhileSending.current && f) {
        cancelledWhileSending.current = false
        set({ kind: 'review', facts: f })
        return
      }
      if (code === 'account_key_expired' && f) {
        // The key past its ten minutes: open the key again, then approve once more.
        proved.current = false
        set({ kind: 'need-key', facts: f })
        return
      }
      if (code === 'already_handled') {
        // Someone already answered this request.
        forgetFragment()
        set({ kind: 'ended', reason: 'already_handled', facts: f, atLookup })
        return
      }
      if (code === 'approve_unknown' || (code === 'wrong_state' && f && meta?.mode !== 'deny')) {
        set({ kind: 'failed', code: 'approve_unknown', facts: f, atLookup: false })
        return
      }
      if (code === 'session_locked' && f && !heldAccountKey()) {
        // This session must prove the account key, and no key is open here.
        proved.current = false
        pendingDeny.current = meta?.mode === 'deny' ? (meta.deny ?? 'refused') : null
        set({ kind: 'need-key', facts: f })
        return
      }
      if (meta?.mode === 'approve' && f && code !== 'wrong_state') {
        // Back at the facts: the person can approve again.
        set({ kind: 'review', facts: f, error: 'That did not work. Try again.' })
        return
      }
      if (meta?.mode === 'station' && f && code !== 'wrong_state') {
        set({
          kind: 'confirm-station',
          facts: f,
          name: meta.name ?? '',
          scopes: meta.scopes ?? null,
          error: code === 'invalid_credentials' ? 'That password is not right.' : 'That did not work. Try again.',
        })
        return
      }
      set({ kind: 'failed', code, retryAfter, facts: f, atLookup, deny: meta?.mode === 'deny' ? meta.deny : undefined })
    },
    [set],
  )

  const begin = useCallback(
    async (make: () => WasmApproval) => {
      pendingDeny.current = null
      const id = ++runId.current
      facts.current = null
      pendingMake.current = make
      set({ kind: 'lookup' })
      try {
        // Point 7: finish the key proof of this page's own session before asking the server.
        await proveOwn()
        await ensureKeyWasm()
        if (id !== runId.current) return
        freeApproval(approval.current)
        approval.current = null
        const a = make()
        if (id !== runId.current) {
          freeApproval(a)
          return
        }
        approval.current = a
        const out = await driveApproval(a, a.start() as WireRequest)
        if (id !== runId.current) return
        settle(out, true)
      } catch (err) {
        if (id !== runId.current) return
        if (err instanceof SessionLockedError && !facts.current) {
          // This page's session is locked and no key is held to prove it: open the key with
          // SignInFlow; keyReady starts the same approval again.
          proved.current = false
          if (approval.current) cancelApproval(approval.current)
          set({ kind: 'need-key', facts: null })
          return
        }
        fail(err, true)
      }
    },
    [fail, proveOwn, settle, set],
  )

  const send = useCallback(
    async (req: WireRequest, meta: SendMeta): Promise<boolean> => {
      const a = approval.current
      const f = facts.current
      if (!a || !f) return false
      const since = Date.now() - 30_000
      cancelledWhileSending.current = false
      sending.current = true
      set({ kind: 'working', facts: f })
      try {
        // No automatic poll retry after a review: approve, deny and connect go out as asked.
        const out = await driveApproval(a, req, undefined, { retryCheck: false })
        settle(out, false)
        if (out.kind === 'approved' && meta.mode === 'station') {
          // Show what the server stored, not what was chosen here: the approved card is already up,
          // the scopes fill in once the box has redeemed the approval (not awaited).
          const stationName = meta.name?.trim() || f.device_name
          void pollGrantedScopes(
            stationName,
            since,
            (stored) => {
              if (mounted.current) set({ kind: 'approved', facts: f, redirectTo: out.redirectTo, scopes: stored })
            },
            { cancelled: () => !mounted.current },
          )
        }
        return true
      } catch (err) {
        fail(err, false, meta)
        return false
      } finally {
        sending.current = false
      }
    },
    [fail, set, settle],
  )

  const approve = useCallback(
    async (accountId: string) => {
      pendingDeny.current = null
      const a = approval.current
      const f = facts.current
      if (!a || !f) return
      // A keyless Station never takes the account key: name, scopes and the password instead.
      if (isStationFacts(f) || f.via === 'none') {
        set({ kind: 'confirm-station', facts: f, name: f.device_name, scopes: chosenScopes(f.scopes, {}) })
        return
      }
      if (!heldAccountKey()) {
        set({ kind: 'need-key', facts: f })
        return
      }
      // Where the server requires it, this page's own session proves the account key before asking;
      // done before approveWithAccountKey, which frees the held key at once.
      try {
        await proveOwn()
      } catch (err) {
        if (isAbort(err)) return
      }
      try {
        // Frees the key at once: it is used for this one request only.
        const req = approveWithAccountKey({ approve: (key, id) => a.approve(key, id) as WireRequest }, accountId)
        await send(req, { mode: 'approve' })
      } catch (err) {
        if (err instanceof AccountKeyError) {
          if (err.code === 'no_key' || err.code === 'expired' || err.code === 'no_copy' || err.code === 'copy_not_fresh') {
            cancelApproval(a)
            proved.current = false
            set({ kind: 'need-key', facts: f })
          } else {
            fail(err, false, { mode: 'approve' })
          }
        } else {
          fail(err, false, { mode: 'approve' })
        }
      }
    },
    [fail, proveOwn, send, set],
  )

  const askStationPassword = useCallback(
    (name: string, scopes?: string[] | null) => {
      const f = facts.current
      if (!f) return
      const chosen = scopes === undefined ? chosenScopes(f.scopes, {}) : scopes
      // Leaving the words for the password step: a key copy is not needed for a Station.
      cancelApproval(approval.current)
      set({ kind: 'confirm-station', facts: f, name, scopes: chosen })
    },
    [set],
  )

  const approveStation = useCallback(
    async (password: string) => {
      const a = approval.current
      const f = facts.current
      const cur = state
      if (!a || !f || cur.kind !== 'confirm-station') return
      let confirmation_token: string
      try {
        ;({ confirmation_token } = await confirmPassword(password, {
          purpose: 'device_approval',
          requestId: f.request_id,
        }))
      } catch (err) {
        if (err instanceof IncorrectPasswordError) {
          set({ ...cur, error: 'That password is not right.' })
        } else if (err instanceof ApiError && err.status === 429) {
          set({ ...cur, error: 'Too many attempts. Wait a minute and try again.' })
        } else if (err instanceof ApiError && err.status === 0) {
          set({ ...cur, error: 'Could not reach Beebeeb. Check your connection and try again.' })
        } else {
          set({ ...cur, error: 'Could not confirm it is you. Try again.' })
        }
        return
      }
      try {
        await proveOwn()
      } catch (err) {
        if (isAbort(err)) return
      }
      const name = cur.name.trim() || f.device_name
      // Core builds the request; scopes the person turned off ride in its body (the server grants only these).
      const scopes = scopesToSend(f.scopes, cur.scopes)
      let req: WireRequest
      try {
        req = withScopes(a.approveWithoutKey(confirmation_token, name) as WireRequest, scopes)
      } catch (err) {
        fail(err, false, { mode: 'station', name, scopes: cur.scopes })
        return
      }
      await send(req, { mode: 'station', name, scopes })
    },
    [fail, proveOwn, send, set, state],
  )

  const deny = useCallback(
    async (reason: DenyReason) => {
      const a = approval.current
      const f = facts.current
      if (!a || !f) return
      let req: WireRequest
      try {
        req = a.deny(reason) as WireRequest
      } catch (err) {
        fail(err, false, { mode: 'deny', deny: reason })
        return
      }
      // Keeping the reason lets the failed card offer Refuse again (point 4).
      await send(req, { mode: 'deny', deny: reason })
    },
    [fail, send],
  )

  const keyReady = useCallback(
    async (accountId: string) => {
      // A new sign-in may have changed this page's session: prove it again before the next request.
      proved.current = false
      if (!facts.current && pendingMake.current) {
        const make = pendingMake.current
        await begin(make)
        return
      }
      const reason = pendingDeny.current
      if (reason) {
        pendingDeny.current = null
        try {
          await proveOwn()
        } catch (err) {
          if (isAbort(err)) return
        }
        await deny(reason)
        return
      }
      await approve(accountId)
    },
    [approve, begin, deny, proveOwn],
  )

  const backToReview = useCallback(() => {
    if (facts.current) set({ kind: 'review', facts: facts.current })
  }, [set])

  const reset = useCallback(() => {
    pendingDeny.current = null
    runId.current++
    freeApproval(approval.current)
    approval.current = null
    facts.current = null
    pendingMake.current = null
    proved.current = false
    forgetFragment()
    set({ kind: 'idle' })
  }, [set])

  return {
    state,
    begin,
    approve,
    keyReady,
    askStationPassword,
    approveStation,
    deny,
    backToReview,
    reset,
  }
}
