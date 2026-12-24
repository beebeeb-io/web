// The client of one app in one tab: the state, the requests of the others, the trip back from the account page, the keys in this
// browser, the tabs of the app and what an answer of the server does. Never log a code, an address of a trip, a token or a key.
import { ApiError, readErrorResponse } from '@beebeeb/shared'
import type { AccountCore } from '../core'
import { createSheets, type Sheets } from '../gate/sheets'
import type { AccountServer, Product } from '../product'
import {
  AccountLockedError,
  type AccountKeys,
  type AccountClient,
  type AccountOptions,
  type AccountPageName,
  type AccountProfile,
  type AccountStanding,
  type AccountState,
  type AnotherDevice,
  type ConfirmQuestion,
  type Install,
  type OldMasterKeyQuestion,
  type SignInEnd,
  type SignInResult,
  type StayUnlocked,
} from '../types'
import { createHttp } from './http'
import type { Http, Inside, KeyHolder, Live, Installs, Refusal, TripResult } from './inner'
import { createInstalls } from './install'
import { createKeyStore, type StoredKeyHolder } from './keys'
import { createLive } from './live'
import { createTabs, type TabMessage } from './tabs'
import { beginAnotherDevice, beginTrip, finishTrip, groupCode, peekNext, validNext } from './trip'
import { buildProfile, readMe, readName, readStanding, startWhoTimers, upgradeSession, type Me } from './who'

const DEFAULT_ACCOUNT_ORIGIN = 'https://account.beebeeb.io'
const DEFAULT_SIGN_UP = 'https://app.beebeeb.io/signup'
const DEFAULT_PLAN = 'https://app.beebeeb.io/settings/billing'
const FORGET_EACH_MS = 15_000
const FORGET_TRIES = 3

const created = new Set<string>()
const sheetsByClient = new WeakMap<AccountClient, Sheets>()

/** The sheets of `confirm` and `askOldMasterKey`, for the gate that shows them (`gate/`). */
export function sheetsOf(account: AccountClient): Sheets {
  const s = sheetsByClient.get(account)
  if (!s) throw new Error('not an account client')
  return s
}

function strip(url: string): string {
  return url.replace(/\/+$/, '')
}

function ls(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}
function readRaw(key: string): string | null {
  try {
    return ls()?.getItem(key) ?? null
  } catch {
    return null
  }
}
function writeRaw(key: string, value: string): void {
  try {
    ls()?.setItem(key, value)
  } catch {
    // storage blocked: this tab only
  }
}
function removeRaw(key: string): void {
  try {
    ls()?.removeItem(key)
  } catch {
    // storage blocked
  }
}

export function createAccount(options: AccountOptions): AccountClient {
  const product: Product = options.product
  if (created.has(product.id)) throw new Error(`@beebeeb/account: a client for ${product.id} already exists`)
  created.add(product.id)

  const rawServer = options.server
  const server: Required<AccountServer> = {
    apiOrigin: strip(rawServer.apiOrigin),
    accountOrigin: strip(rawServer.accountOrigin ?? DEFAULT_ACCOUNT_ORIGIN),
    signUpUrl: rawServer.signUpUrl ?? DEFAULT_SIGN_UP,
    planUrl: rawServer.planUrl ?? DEFAULT_PLAN,
  }
  const prefix = `bb-account-${product.id}-`
  const USER = `${prefix}user`
  const FORGET = `${prefix}forget`
  const LOCK_FORGET = `${prefix}forget`
  const sheets = createSheets()
  const keyStore = createKeyStore(product.id)
  const tabs = createTabs(product.id)
  const withDrive = product.keys === 'own-and-drive'

  // `/signin?…`: clean the address before the first await and put the page where the person was.
  let returningUrl: string | null = null
  if (typeof location !== 'undefined' && location.pathname === '/signin') {
    returningUrl = location.href
    const next = peekNext(product.id)
    try {
      history.replaceState(history.state, '', next ?? location.pathname)
    } catch {
      // the address stays as it is
    }
  }

  const all = new Set<() => void>()
  const stateOnly = new Set<() => void>()
  const notify = () => all.forEach((l) => l())
  let state: AccountState = { kind: 'loading' }
  let standing: AccountStanding = { frozen: false, deletedAfter: null }
  let stay: StayUnlocked = keyStore.readStay()
  let lastSignIn: SignInEnd | null = null
  let currentUserId: string | null = null
  let holder: StoredKeyHolder | null = null
  let afterSignInActive = false
  let afterSignInPending = false
  let pendingProfile: AccountProfile | null = null

  function setState(next: AccountState): void {
    if (next === state) return
    state = next
    stateOnly.forEach((l) => l())
    notify()
  }
  function setStanding(next: AccountStanding): void {
    if (standing.frozen === next.frozen && standing.deletedAfter === next.deletedAfter) return
    standing = next
    notify()
  }
  function setLastSignIn(v: SignInEnd | null): void {
    if (lastSignIn === v) return
    lastSignIn = v
    notify()
  }
  function closeHolder(): void {
    if (!holder) return
    try {
      holder.close()
    } catch {
      // already closed
    }
    holder = null
    afterSignInPending = false
    pendingProfile = null
  }

  let http: Http
  let live: Live
  let installs: Installs
  let corePromise: Promise<AccountCore> | null = null

  function loadCore(): Promise<AccountCore> {
    if (!corePromise) {
      corePromise = Promise.resolve().then(() => options.core())
      corePromise.catch(() => {
        corePromise = null
      })
    }
    return corePromise
  }

  const inside: Inside = {
    product,
    server,
    core: loadCore,
    userId() {
      if (state.kind === 'signedIn' || state.kind === 'locked') return state.profile.userId
      return state.kind === 'loading' ? currentUserId : null
    },
    refused(why) {
      return handleRefused(why)
    },
    onState(listener) {
      stateOnly.add(listener)
      return () => void stateOnly.delete(listener)
    },
  }

  // ── onForget ───────────────────────────────────────────────────────
  function timeout<T>(p: Promise<T>, ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      let done = false
      const t = setTimeout(() => {
        if (!done) {
          done = true
          resolve(false)
        }
      }, ms)
      p.then(
        () => {
          if (!done) {
            done = true
            clearTimeout(t)
            resolve(true)
          }
        },
        () => {
          if (!done) {
            done = true
            clearTimeout(t)
            resolve(false)
          }
        },
      )
    })
  }

  async function runOnForgetBody(userId: string): Promise<boolean> {
    const fn = product.onForget
    if (!fn) {
      removeRaw(FORGET)
      if (readRaw(USER) === userId) removeRaw(USER)
      return true
    }
    for (let i = 0; i < FORGET_TRIES; i++) {
      let ok = false
      try {
        ok = await timeout(Promise.resolve().then(() => fn(userId)), FORGET_EACH_MS)
      } catch {
        ok = false
      }
      if (ok) {
        removeRaw(FORGET)
        if (readRaw(USER) === userId) removeRaw(USER)
        return true
      }
    }
    writeRaw(FORGET, userId)
    return false
  }

  async function runOnForget(userId: string): Promise<boolean> {
    const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined
    if (locks && typeof locks.request === 'function') {
      try {
        let result: boolean | null = null
        await locks.request(LOCK_FORGET, { ifAvailable: true }, async (lock) => {
          if (!lock) return
          result = await runOnForgetBody(userId)
        })
        if (result !== null) return result
        return false
      } catch {
        return runOnForgetBody(userId)
      }
    }
    return runOnForgetBody(userId)
  }

  // ── the state from the server's answers ────────────────────────────
  async function runAfterSignIn(userId: string, email: string): Promise<boolean> {
    if (!product.afterSignIn) {
      afterSignInPending = false
      return true
    }
    afterSignInActive = true
    try {
      await product.afterSignIn({ userId, email })
      afterSignInPending = false
      return true
    } catch {
      afterSignInPending = true
      return false
    } finally {
      afterSignInActive = false
    }
  }

  async function persistKeys(): Promise<void> {
    if (product.keys === 'none' || !holder) return
    if (stay === 0) {
      await keyStore.clear()
      return
    }
    await keyStore.save(holder, holder.userId)
  }

  async function restoreKeys(userId: string): Promise<StoredKeyHolder | null> {
    if (product.keys === 'none') return null
    try {
      const core = await loadCore()
      return await keyStore.restore(core, product.id, userId, withDrive)
    } catch {
      return null
    }
  }

  /** The state for this account: locked, or signedIn with the stored keys, or signedIn without keys. */
  async function settle(me: Me, restore: boolean): Promise<void> {
    if (holder && holder.userId !== me.userId) closeHolder()
    const name = await readName(http)
    const profile = buildProfile(me.userId, me.email, name)
    setStanding(await readStanding(http, me.frozenAt))
    currentUserId = me.userId

    if (state.kind === 'signedIn' && state.profile.userId === me.userId) {
      if (product.keys === 'none' || holder?.userId === me.userId) {
        setState({ kind: 'signedIn', profile })
        return
      }
    }
    if (state.kind === 'locked' && state.profile.userId === me.userId && product.keys === 'none') {
      setState({ kind: 'signedIn', profile })
      return
    }
    if (product.keys === 'none') {
      if (await runAfterSignIn(me.userId, me.email)) setState({ kind: 'signedIn', profile })
      else {
        pendingProfile = profile
        setState({ kind: 'loading' })
      }
      return
    }
    let keys = holder && holder.userId === me.userId ? holder : null
    if (!keys && restore) keys = await restoreKeys(me.userId)
    if (keys) {
      holder = keys
      pendingProfile = profile
      if (await runAfterSignIn(me.userId, me.email)) {
        await persistKeys()
        setState({ kind: 'signedIn', profile })
      } else {
        setState({ kind: 'loading' })
      }
      return
    }
    setState({ kind: 'locked', profile })
  }

  function hasSignedOutCookie(): boolean {
    try {
      return typeof document !== 'undefined' && document.cookie.split(/;\s*/).includes('bb_signed_out=1')
    } catch {
      return false
    }
  }

  /** The rows of "What an answer of the server does" for a session that is gone or refused. */
  async function applyRow(
    kind: 'device_revoked' | 'signed_out_cookie' | 'unauthorized' | 'suspended' | 'deleted' | 'mismatch',
    userId: string | null,
  ): Promise<void> {
    const id = userId ?? currentUserId ?? readRaw(USER)
    if (kind === 'suspended') {
      closeHolder()
      currentUserId = null
      setState({ kind: 'signedOut', notice: 'account-suspended' })
      tabs.post('signed-out')
      return
    }
    if (kind === 'mismatch') {
      closeHolder()
      return
    }
    if (kind === 'unauthorized') {
      closeHolder()
      currentUserId = null
      if (id === null) {
        setState({ kind: 'signedOut' })
      } else {
        setState({ kind: 'signedOut', notice: 'session-ended' })
      }
      tabs.post('signed-out')
      return
    }
    // device_revoked, signed_out_cookie, deleted: what the app kept goes
    closeHolder()
    currentUserId = null
    if (id !== null) {
      setState({ kind: 'loading' })
      await runOnForget(id)
      const notice =
        kind === 'device_revoked'
          ? 'signed-out-elsewhere'
          : kind === 'deleted'
            ? 'account-deleted'
            : undefined
      await keyStore.clear()
      setState(notice ? { kind: 'signedOut', notice } : { kind: 'signedOut' })
    } else {
      await keyStore.clear()
      setState(kind === 'deleted' ? { kind: 'signedOut', notice: 'account-deleted' } : { kind: 'signedOut' })
    }
    removeRaw(USER)
    tabs.post('signed-out')
  }

  let refusedQueue: Promise<void> = Promise.resolve()
  function handleRefused(why: Refusal): Promise<void> {
    const run = async () => {
      if (why === 'account_suspended') return applyRow('suspended', null)
      if (why === 'account_deleted') return applyRow('deleted', null)
      if (why === 'account_mismatch') {
        closeHolder()
        const ans = await readMe(http)
        if (ans.kind === 'ok') return settle(ans.me, false)
        if (ans.kind === 'refused' && ans.why === 'account_suspended') return applyRow('suspended', null)
        if (ans.kind === 'refused' && ans.why === 'account_deleted') return applyRow('deleted', null)
        if (ans.kind === 'none') return applyRow('mismatch', null)
        return
      }
      // 401: one GET /auth/me decides before anything is cleared
      const ans = await readMe(http)
      if (ans.kind === 'ok') return settle(ans.me, true)
      if (ans.kind === 'error') return
      if (ans.kind === 'refused') {
        if (ans.why === 'account_suspended') return applyRow('suspended', null)
        if (ans.why === 'account_deleted') return applyRow('deleted', null)
        if (ans.why === 'device_revoked') return applyRow('device_revoked', null)
        if (ans.why === 'account_mismatch') {
          closeHolder()
          return
        }
        return
      }
      // none: the session is gone
      const had = state.kind === 'signedIn' || state.kind === 'locked' || currentUserId !== null
      if (why === 'device_revoked') return applyRow('device_revoked', null)
      if (hasSignedOutCookie()) return applyRow('signed_out_cookie', null)
      if (had) return applyRow('unauthorized', null)
      closeHolder()
      setState({ kind: 'signedOut' })
    }
    refusedQueue = refusedQueue.then(run, run)
    return refusedQueue
  }

  // ── the trip back, and a sign-in that ended ────────────────────────
  async function adoptTrip(result: TripResult): Promise<SignInResult> {
    if (result.kind === 'ended') {
      setLastSignIn(result.reason)
      return { kind: 'ended', reason: result.reason }
    }
    const fail = async (): Promise<SignInResult> => {
      result.keys?.close()
      setLastSignIn('failed')
      return { kind: 'ended', reason: 'failed' }
    }
    const ans = await readMe(http)
    if (ans.kind === 'error') return fail()
    if (ans.kind === 'ok' && ans.me.userId === result.userId) {
      // the same account: the new session ends, the cookie stays
      try {
        await http.bare(
          '/api/v1/auth/logout',
          { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
          result.token,
        )
      } catch {
        // the new token is not stored; it expires by itself
      }
      result.keys?.close()
      if (state.kind === 'signedIn' && state.profile.userId === result.userId) return { kind: 'done' }
      return { kind: 'done' }
    }
    if (ans.kind === 'ok') {
      // another account: nothing changes, the new session ends
      try {
        await http.bare(
          '/api/v1/auth/logout',
          { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
          result.token,
        )
      } catch {
        // expires by itself
      }
      result.keys?.close()
      setLastSignIn('other-account')
      return { kind: 'ended', reason: 'other-account' }
    }
    if (ans.kind === 'refused') {
      result.keys?.close()
      setLastSignIn('failed')
      return { kind: 'ended', reason: 'failed' }
    }
    // nobody: this session becomes the cookie of every Beebeeb web app here
    let res: Response
    try {
      res = await http.bare(
        '/api/v1/auth/upgrade-session',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
          credentials: 'include',
          cache: 'no-store',
        },
        result.token,
      )
    } catch {
      return fail()
    }
    if (!res.ok) return fail()

    const prior = readRaw(USER)
    if (prior && prior !== result.userId) {
      setState({ kind: 'loading' })
      await runOnForget(prior)
    }
    writeRaw(USER, result.userId)

    const meNow = await readMe(http)
    if (meNow.kind === 'ok' && meNow.me.userId === result.userId) {
      const name = await readName(http)
      const profile = buildProfile(result.userId, result.email, name)
      const nextStanding = await readStanding(http, meNow.me.frozenAt)
      setStanding(nextStanding)
      currentUserId = result.userId
      if (product.keys !== 'none') {
        if (!result.keys) return fail()
        closeHolder()
        holder = result.keys
      } else {
        result.keys?.close()
      }
      pendingProfile = profile
      if (await runAfterSignIn(result.userId, result.email)) {
        await persistKeys()
      } else {
        setState({ kind: 'loading' })
        return { kind: 'done' }
      }
      setState({ kind: 'signedIn', profile })
      setLastSignIn(null)
      tabs.post('signed-in')
      return { kind: 'done' }
    }
    if (product.keys === 'none') {
      const profile = buildProfile(result.userId, result.email, await readName(http))
      setStanding({ frozen: false, deletedAfter: null })
      currentUserId = result.userId
      if (await runAfterSignIn(result.userId, result.email)) {
        setState({ kind: 'signedIn', profile })
        setLastSignIn(null)
        tabs.post('signed-in')
        return { kind: 'done' }
      }
      pendingProfile = profile
      setState({ kind: 'loading' })
      return { kind: 'done' }
    }
    return fail()
  }

  // ── refresh ────────────────────────────────────────────────────────
  async function refreshCore(): Promise<void> {
    const ans = await readMe(http)
    if (ans.kind === 'error') {
      if (state.kind === 'loading' && !afterSignInPending) setState({ kind: 'signedOut' })
      return
    }
    if (ans.kind === 'refused') {
      if (ans.why === 'account_suspended') return applyRow('suspended', null)
      if (ans.why === 'account_deleted') return applyRow('deleted', null)
      if (ans.why === 'device_revoked') return applyRow('device_revoked', null)
      if (ans.why === 'account_mismatch') {
        closeHolder()
        return
      }
      return
    }
    if (ans.kind === 'none') {
      const had = state.kind === 'signedIn' || state.kind === 'locked' || currentUserId !== null
      if (!had) {
        if (state.kind === 'loading') setState({ kind: 'signedOut' })
        return
      }
      if (hasSignedOutCookie()) return applyRow('signed_out_cookie', null)
      return applyRow('unauthorized', null)
    }
    const me = ans.me
    if (afterSignInPending && pendingProfile && (holder || product.keys === 'none')) {
      if (await runAfterSignIn(me.userId, me.email)) {
        await persistKeys()
        setState({ kind: 'signedIn', profile: pendingProfile })
      }
      return
    }
    await settle(me, true)
  }

  let refreshChain: Promise<void> | null = null
  async function refresh(): Promise<void> {
    await ready
    if (refreshChain) return refreshChain
    const run = refreshCore().finally(() => {
      if (refreshChain === run) refreshChain = null
    })
    refreshChain = run
    return run
  }

  // ── the start ──────────────────────────────────────────────────────
  async function start(): Promise<void> {
    const pendingForget = readRaw(FORGET)
    if (pendingForget) {
      const ok = await runOnForget(pendingForget)
      if (!ok && readRaw(FORGET) === pendingForget) writeRaw(FORGET, pendingForget)
    }
    let signedInByTrip = false
    if (returningUrl !== null) {
      const url = returningUrl
      returningUrl = null
      const result = await finishTrip(inside, url, http)
      const outcome = await adoptTrip(result)
      if (outcome.kind === 'done') signedInByTrip = true
    }
    if (!signedInByTrip) {
      await refreshCore()
      const ans = await readMe(http)
      if (ans.kind === 'ok') await upgradeSession(http)
    }
    installListeners()
  }

  let ready: Promise<void> = Promise.resolve()

  // ── listeners of the tab ───────────────────────────────────────────
  function handleTab(type: TabMessage): void {
    if (type === 'locked') {
      if (product.keys === 'none') return
      closeHolder()
      void keyStore.clear()
      if (state.kind === 'signedIn') setState({ kind: 'locked', profile: state.profile })
      return
    }
    if (type === 'signed-out') {
      closeHolder()
      void keyStore.clear()
      currentUserId = null
      if (state.kind === 'signedIn' || state.kind === 'locked') setState({ kind: 'signedOut' })
      return
    }
    if (type === 'signed-in') {
      void refresh()
      return
    }
    stay = keyStore.readStay()
    void keyStore.checkExpired()
    notify()
  }

  function installListeners(): void {
    tabs.onMessage(handleTab)
    if (typeof window !== 'undefined') {
      const onStorage = (e: StorageEvent) => {
        if (e.key === keyStore.stayKeyName) handleTab('stay')
      }
      window.addEventListener('storage', onStorage)
      const onActivity = () => {
        if (state.kind === 'signedIn' && product.keys !== 'none' && stay > 0) keyStore.touch()
      }
      window.addEventListener('pointerdown', onActivity, { capture: true, passive: true })
      window.addEventListener('keydown', onActivity, { capture: true, passive: true })
    }
    if (typeof document !== 'undefined') {
      document.addEventListener(
        'visibilitychange',
        () => {
          if (document.visibilityState === 'hidden' && state.kind === 'signedIn' && stay > 0) keyStore.touch()
        },
        { passive: true },
      )
    }
    startWhoTimers(http, () => refresh())
    void keyStore.checkExpired()
  }

  // ── sign in and sign out ───────────────────────────────────────────
  async function signIn(opts?: { next?: string }): Promise<void> {
    const raw =
      opts?.next ??
      (typeof location !== 'undefined' ? `${location.pathname}${location.search}${location.hash}` : '/')
    const next = validNext(raw) ?? '/'
    setLastSignIn(null)
    let url: string
    try {
      url = await beginTrip(inside, next, http)
    } catch (e) {
      if (e instanceof ApiError) throw e
      throw new ApiError('Sign-in could not start.', 0)
    }
    if (typeof location === 'undefined') throw new ApiError('Sign-in needs a browser page.', 0)
    location.assign(url)
  }

  async function signInWithAnotherDevice(signal: AbortSignal): Promise<AnotherDevice> {
    setLastSignIn(null)
    let trip: Awaited<ReturnType<typeof beginAnotherDevice>>
    try {
      trip = await beginAnotherDevice(inside, http, signal)
    } catch (e) {
      if (e instanceof ApiError) throw e
      throw new ApiError('Sign-in could not start.', 0)
    }
    const result = trip.result.then((r) => adoptTrip(r))
    return {
      qrText: trip.shown.qrText,
      code: groupCode(trip.shown.typedCode),
      address: trip.shown.verificationUri,
      expiresInSeconds: Math.max(1, Math.round(trip.shown.expiresIn)),
      result,
    }
  }

  async function signOut(): Promise<boolean> {
    if (product.beforeSignOut) {
      let ok = false
      try {
        ok = await product.beforeSignOut()
      } catch {
        ok = false
      }
      if (!ok) return false
    }
    let res: Response
    try {
      res = await http.bare(
        '/api/v1/auth/logout',
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', credentials: 'include', cache: 'no-store' },
        null,
      )
    } catch {
      throw new ApiError('No connection.', 0)
    }
    if (!res.ok && res.status !== 401) {
      const err = await readErrorResponse(res)
      throw new ApiError(err.message, res.status, err.code)
    }
    const uid = currentUserId ?? (state.kind === 'signedIn' || state.kind === 'locked' ? state.profile.userId : null) ?? readRaw(USER)
    closeHolder()
    await keyStore.clear()
    installs.forget()
    if (uid) {
      setState({ kind: 'loading' })
      await runOnForget(uid)
      removeRaw(USER)
    }
    setLastSignIn(null)
    currentUserId = null
    setState({ kind: 'signedOut' })
    tabs.post('signed-out')
    return true
  }

  async function lock(): Promise<void> {
    if (product.keys === 'none') return
    closeHolder()
    await keyStore.clear()
    if (state.kind === 'signedIn') setState({ kind: 'locked', profile: state.profile })
    tabs.post('locked')
  }

  async function setStayUnlocked(minutes: StayUnlocked): Promise<void> {
    if (minutes !== 0 && minutes !== 15 && minutes !== 30 && minutes !== 60) throw new RangeError('stayUnlocked')
    stay = minutes
    try {
      keyStore.writeStay(minutes)
    } catch {
      // this tab keeps the choice
    }
    if (minutes === 0) await keyStore.clear()
    else if (holder && state.kind === 'signedIn') await keyStore.save(holder, holder.userId)
    else await keyStore.checkExpired()
    tabs.post('stay')
    notify()
  }

  function accountPageUrl(page: AccountPageName = 'home'): string {
    const base = server.accountOrigin
    switch (page) {
      case 'home':
        return `${base}/`
      case 'password':
        return `${base}/password`
      case 'email':
        return `${base}/email`
      case 'passkeys':
        return `${base}/passkeys`
      case 'approve-sign-in':
        return `${base}/device`
      case 'devices':
        return `${base}/sessions`
      default:
        return `${base}/security`
    }
  }

  function openKeys(): KeyHolder {
    if (!holder || (state.kind !== 'signedIn' && !afterSignInActive)) throw new AccountLockedError()
    return holder
  }

  http = createHttp(inside)
  live = createLive(inside, http)
  installs = createInstalls(inside, http)

  const keys: AccountKeys = {
    productKey() {
      return openKeys().productKey()
    },
    recordsKey() {
      return openKeys().recordsKey()
    },
    async withDriveKey<T>(use: (key: Uint8Array) => Promise<T>): Promise<T> {
      if (product.keys !== 'own-and-drive') throw new AccountLockedError('drive')
      const key = openKeys().driveKey()
      try {
        return await use(key)
      } finally {
        key.fill(0)
      }
    },
  }

  const client: AccountClient = {
    product,
    server,
    get state() {
      return state
    },
    get standing() {
      return standing
    },
    subscribe(listener) {
      all.add(listener)
      return () => void all.delete(listener)
    },
    refresh,
    keys,
    get stayUnlocked() {
      return stay
    },
    setStayUnlocked,
    lock,
    signIn,
    signInWithAnotherDevice,
    get lastSignIn() {
      return lastSignIn
    },
    signOut,
    fetch: (path, init) => http.fetch(path, init),
    json: <T,>(path: string, init?: Parameters<AccountClient['json']>[1]) => http.json<T>(path, init),
    request: (method, path, headers, body, opts) => http.request(method, path, headers, body, opts),
    get liveUrl() {
      return http.liveUrl
    },
    sessionRefused() {
      void handleRefused('unauthorized')
    },
    install(): Promise<Install> {
      return installs.install()
    },
    signals(onSignal, opts) {
      return live.signals(onSignal, opts)
    },
    confirm(question: ConfirmQuestion): Promise<string | null> {
      return sheets.confirm(question)
    },
    askOldMasterKey(question: OldMasterKeyQuestion): Promise<boolean> {
      return sheets.askOldMasterKey(question)
    },
    accountPageUrl,
  }

  sheetsByClient.set(client, sheets)

  ready = start().catch(() => {
    if (state.kind === 'loading') setState({ kind: 'signedOut' })
  })
  return client
}
