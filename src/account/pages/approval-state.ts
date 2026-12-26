// What an approval can show, and stopping the core object behind it (used by approver.tsx).
import type { WasmApproval } from 'beebeeb-wasm-account'
import type { EndCode, RequestFacts } from './flow'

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
  /** `after`: what must be done once the server has the refusal, before the page goes back to the app. */
  deny: (reason: DenyReason, after?: () => Promise<void>) => Promise<void>
  backToReview: () => void
  reset: () => void
}

export interface SendMeta {
  mode: 'approve' | 'deny' | 'station'
  deny?: DenyReason
  name?: string
  scopes?: string[] | null
  after?: () => Promise<void>
}

export function isAbort(err: unknown): boolean {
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
