// What the package takes from core's WASM (`beebeeb-wasm`), by shape: the app brings its own copy of the module, and TypeScript checks
// here that it fits. Requests and answers are core's own; the package only sends them.
//
// Never log a request, a code, a QR text, an address of the trip, a token or a key.

export interface CoreRequest {
  method: string
  path: string
  contentType: string
  body?: unknown
  form?: string
}

export interface CoreShown {
  qrText: string
  typedCode: string
  authorizeUrl?: string
  verificationUri: string
  expiresIn: number
  interval: number
}

export type CoreSignInStep =
  | { kind: 'waiting'; secs: number }
  | { kind: 'done'; sessionToken?: string; sessionId: string; accountId: string; email: string }
  | { kind: 'ended'; reason: 'denied' | 'wrong_code' | 'product_off' | 'expired' | 'failed' }

/** `WasmSignIn`. The functions that return `any` in core's own types return what the comment says. */
export interface CoreSignIn {
  /** CoreRequest */
  start(): unknown
  /** CoreShown */
  onStarted(status: number, body: string, retryAfterSecs?: number | null): unknown
  suspend(sealKey: Uint8Array): string
  /** CoreRequest */
  poll(): unknown
  /** CoreRequest */
  finishRedirect(callbackUrl: string): unknown
  /** CoreSignInStep */
  onToken(status: number, body: string, retryAfterSecs?: number | null): unknown
  takeAccountKey(): CoreAccountKey
  free(): void
}

/** `WasmAccountKey`: the master key as a handle, for at most ten minutes. No function gives its bytes. */
export interface CoreAccountKey {
  /** The keys of one app, for one account. `withDrive`: `driveKey()` works too. */
  productKeys(slug: string, accountId: string, withDrive: boolean): CoreProductKeys
  free(): void
}

/** `WasmProductKeys`: what an app keeps after a sign-in. Without `withDrive` the master key is not in it. */
export interface CoreProductKeys {
  productKey(): Uint8Array
  recordsKey(): Uint8Array
  /** Throws `drive_not_asked` without `withDrive`. */
  driveKey(): Uint8Array
  /** Sealed for this browser with 32 random bytes that are kept apart from it. Opens only for the same slug and account. */
  seal(sealKey: Uint8Array): Uint8Array
  free(): void
}

/** The module itself, after its `default()` has run. */
export interface AccountCore {
  WasmSignIn: {
    new (
      clientId: string,
      deviceName: string,
      deviceKind: string,
      version: string,
      redirectUri?: string | null,
      accountOrigin?: string | null,
    ): CoreSignIn
    resume(blob: string, sealKey: Uint8Array): CoreSignIn
  }
  WasmAccountKey: {
    /** Throws `invalid_phrase`. */
    fromPhrase(phrase: string): CoreAccountKey
  }
  WasmProductKeys: {
    /** Throws `keys_did_not_open` for another seal key, slug or account, or changed bytes. */
    open(sealed: Uint8Array, sealKey: Uint8Array, slug: string, accountId: string): CoreProductKeys
  }
  // Both take about a second of work. An app that has core in a worker gives functions that ask the worker: the package awaits them.
  /** `{ message: Uint8Array, state: Uint8Array }`, or a promise of it. */
  opaque_login_start(password: Uint8Array): unknown
  /** `{ message, session_key, export_key }`, all Uint8Array, or a promise of it. Throws for a wrong password. */
  opaque_login_finish(state: Uint8Array, password: Uint8Array, answer: Uint8Array, ksfVersion: number): unknown
}
