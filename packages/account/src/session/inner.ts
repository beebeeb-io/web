// What the files of src/session give each other. Not part of the interface.
import type { AccountCore } from '../core'
import type { AccountServer, Product } from '../product'
import type { AccountClient, SignInEnd } from '../types'

/** An answer that says something about the session. `client.ts` decides what happens; the other files only report it. */
export type Refusal = 'unauthorized' | 'device_revoked' | 'account_suspended' | 'account_deleted' | 'account_mismatch'

/** What the parts of the client need from it. */
export interface Inside {
  product: Product
  server: Required<AccountServer>
  /** Loaded once; asked again after it failed. */
  core(): Promise<AccountCore>
  /** The account of this tab, also while it is `locked`; null when nobody is signed in. */
  userId(): string | null
  /** Resolves when the client has dealt with it: the state is right then. */
  refused(why: Refusal): Promise<void>
  /** After each change of the state. Returns the function that stops it. */
  onState(listener: () => void): () => void
}

/** `http.ts` */
export interface Http extends Pick<AccountClient, 'fetch' | 'json' | 'request' | 'liveUrl'> {
  /**
   * A call on a session of its own instead of the cookie (`Authorization: Bearer`, `credentials: 'omit'`), or without any (`token` null).
   * Its answer never reaches `refused`.
   */
  bare(path: string, init: RequestInit, token: string | null): Promise<Response>
}

/** `live.ts` */
export type Live = Pick<AccountClient, 'signals'>

/** `install.ts` */
export interface Installs extends Pick<AccountClient, 'install'> {
  /** After signing out: the next `install()` is a new device. */
  forget(): void
}

/** What a finished trip brought. The token is used once, by `client.ts`, and never stored. */
export type TripResult =
  | { kind: 'done'; token: string; userId: string; email: string; keys: StoredKeyHolder | null; next: string | null }
  | { kind: 'ended'; reason: SignInEnd }

/** `keys.ts`: the open keys of one account in this tab. */
export interface KeyHolder {
  readonly userId: string
  productKey(): Uint8Array
  recordsKey(): Uint8Array
  driveKey(): Uint8Array
  /** Wipes them. Every call after it throws. */
  close(): void
}

/** `keys.ts`: the open keys, and how to seal a copy for this browser. */
export interface StoredKeyHolder extends KeyHolder {
  /** Seals a copy with 32 random bytes; only while the holder is open. */
  sealForStore(sealKey: Uint8Array): Uint8Array
}
