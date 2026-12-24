// The client of one app in one tab: the state, the trip back from the account page, the keys in this browser, the tabs and what an
// answer of the server does. Never log a code, an address of a trip, a token or a key.
import { ApiError, readErrorResponse } from '@beebeeb/shared'
import type { AccountCore } from '../core'
import { createSheets, type Sheets } from '../gate/sheets'
import type { AccountServer, Product } from '../product'
import {
  AccountLockedError, type AccountKeys, type AccountClient, type AccountOptions, type AccountPageName, type AccountProfile,
  type AccountStanding, type AccountState, type AnotherDevice, type ConfirmQuestion, type OldMasterKeyQuestion, type SignInEnd,
  type SignInResult, type StayUnlocked,
} from '../types'
import { createHttp } from './http'
import type { Http, Inside, KeyHolder, Live, Installs, TripResult } from './inner'
import { createInstalls } from './install'
import { createKeyStore, type StoredKeyHolder } from './keys'
import { createLive } from './live'
import { createTabs, type TabMessage } from './tabs'
import { beginAnotherDevice, beginTrip, finishTrip, groupCode, peekNext, validNext } from './trip'
import {
  applyLoss, buildProfile, makeRefusalHandler, readMe, readName, readRaw, readStanding, removeRaw, runOnForget, startWhoTimers,
  upgradeSession, writeRaw, type Me, type LossRow,
} from './who'
const created = new Set<string>()
const sheetsByClient = new WeakMap<AccountClient, Sheets>()
/** The sheets of `confirm` and `askOldMasterKey`, for the gate that shows them (`gate/`). */
export function sheetsOf(account: AccountClient): Sheets {
  const s = sheetsByClient.get(account)
  if (!s) throw new Error('not an account client')
  return s
}
const strip = (url: string) => url.replace(/\/+$/, '')
export function createAccount(options: AccountOptions): AccountClient {
  const product: Product = options.product
  if (created.has(product.id)) throw new Error(`@beebeeb/account: a client for ${product.id} already exists`)
  created.add(product.id)
  const raw = options.server
  const server: Required<AccountServer> = {
    apiOrigin: strip(raw.apiOrigin),
    accountOrigin: strip(raw.accountOrigin ?? 'https://account.beebeeb.io'),
    signUpUrl: raw.signUpUrl ?? 'https://app.beebeeb.io/signup',
    planUrl: raw.planUrl ?? 'https://app.beebeeb.io/settings/billing',
  }
  const prefix = `bb-account-${product.id}-`
  const USER = `${prefix}user`
  const sheets = createSheets()
  const keyStore = createKeyStore(product.id)
  const tabs = createTabs(product.id)
  const withDrive = product.keys === 'own-and-drive'
  const forgetPlace = {
    forgetKey: `${prefix}forget`, userKey: USER, lockName: `${prefix}forget`, run: product.onForget,
    read: readRaw, write: writeRaw, remove: removeRaw,
  }
  const forget = (id: string) => runOnForget(forgetPlace, id)
  // `/signin?…`: clean the address before the first await and put the page where the person was.
  let returningUrl: string | null = null
  if (typeof location !== 'undefined' && location.pathname === '/signin') {
    returningUrl = location.href
    try { history.replaceState(history.state, '', peekNext(product.id) ?? location.pathname) } catch { /* stays */ }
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
  const setState = (next: AccountState) => {
    if (next === state) return
    state = next
    stateOnly.forEach((l) => l())
    notify()
  }
  const setLast = (v: SignInEnd | null) => { if (v !== lastSignIn) { lastSignIn = v; notify() } }
  const closeHolder = () => {
    if (holder) { try { holder.close() } catch { /* closed */ } }
    holder = null; afterSignInPending = false; pendingProfile = null
  }
  let http: Http
  let live: Live
  let installs: Installs
  let corePromise: Promise<AccountCore> | null = null
  const loadCore = (): Promise<AccountCore> => {
    if (!corePromise) {
      corePromise = Promise.resolve().then(() => options.core())
      corePromise.catch(() => (corePromise = null))
    }
    return corePromise
  }
  const inside: Inside = {
    product, server, core: loadCore,
    userId: () =>
      state.kind === 'signedIn' || state.kind === 'locked' ? state.profile.userId : state.kind === 'loading' ? currentUserId : null,
    refused: (why) => handleRefused(why),
    onState: (l) => { stateOnly.add(l); return () => void stateOnly.delete(l) },
  }
  async function runAfterSignIn(userId: string, email: string): Promise<boolean> {
    if (!product.afterSignIn) { afterSignInPending = false; return true }
    afterSignInActive = true
    try { await product.afterSignIn({ userId, email }); afterSignInPending = false; return true }
    catch { afterSignInPending = true; return false }
    finally { afterSignInActive = false }
  }
  const persistKeys = async () => {
    if (product.keys === 'none' || !holder) return
    if (stay === 0) await keyStore.clear()
    else await keyStore.save(holder, holder.userId)
  }
  async function restoreKeys(userId: string): Promise<StoredKeyHolder | null> {
    if (product.keys === 'none') return null
    try { return await keyStore.restore(await loadCore(), product.id, userId, withDrive) } catch { return null }
  }
  /** The state for this account: locked, or signedIn with the stored keys, or signedIn without keys. */
  async function settle(me: Me, restore: boolean): Promise<void> {
    if (holder && holder.userId !== me.userId) closeHolder()
    const profile = buildProfile(me.userId, me.email, await readName(http))
    const nextStanding = await readStanding(http, me.frozenAt)
    if (nextStanding.frozen !== standing.frozen || nextStanding.deletedAfter !== standing.deletedAfter) { standing = nextStanding; notify() }
    currentUserId = me.userId
    if (state.kind === 'signedIn' && state.profile.userId === me.userId &&
      (product.keys === 'none' || holder?.userId === me.userId)) return setState({ kind: 'signedIn', profile })
    if (product.keys !== 'none') {
      holder = holder?.userId === me.userId ? holder : restore ? await restoreKeys(me.userId) : null
      if (!holder) return setState({ kind: 'locked', profile })
    }
    pendingProfile = profile
    setState({ kind: 'loading' })
    if (await runAfterSignIn(me.userId, me.email)) {
      await persistKeys()
      setState({ kind: 'signedIn', profile })
    }
  }
  function loss(row: LossRow): Promise<void> {
    const userId = currentUserId ?? readRaw(USER)
    currentUserId = null
    return applyLoss(row, {
      userId,
      closeKeys: () => { closeHolder(); currentUserId = null },
      clearStored: () => keyStore.clear(),
      forget,
      dropUser: () => removeRaw(USER),
      loading: () => setState({ kind: 'loading' }),
      signedOut: (notice) => { currentUserId = null; setState(notice ? { kind: 'signedOut', notice } : { kind: 'signedOut' }) },
    }).then(() => tabs.post('signed-out'))
  }
  const handleRefused = makeRefusalHandler({
    loss,
    check: () => readMe(http),
    settle,
    closeKeys: closeHolder,
    hadUser: () => state.kind === 'signedIn' || state.kind === 'locked' || currentUserId !== null,
    signedOutHere: () => { currentUserId = null; setState({ kind: 'signedOut' }) },
  })
  const failKeys = (keys: KeyHolder | null): SignInResult => {
    keys?.close(); setLast('failed'); return { kind: 'ended', reason: 'failed' }
  }
  async function adoptTrip(result: TripResult): Promise<SignInResult> {
    if (result.kind === 'ended') { setLast(result.reason); return { kind: 'ended', reason: result.reason } }
    const endNew = async () => {
      try { await http.bare('/api/v1/auth/logout', { method: 'POST', body: '{}' }, result.token) } catch { /* expires */ }
    }
    const ans = await readMe(http)
    if (ans.kind === 'error' || ans.kind === 'refused') return failKeys(result.keys)
    if (ans.kind === 'ok' && ans.me.userId === result.userId) {
      // the same account: only the keys were missing; the new session ends, the cookie stays
      await endNew()
      if (state.kind === 'signedIn' && state.profile.userId === result.userId) { result.keys?.close(); return { kind: 'done' } }
    } else if (ans.kind === 'ok') {
      // another account: nothing changes, the new session ends
      await endNew()
      result.keys?.close()
      setLast('other-account')
      return { kind: 'ended', reason: 'other-account' }
    } else {
      // nobody: this session becomes the cookie of every Beebeeb web app here
      try {
        const res = await http.bare('/api/v1/auth/upgrade-session',
          { method: 'POST', body: '{}', credentials: 'include', cache: 'no-store' }, result.token)
        if (!res.ok) return failKeys(result.keys)
      } catch { return failKeys(result.keys) }
      const prior = readRaw(USER)
      if (prior && prior !== result.userId) { setState({ kind: 'loading' }); await forget(prior) }
      writeRaw(USER, result.userId)
    }
    const meNow = await readMe(http)
    if (meNow.kind !== 'ok' || meNow.me.userId !== result.userId) return failKeys(result.keys)
    const profile = buildProfile(result.userId, result.email, await readName(http))
    standing = await readStanding(http, meNow.me.frozenAt)
    currentUserId = result.userId
    if (product.keys === 'none') result.keys?.close()
    else {
      if (!result.keys) return failKeys(null)
      closeHolder()
      holder = result.keys
    }
    pendingProfile = profile
    setState({ kind: 'loading' })
    if (!(await runAfterSignIn(result.userId, result.email))) return { kind: 'done' }
    await persistKeys()
    setState({ kind: 'signedIn', profile })
    setLast(null)
    tabs.post('signed-in')
    return { kind: 'done' }
  }
  async function refreshCore(): Promise<void> {
    const ans = await readMe(http)
    if (ans.kind === 'error') return
    if (ans.kind === 'refused') return handleRefused(ans.why)
    if (ans.kind === 'none') {
      const had = state.kind === 'signedIn' || state.kind === 'locked' || currentUserId !== null
      if (!had) { if (state.kind === 'loading') setState({ kind: 'signedOut' }); return }
      return handleRefused('unauthorized')
    }
    const me = ans.me
    if (afterSignInPending && pendingProfile) {
      if (await runAfterSignIn(me.userId, me.email)) { await persistKeys(); setState({ kind: 'signedIn', profile: pendingProfile }) }
      return
    }
    await settle(me, true)
  }
  let ready: Promise<void> = Promise.resolve()
  let refreshChain: Promise<void> | null = null
  async function refresh(): Promise<void> {
    await ready
    if (refreshChain) return refreshChain
    const run = refreshCore().finally(() => { if (refreshChain === run) refreshChain = null })
    refreshChain = run
    return run
  }
  async function start(): Promise<void> {
    const pending = readRaw(forgetPlace.forgetKey)
    if (pending) await forget(pending)
    let byTrip = false
    if (returningUrl !== null) {
      const url = returningUrl
      returningUrl = null
      byTrip = (await adoptTrip(await finishTrip(inside, url, http))).kind === 'done'
    }
    if (!byTrip) { await refreshCore(); if (state.kind === 'signedIn' || state.kind === 'locked') await upgradeSession(http) }
    installListeners()
  }
  function handleTab(type: TabMessage): void {
    if (type === 'locked') {
      if (product.keys === 'none') return
      closeHolder(); void keyStore.clear()
      if (state.kind === 'signedIn') setState({ kind: 'locked', profile: state.profile })
      return
    }
    if (type === 'signed-out') {
      closeHolder(); void keyStore.clear(); currentUserId = null
      if (state.kind === 'signedIn' || state.kind === 'locked') setState({ kind: 'signedOut' })
      return
    }
    if (type === 'signed-in') { void refresh(); return }
    stay = keyStore.readStay(); void keyStore.checkExpired(); notify()
  }
  function installListeners(): void {
    tabs.onMessage(handleTab)
    const activity = () => {
      if (state.kind === 'signedIn' && product.keys !== 'none' && stay > 0) keyStore.touch()
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('storage', (e) => { if (e.key === keyStore.stayKeyName) handleTab('stay') })
      window.addEventListener('pointerdown', activity, { capture: true, passive: true })
      window.addEventListener('keydown', activity, { capture: true, passive: true })
    }
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') activity() }, { passive: true })
    startWhoTimers(http, () => refresh())
    void keyStore.checkExpired()
  }
  async function signIn(opts?: { next?: string }): Promise<void> {
    const rawNext = opts?.next ?? (typeof location !== 'undefined' ? `${location.pathname}${location.search}${location.hash}` : '/')
    setLast(null)
    let url: string
    try { url = await beginTrip(inside, validNext(rawNext) ?? '/', http) }
    catch (e) { if (e instanceof ApiError) throw e; throw new ApiError('Sign-in could not start.', 0) }
    if (typeof location === 'undefined') throw new ApiError('Sign-in needs a browser page.', 0)
    location.assign(url)
  }
  async function signInWithAnotherDevice(signal: AbortSignal): Promise<AnotherDevice> {
    setLast(null)
    let trip: Awaited<ReturnType<typeof beginAnotherDevice>>
    try { trip = await beginAnotherDevice(inside, http, signal) }
    catch (e) { if (e instanceof ApiError) throw e; throw new ApiError('Sign-in could not start.', 0) }
    return {
      qrText: trip.shown.qrText,
      code: groupCode(trip.shown.typedCode),
      address: trip.shown.verificationUri,
      expiresInSeconds: Math.max(1, Math.round(trip.shown.expiresIn)),
      result: trip.result.then((r) => adoptTrip(r)),
    }
  }
  async function signOut(): Promise<boolean> {
    if (product.beforeSignOut) {
      let ok = false
      try { ok = await product.beforeSignOut() } catch { ok = false }
      if (!ok) return false
    }
    let res: Response
    try { res = await http.bare('/api/v1/auth/logout', { method: 'POST', body: '{}', credentials: 'include', cache: 'no-store' }, null) }
    catch { throw new ApiError('No connection.', 0) }
    if (!res.ok && res.status !== 401) { const err = await readErrorResponse(res); throw new ApiError(err.message, res.status, err.code) }
    const uid = currentUserId ?? (state.kind === 'signedIn' || state.kind === 'locked' ? state.profile.userId : null) ??
      readRaw(USER)
    closeHolder()
    currentUserId = null
    await keyStore.clear()
    installs.forget()
    if (uid) { setState({ kind: 'loading' }); await forget(uid); removeRaw(USER) }
    setLast(null); setState({ kind: 'signedOut' }); tabs.post('signed-out')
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
    keyStore.writeStay(minutes)
    if (minutes === 0) await keyStore.clear()
    else if (holder && state.kind === 'signedIn') await keyStore.save(holder, holder.userId)
    else await keyStore.checkExpired()
    tabs.post('stay'); notify()
  }
  function accountPageUrl(page: AccountPageName = 'home'): string {
    const base = server.accountOrigin
    const path = page === 'home' ? '/' : page === 'password' ? '/password' : page === 'email' ? '/email' : page === 'passkeys' ? '/passkeys'
      : page === 'approve-sign-in' ? '/device' : page === 'devices' ? '/sessions' : '/security'
    return `${base}${path}`
  }
  function openKeys(): KeyHolder {
    if (!holder || (state.kind !== 'signedIn' && !afterSignInActive)) throw new AccountLockedError()
    return holder
  }
  http = createHttp(inside)
  live = createLive(inside, http)
  installs = createInstalls(inside, http)
  const keys: AccountKeys = {
    productKey: () => openKeys().productKey(),
    recordsKey: () => openKeys().recordsKey(),
    async withDriveKey<T>(use: (key: Uint8Array) => Promise<T>): Promise<T> {
      if (product.keys !== 'own-and-drive') throw new AccountLockedError('drive')
      const key = openKeys().driveKey()
      try { return await use(key) } finally { key.fill(0) }
    },
  }
  const client: AccountClient = {
    product, server,
    get state() { return state },
    get standing() { return standing },
    subscribe(listener) { all.add(listener); return () => void all.delete(listener) },
    refresh, keys,
    get stayUnlocked() { return stay },
    setStayUnlocked, lock, signIn, signInWithAnotherDevice,
    get lastSignIn() { return lastSignIn },
    signOut,
    fetch: (path, init) => http.fetch(path, init),
    json: <T,>(path: string, init?: Parameters<AccountClient['json']>[1]) => http.json<T>(path, init),
    request: (method, path, headers, body, opts) => http.request(method, path, headers, body, opts),
    get liveUrl() { return http.liveUrl },
    sessionRefused() { void handleRefused('unauthorized') },
    install: () => installs.install(),
    signals: (onSignal, opts) => live.signals(onSignal, opts),
    confirm: (question: ConfirmQuestion) => sheets.confirm(question),
    askOldMasterKey: (question: OldMasterKeyQuestion) => sheets.askOldMasterKey(question),
    accountPageUrl,
  }
  // The gate reaches the same queue and the core of this client (`gate/opaque.ts`).
  Object.assign(client, { sheets, core: loadCore })
  sheetsByClient.set(client, sheets)
  ready = start().catch(() => undefined)
  return client
}
