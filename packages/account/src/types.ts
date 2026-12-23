// Every type of the package. The README says how to use them; `core.ts` has what the package takes from core.
import type { ReactNode } from 'react'
import type { AccountCore } from './core'
import type { AccountServer, Product } from './product'

// ── The state ──────────────────────────────────────────────────────────

export interface AccountProfile {
  readonly userId: string
  readonly email: string
  readonly name: string | null
  /** One or two letters for the round picture. */
  readonly initials: string
  /** The name, else the email. */
  readonly label: string
}

/** Why nobody is signed in, when there is something to say. */
export type SignedOutNotice =
  /** The session ended by itself. What the app keeps in the browser stays, closed. */
  | 'session-ended'
  /** Somebody signed this browser out from another device. What the app kept is gone. */
  | 'signed-out-elsewhere'
  /** The sign-in brought another account than the one of this browser. */
  | 'other-account'
  | 'account-suspended'
  | 'account-deleted'

export type AccountState =
  /** The first moment, and while `afterSignIn` or `onForget` runs. Show nothing. */
  | { readonly kind: 'loading' }
  | { readonly kind: 'signedOut'; readonly notice?: SignedOutNotice }
  /** Signed in, but the keys are not in this browser. Signing in again at the account page brings them. Never with `keys: 'none'`. */
  | { readonly kind: 'locked'; readonly profile: AccountProfile }
  | { readonly kind: 'signedIn'; readonly profile: AccountProfile }

export interface AccountStanding {
  /** Payment is missing: reading works, writing does not. */
  readonly frozen: boolean
  /** The account is being deleted and is gone on this day (ISO date and time). It can be stopped until then. */
  readonly deletedAfter: string | null
}

// ── The keys ───────────────────────────────────────────────────────────

/**
 * The keys of the app. Each call gives a fresh copy of 32 bytes: fill it with zeros when the app has handed it on. Never store or log one.
 * Throws `AccountLockedError` in every state but `signedIn` (also inside `afterSignIn` they work already).
 */
export interface AccountKeys {
  /** From which the app derives its own keys: the same as in its apps on a phone or computer. */
  productKey(): Uint8Array
  /** The key that seals the records of the app. */
  recordsKey(): Uint8Array
  /**
   * The key that opens the files of Drive, for as long as `use` runs; it is wiped when that promise ends. Only with
   * `keys: 'own-and-drive'`, else it throws. It is the key of the whole account: give it to the functions that open or close a file and to
   * nothing else, never to another worker or tab, and never keep it.
   */
  withDriveKey<T>(use: (key: Uint8Array) => Promise<T>): Promise<T>
}

/** How long the keys stay in the browser after the app was used last, in minutes. 0: a refresh or a new tab asks to sign in. */
export type StayUnlocked = 0 | 15 | 30 | 60

// ── Requests ───────────────────────────────────────────────────────────

export interface RequestOptions {
  signal?: AbortSignal
  /** Default 60,000. */
  timeoutMs?: number
  /** Default 32 MiB. A larger answer rejects, before it is in memory whole. */
  maxAnswerBytes?: number
}

export interface RawAnswer {
  status: number
  /** Names in lower case. */
  headers: Record<string, string>
  body: Uint8Array
}

/** This browser in the register of installed apps. */
export interface Install {
  /** The id that what the app hangs on this browser hangs on. Another one than last time: what hung on the old one is gone. */
  readonly deviceId: string
  readonly name: string
}

export interface AccountSignal {
  /** `records.changed`, `products.changed`, `devices.changed`, `device.signed_out`, `wake`, and what a product adds. */
  readonly type: string
  readonly product?: string
  readonly revision?: number
  readonly deviceId?: string
  /** All of it, for the signals of one product. Ids and numbers only. */
  readonly data: Readonly<Record<string, unknown>>
  /** After fetching for a `wake`. Does nothing for the others. */
  acknowledge(): void
}

export interface SignalOptions {
  /** At most six. Default: the app itself. */
  products?: readonly string[]
  /** From `install()`. Only with it a `wake` arrives. */
  deviceId?: string
}

// ── Questions to the person ────────────────────────────────────────────

export interface ConfirmQuestion {
  /** "Delete this vault?" */
  title: string
  text?: string
  /** The word on the button. Default "Confirm". */
  action?: string
  /** A red button, for what cannot be undone. */
  danger?: boolean
}

export interface OldMasterKeyQuestion {
  title: string
  /** Why the earlier 12 words are needed. */
  text: string
  /**
   * Try the keys that these words give. `false`: they open nothing, the sheet says so and stays. The keys work only while this runs.
   * It may be called more than once.
   */
  onKey: (keys: Pick<AccountKeys, 'productKey' | 'recordsKey'>) => Promise<boolean>
}

// ── Signing in ─────────────────────────────────────────────────────────

/** Why a sign-in stopped. `lost`: this tab knows nothing of it any more (the address was opened in another browser, or twice). */
export type SignInEnd = 'denied' | 'wrong-code' | 'product-off' | 'expired' | 'failed' | 'lost' | 'other-account' | 'offline'

export type SignInResult = { readonly kind: 'done' } | { readonly kind: 'ended'; readonly reason: SignInEnd }

/** Signing in by a phone or computer that is signed in. */
export interface AnotherDevice {
  /** For the QR code. Never in a log. */
  readonly qrText: string
  /** The same to type over, in groups of four. */
  readonly code: string
  /** The address to type it at. */
  readonly address: string
  readonly expiresInSeconds: number
  /** Resolves once. After `done` the state of the client has changed already. */
  readonly result: Promise<SignInResult>
}

// ── The pages ──────────────────────────────────────────────────────────

/** The names are those of the kits for phones and computers. */
export type AccountPageName =
  | 'home'
  | 'sign-in-and-security'
  | 'password'
  | 'email'
  | 'two-factor'
  | 'passkeys'
  | 'devices'
  | 'approve-sign-in'
  | 'app-lock'
  | 'plan'
  | 'export'
  | 'delete-account'

/**
 * Pages that change what the master key protects: they need it, and only Drive and the account page have it. Elsewhere the package opens
 * them at the account page, in a new tab.
 */
export const PAGES_AT_THE_ACCOUNT_PAGE = ['password', 'email', 'approve-sign-in'] as const satisfies readonly AccountPageName[]

/**
 * How Drive and the account page give the master key to the pages that need it. Null: the person stopped. The bytes are wiped when `use` ends.
 */
export interface MasterKeySource {
  withMasterKey<T>(title: string, use: (key: Uint8Array) => Promise<T>): Promise<T | null>
}

// ── The client ─────────────────────────────────────────────────────────

export interface AccountOptions {
  product: Product
  server: AccountServer
  /** Loads core. Called when it is first needed, once; again after it failed. */
  core: () => Promise<AccountCore>
  /** Only Drive and the account page. */
  masterKey?: MasterKeySource
}

/** The account in one tab. Made once with `createAccount`, before React. */
export interface AccountClient {
  readonly product: Product
  readonly server: Required<AccountServer>
  /** From the options; null in every app but Drive and the account page. */
  readonly masterKey: MasterKeySource | null

  readonly state: AccountState
  readonly standing: AccountStanding
  /** Called after each change of `state`, `standing`, `stayUnlocked` or `lastSignIn`. In a component use `useAccount`. */
  subscribe(listener: () => void): () => void
  /** Looks again who is signed in. Also happens by itself, see "Tabs" in the README. */
  refresh(): Promise<void>

  readonly keys: AccountKeys
  readonly stayUnlocked: StayUnlocked
  setStayUnlocked(minutes: StayUnlocked): Promise<void>
  /** Takes the keys out of this browser, in every tab of the app. The session stays. */
  lock(): Promise<void>

  /** Goes to the account page in this tab and comes back at `next` (a path of the app; default: where the person is). Rejects when it could not start. */
  signIn(options?: { next?: string }): Promise<void>
  signInWithAnotherDevice(signal: AbortSignal): Promise<AnotherDevice>
  /** Why the last sign-in ended without a session, until the next one starts. */
  readonly lastSignIn: SignInEnd | null
  /**
   * `beforeSignOut`, then the session ends for every Beebeeb app in this browser, then `onForget`. `false`: the person stopped it. Without
   * a connection it rejects and nothing has changed.
   */
  signOut(): Promise<boolean>

  /** As `fetch`, to our server, on the session of this account. `path` starts with /api/v1. */
  fetch(path: string, init?: RequestInit): Promise<Response>
  /** Sends and reads JSON. Throws `ApiError` of `@beebeeb/shared` for every status from 400. 204 gives undefined. */
  json<T>(path: string, init?: { method?: string; body?: unknown; headers?: Record<string, string>; signal?: AbortSignal }): Promise<T>
  /** One request in bytes, for a core module. Every status resolves; it rejects when there is no answer, too late or too large. */
  request(method: string, path: string, headers: Record<string, string>, body: Uint8Array | null, options?: RequestOptions): Promise<RawAnswer>
  /** `wss://…/api/v1/live`, for a module that opens the socket itself. */
  readonly liveUrl: string
  /** For an answer 401 that did not come through this client. */
  sessionRefused(): void

  /** Registers this browser for the app, or brings it up to date. One call at each start of an app that needs it. */
  install(): Promise<Install>
  /** Tells that something changed, never what. Returns the function that stops it. */
  signals(onSignal: (signal: AccountSignal) => void, options?: SignalOptions): () => void

  /** Asks the password (and proves it without sending it). A token for the `X-Confirm-Token` of one request, or null when the person stopped. */
  confirm(question: ConfirmQuestion): Promise<string | null>
  /** Asks the 12 words from before a recovery. True when `onKey` was. */
  askOldMasterKey(question: OldMasterKeyQuestion): Promise<boolean>

  /** The address of a page at the account page. */
  accountPageUrl(page?: AccountPageName): string
}

// ── The components ─────────────────────────────────────────────────────

export interface AccountGateProps {
  account: AccountClient
  /** What stands there while the state is `loading`, after 300 ms. Default: the mark of the app. */
  loading?: ReactNode
  /** Nobody is signed in and there is nothing to say: go to the account page at once instead of showing the sign-in screen. */
  straightToSignIn?: boolean
  children: ReactNode
}

export interface AccountPageProps {
  account: AccountClient
  page: AccountPageName
  /** A row or a "Back" inside the page was used. The app changes `page`, in its address too. */
  onPage: (page: AccountPageName) => void
}

export interface AccountRowProps {
  account: AccountClient
  onClick: () => void
  /** Only the round picture, for a narrow side bar. */
  compact?: boolean
}

export interface AccountBannerProps {
  account: AccountClient
  onPage: (page: AccountPageName) => void
}

/** The keys are asked for while the app is locked, or a kind of key that `product.keys` does not name. */
export class AccountLockedError extends Error {
  constructor(message = 'locked') {
    super(message)
    this.name = 'AccountLockedError'
  }
}
