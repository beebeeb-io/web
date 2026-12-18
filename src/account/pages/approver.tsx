// One approval of a new device's sign-in, for /device (typed code) and /authorize (same device).
// Core's WasmApproval does every step (look up, SPAKE2, key proof, seal); this hook sends what it
// says and keeps the screen's state. The account key is opened by key.ts and freed on approve.
import { useCallback, useEffect, useRef, useState } from 'react'
import type { WasmApproval } from 'beebeeb-wasm-account'
import { ApiError, IncorrectPasswordError } from '@beebeeb/shared'
import { pollGrantedScopes } from '../api'
import { confirmPassword } from '../confirm'
import { AccountKeyError, approveWithAccountKey, ensureKeyWasm, heldAccountKey } from '../key'
import { forgetFragment, noteClient } from '../return'
import { chosenScopes, withScopes } from './review'
import { driveApproval, errorCode, type EndCode, type Outcome, type RequestFacts, type WireRequest } from './flow'

export type ApproverState =
  | { kind: 'idle' }
  | { kind: 'lookup' }
  | { kind: 'review'; facts: RequestFacts; error?: string }
  /** Approve was pressed and no key is open: confirm with password or passkey first. */
  | { kind: 'need-key'; facts: RequestFacts }
  /** A Station (no keys): the person confirms with the password. */
  | { kind: 'confirm-station'; facts: RequestFacts; name: string; scopes: string[] | null; error?: string }
  | { kind: 'working'; facts: RequestFacts | null }
  | { kind: 'approved'; facts: RequestFacts | null; redirectTo?: string; scopes?: string[] | null }
  | { kind: 'ended'; reason: EndCode; facts: RequestFacts | null; atLookup: boolean }
  | { kind: 'failed'; code: string; retryAfter?: number; atLookup: boolean }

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
  deny: (reason: 'refused' | 'wrong_code') => Promise<void>
  backToReview: () => void
  reset: () => void
}

export function useApprover(): Approver {
  const [state, setState] = useState<ApproverState>({ kind: 'idle' })
  const approval = useRef<WasmApproval | null>(null)
  const facts = useRef<RequestFacts | null>(null)
  const mounted = useRef(true)
  const set = useCallback((s: ApproverState) => {
    if (mounted.current) setState(s)
  }, [])

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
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
      if (out.kind === 'approved') set({ kind: 'approved', facts: facts.current, redirectTo: out.redirectTo, scopes: null })
      else set({ kind: 'ended', reason: out.reason, facts: facts.current, atLookup })
    },
    [set],
  )

  const fail = useCallback(
    (err: unknown, atLookup: boolean) => {
      if (err instanceof ApiError && err.status === 0) return set({ kind: 'failed', code: 'network', atLookup })
      if (err instanceof TypeError) return set({ kind: 'failed', code: 'network', atLookup })
      const { code, retryAfter } = errorCode(err)
      set({ kind: 'failed', code, retryAfter, atLookup })
    },
    [set],
  )

  const begin = useCallback(
    async (make: () => WasmApproval) => {
      set({ kind: 'lookup' })
      try {
        await ensureKeyWasm()
        approval.current?.free()
        const a = make()
        approval.current = a
        settle(await driveApproval(a, a.start() as WireRequest), true)
      } catch (err) {
        fail(err, true)
      }
    },
    [fail, set, settle],
  )

  const send = useCallback(
    async (req: WireRequest) => {
      set({ kind: 'working', facts: facts.current })
      try {
        settle(await driveApproval(approval.current!, req), false)
      } catch (err) {
        fail(err, false)
      }
    },
    [fail, set, settle],
  )

  const approve = useCallback(
    async (accountId: string) => {
      const a = approval.current
      const f = facts.current
      if (!a || !f) return
      if (f.via === 'none') {
        set({ kind: 'confirm-station', facts: f, name: f.device_name, scopes: chosenScopes(f.scopes, {}) })
        return
      }
      if (!heldAccountKey()) {
        set({ kind: 'need-key', facts: f })
        return
      }
      let req: WireRequest
      try {
        // Frees the key at once: it is used for this one request only.
        req = approveWithAccountKey({ approve: (key, id) => a.approve(key, id) as WireRequest }, accountId)
      } catch (err) {
        if (err instanceof AccountKeyError && (err.code === 'no_key' || err.code === 'expired')) {
          set({ kind: 'need-key', facts: f })
          return
        }
        set({ kind: 'failed', code: 'failed', atLookup: false })
        return
      }
      await send(req)
    },
    [send, set],
  )

  const askStationPassword = useCallback(
    (name: string, scopes?: string[] | null) => {
      if (facts.current) set({ kind: 'confirm-station', facts: facts.current, name, scopes: scopes === undefined ? chosenScopes(facts.current.scopes, {}) : scopes })
    },
    [set],
  )

  const approveStation = useCallback(
    async (password: string) => {
      const a = approval.current
      const f = facts.current
      const cur = state
      if (!a || !f || cur.kind !== 'confirm-station') return
      try {
        const { confirmation_token } = await confirmPassword(password, { purpose: 'device_approval', requestId: f.request_id })
        const name = cur.name.trim() || f.device_name
        // Core builds the request; the chosen scopes ride in its body (the server grants only these).
        // 30 s margin for clock skew between this browser and the server.
        const since = Date.now() - 30_000
        await send(withScopes(a.approveWithoutKey(confirmation_token, name) as WireRequest, cur.scopes))
        // Show what the server stored, not what was chosen here: the approved card is already up, the
        // scopes fill in once the box has redeemed the approval (not awaited).
        void pollGrantedScopes(
          name,
          since,
          (stored) => setState((s) => (s.kind === 'approved' ? { ...s, scopes: stored } : s)),
          { cancelled: () => !mounted.current },
        )
      } catch (err) {
        const wrong = err instanceof IncorrectPasswordError
        set({ ...cur, error: wrong ? 'That password is not right.' : 'Could not confirm it is you. Try again.' })
      }
    },
    [send, set, state],
  )

  const deny = useCallback(
    async (reason: 'refused' | 'wrong_code') => {
      const a = approval.current
      if (!a) return
      try {
        await send(a.deny(reason) as WireRequest)
      } catch (err) {
        fail(err, false)
      }
    },
    [fail, send],
  )

  const backToReview = useCallback(() => {
    if (facts.current) set({ kind: 'review', facts: facts.current })
  }, [set])

  const reset = useCallback(() => {
    approval.current?.free()
    approval.current = null
    facts.current = null
    set({ kind: 'idle' })
  }, [set])

  return {
    state,
    begin,
    approve,
    keyReady: approve,
    askStationPassword,
    approveStation,
    deny,
    backToReview,
    reset,
  }
}
