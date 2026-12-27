// The client of one app in one tab: the state, the trip back from the account page, the keys in this browser, the tabs and what an
// answer of the server does. Never log a code, an address of a trip, a token or a key.
import { createSheets } from '../gate/sheets'
import type { ForgetReason, Product } from '../product'
import {
  AccountLockedError, type AccountClient, type AccountOptions, type AccountProfile,
  type AccountStanding, type AccountState, type ConfirmQuestion, type OldMasterKeyQuestion, type SignInEnd,
  type SignInResult, type StayUnlocked,
} from '../types'
import { createHttp } from './http'
import type { Http, Inside, KeyHolder, Live, Installs, Refusal, TripResult } from './inner'
import { createInstalls } from './install'
import { accountKeys, createKeyStore, type StoredKeyHolder } from './keys'
import { createLive } from './live'
import { accountPageUrl, serverOf } from './places'
import { createSignIn, loadOnce } from './sign-in-start'
import { endSession } from './sign-out'
import { createStanding } from './standing'
import { createTabs, type TabMessage } from './tabs'
import { finishTrip, peekNext } from './trip'
import { createWake } from './wake'
import {
  applyLoss, buildProfile, dropPending, hasSignedOutCookie, makeRefusalHandler, pendingForget, pendingReason, readMe, readName, readRaw,
  readStanding, removeRaw, runOnForget, startWhoTimers, upgradeSession, writeRaw, type LossRow, type Me,
} from './who'
const created = new Set<string>()
/** A refusal that ends the session, and its row. */
const ROW_OF = { device_revoked: 'device_revoked', account_suspended: 'suspended', account_deleted: 'deleted' } as const satisfies Partial<Record<Refusal, LossRow>>
const rowOf = (why: Refusal): LossRow => (why === 'unauthorized' || why === 'account_mismatch' ? 'unauthorized' : ROW_OF[why])
export function createAccount(options: AccountOptions): AccountClient {
  const product: Product = options.product
  if (created.has(product.id)) throw new Error(`@beebeeb/account: a client for ${product.id} already exists`)
  created.add(product.id)
  const server = serverOf(options.server)
  const prefix = `bb-account-${product.id}-`
  const USER = `${prefix}user`
  const sheets = createSheets()
  const keyStore = createKeyStore(product.id)
  const tabs = createTabs(product.id)
  const withDrive = product.keys === 'own-and-drive'
  const forgetPlace = {
    forgetKey: `${prefix}forget`, userKey: USER, lockName: `${prefix}forget`, run: product.onForget,
    ran: new Map<string, ForgetReason>(), read: readRaw, write: writeRaw, remove: removeRaw,
  }
  const forget = (id: string, why: ForgetReason) => runOnForget(forgetPlace, id, why)
  // `/signin?…`: clean the address before the first await and put the page where the person was.
  let returningUrl: string | null = null
  if (typeof location !== 'undefined' && location.pathname === '/signin') {
    returningUrl = location.href
    try { history.replaceState(history.state, '', peekNext(product.id) ?? '/') } catch { /* stays */ }
  }
  const all = new Set<() => void>()
  const stateOnly = new Set<() => void>()
  const notify = () => all.forEach((l) => l())
  let state: AccountState = { kind: 'loading' }
  let stay: StayUnlocked = keyStore.readStay()
  let lastSignIn: SignInEnd | null = null
  let currentUserId: string | null = null
  let holder: StoredKeyHolder | null = null
  let afterSignInActive = false
  let afterSignInPending = false
  let afterSignInFailed = false
  let pendingProfile: AccountProfile | null = null
  // The accounts that `onForget` still had to clear when this start began.
  let startPending: string[] = []
  // Who the notice `other-account` is about.
  let otherId: string | null = null
  // How often a session ended, and how often the keys were locked away: a run that began before does not go on over it.
  let ended = 0, taken = 0
  const idOf = (s: AccountState): string | null => (s.kind === 'signedIn' || s.kind === 'locked' ? s.profile.userId : null)
  const setState = (next: AccountState) => {
    if (next === state) return
    const was = state
    state = next
    if (idOf(was) !== null && (idOf(was) !== idOf(next) || (was.kind === 'signedIn' && next.kind !== 'signedIn'))) sheets.end()
    stateOnly.forEach((l) => l()); notify()
  }
  const setLast = (v: SignInEnd | null) => { if (v !== lastSignIn) { lastSignIn = v; notify() } }
  const dropOther = (now: string | null) => { if (lastSignIn === 'other-account' && otherId !== now) setLast(null) }
  const setAfterSignInFailed = (v: boolean) => { if (v !== afterSignInFailed) { afterSignInFailed = v; notify() } }
  const closeHolder = () => {
    if (holder) { try { holder.close() } catch { /* closed */ } }
    holder = null; afterSignInPending = false; pendingProfile = null; setAfterSignInFailed(false)
  }
  /** The keys go from this tab. An opening that was under way ends as `locked`: it sees that `pendingProfile` is no longer its own. */
  const toLocked = () => {
    const profile = state.kind === 'signedIn' ? state.profile : state.kind === 'loading' ? pendingProfile : null
    taken += 1; closeHolder()
    if (profile) setState({ kind: 'locked', profile })
  }
  /** `onForget` that failed before this start, never for who is signed in: that one stays on the list until it opens the app (`claim`). */
  async function flushStartPending(signedInId: string | null): Promise<void> {
    const ids = startPending; startPending = []
    for (const id of ids) {
      if (id === signedInId || !pendingForget(forgetPlace).includes(id)) continue
      setState({ kind: 'loading' }); await forget(id, pendingReason(forgetPlace, id) ?? 'signed-out-here')
    }
  }
  let http: Http
  let live: Live
  let installs: Installs
  const loadCore = loadOnce(options.core)
  const inside: Inside = {
    product, server, core: loadCore,
    userId: () =>
      state.kind === 'signedIn' || state.kind === 'locked' ? state.profile.userId : state.kind === 'loading' ? currentUserId : null,
    // A call inside `afterSignIn` does not wait: the queue may be waiting for that very `afterSignIn`.
    refused: (why) => { const done = handleRefused(why); return afterSignInActive ? Promise.resolve() : done },
    onState: (l) => { stateOnly.add(l); return () => void stateOnly.delete(l) },
  }
  const standing = createStanding((path, init) => http.bare(path, init, null), inside.userId, notify)
  const persistKeys = async () => {
    if (product.keys === 'none' || !holder) return
    if (stay === 0) await keyStore.clear(); else await keyStore.save(holder, holder.userId)
  }
  async function restoreKeys(userId: string): Promise<StoredKeyHolder | null> {
    if (product.keys === 'none') return null
    try { return await keyStore.restore(await loadCore(), product.id, userId, withDrive) } catch { return null }
  }
  /** The app is of this account from here on: what an earlier one kept goes first, unless the app keeps each account apart (`keepsEarlier`). */
  async function claim(userId: string): Promise<void> {
    await flushStartPending(userId)
    const prior = readRaw(USER)
    if (prior && prior !== userId) {
      tabs.post('signed-in') // the other tabs look who is signed in, and let go of the earlier account
      if (!product.keepsEarlier) await forget(prior, 'another-account')
      await keyStore.clear()
    }
    writeRaw(USER, userId)
    dropPending(forgetPlace, userId)
  }
  /** From the keys in `holder` to an open app. False when it did not open; the state is right then. */
  async function openApp(profile: AccountProfile, fromStore: boolean): Promise<boolean> {
    const { userId, email } = profile
    pendingProfile = profile
    setState({ kind: 'loading' })
    await claim(userId)
    if (pendingProfile !== profile) return false
    if (product.afterSignIn) {
      afterSignInActive = true
      let ok = true
      try { await product.afterSignIn({ userId, email }) } catch { ok = false } finally { afterSignInActive = false }
      if (pendingProfile !== profile) {
        // It may have written after `onForget` had run: `user` is gone then, or it is another account.
        const back = idOf(state) === userId || pendingProfile?.userId === userId
        if (!back && (readRaw(USER) !== userId || hasSignedOutCookie())) await forget(userId, forgetPlace.ran.get(userId) ?? 'signed-out-in-another-app')
        return false
      }
      afterSignInPending = !ok; setAfterSignInFailed(!ok)
      if (!ok) return false
    }
    if (fromStore) keyStore.touch(); else await persistKeys()
    if (pendingProfile !== profile) return false
    pendingProfile = null
    setState({ kind: 'signedIn', profile })
    standing.look(userId)
    return true
  }
  /** The name and the standing of an account; without an answer what was known of it stays. */
  async function readAbout(me: Me): Promise<{ profile: AccountProfile; standing: AccountStanding }> {
    const name = (state.kind === 'signedIn' || state.kind === 'locked') && state.profile.userId === me.userId ? state.profile.name : null
    const day = currentUserId === me.userId ? standing.deletedAfter : null
    const profile = buildProfile(me.userId, me.email, await readName(http, name))
    return { profile, standing: await readStanding(http, me.frozenAt, day) }
  }
  /** The state for this account: locked, or signedIn with the stored keys, or signedIn without keys. */
  async function settle(me: Me): Promise<void> {
    // It is opening, or it failed and waits for "Try again": a refused call inside `afterSignIn` never runs that again.
    const opening = () => state.kind === 'loading' && pendingProfile?.userId === me.userId
    if (opening()) return
    const round = ended
    dropOther(me.userId)
    if (holder && holder.userId !== me.userId) closeHolder()
    const about = readAbout(me)
    if (idOf(state) !== null && idOf(state) !== me.userId) { currentUserId = me.userId; setState({ kind: 'loading' }) }
    const { profile, standing: read } = await about
    if (round !== ended) return
    currentUserId = me.userId
    standing.take(me.userId, read)
    const prior = readRaw(USER)
    if (prior && prior !== me.userId) await keyStore.clear()
    await flushStartPending(me.userId)
    if (round !== ended || opening()) return
    if (state.kind === 'signedIn' && idOf(state) === me.userId && (product.keys === 'none' || holder?.userId === me.userId)) {
      if (standing.unpaid) standing.look(me.userId)
      return setState({ kind: 'signedIn', profile })
    }
    let fromStore = false
    if (product.keys !== 'none') {
      if (holder?.userId !== me.userId) {
        const before = taken
        const kept = await restoreKeys(me.userId)
        if (round !== ended || holder || opening()) return kept?.close()
        if (before !== taken) kept?.close()
        else { holder = kept; fromStore = kept !== null }
      }
      if (!holder) return setState({ kind: 'locked', profile })
    }
    await openApp(profile, fromStore)
  }
  function loss(row: LossRow): Promise<void> {
    const userId = currentUserId ?? readRaw(USER)
    ended += 1; currentUserId = null; dropOther(null)
    if (userId !== null) tabs.post('signed-out')
    return applyLoss(row, {
      userId,
      closeKeys: closeHolder,
      clearStored: () => keyStore.clear(),
      forget,
      dropUser: () => { if (userId !== null && readRaw(USER) === userId) removeRaw(USER) },
      loading: () => setState({ kind: 'loading' }),
      signedOut: (notice) => { if (currentUserId === null) setState( // else somebody signed in while `onForget` ran
        notice ? { kind: 'signedOut', notice } : { kind: 'signedOut' }) },
    })
  }
  const handleRefused = makeRefusalHandler({
    loss,
    check: () => readMe(http),
    settle,
    closeKeys: closeHolder,
    hadUser: () => state.kind === 'signedIn' || state.kind === 'locked' || currentUserId !== null,
    signedOutHere: () => {
      void keyStore.clear(); currentUserId = null; dropOther(null)
      if (state.kind !== 'signedOut') setState({ kind: 'signedOut' })
    },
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
    if (ans.kind === 'error') { await endNew(); return failKeys(result.keys) }
    if (ans.kind === 'ok' && ans.me.userId !== result.userId) {
      // another account: nothing changes, the new session ends
      await endNew()
      result.keys?.close()
      if (idOf(state) !== null && idOf(state) !== ans.me.userId) await settle(ans.me)
      otherId = ans.me.userId; setLast('other-account')
      return { kind: 'ended', reason: 'other-account' }
    }
    if (ans.kind === 'ok') {
      // the same account, also after every trip to the account page: only the keys were missing; the new session ends, the cookie stays
      await endNew()
      if (state.kind === 'signedIn' && state.profile.userId === result.userId) { result.keys?.close(); return { kind: 'done' } }
    } else {
      // nobody, or a session that was ended: this one becomes the cookie of every Beebeeb web app here
      if (ans.kind === 'refused') await loss(rowOf(ans.why))
      let upgraded = false
      try {
        upgraded = (await http.bare('/api/v1/auth/upgrade-session', { method: 'POST', body: '{}', credentials: 'include' }, result.token)).ok
      } catch { /* no answer */ }
      if (!upgraded) { await endNew(); return failKeys(result.keys) }
    }
    const round = ended
    const meNow = await readMe(http)
    if (meNow.kind !== 'ok' || meNow.me.userId !== result.userId) { await endNew(); return failKeys(result.keys) }
    if (product.keys !== 'none' && !result.keys) return failKeys(null)
    const about = await readAbout(meNow.me)
    if (round !== ended) { result.keys?.close(); return { kind: 'done' } }
    closeHolder(); if (product.keys === 'none') result.keys?.close(); else holder = result.keys
    currentUserId = result.userId
    standing.take(result.userId, about.standing)
    if (await openApp(about.profile, false)) { setLast(null); tabs.post('signed-in') }
    return { kind: 'done' }
  }
  async function refreshCore(): Promise<void> {
    const round = ended
    const ans = await readMe(http)
    if (ans.kind === 'error' || round !== ended) return
    if (ans.kind === 'refused') return handleRefused(ans.why)
    if (ans.kind === 'none') {
      dropOther(null)
      if (idOf(state) !== null || currentUserId !== null) return handleRefused('unauthorized')
      closeHolder(); void keyStore.clear()
      if (hasSignedOutCookie() && (state.kind === 'loading' || readRaw(USER) !== null)) {
        await flushStartPending(readRaw(USER)) // the last one is cleared by the row itself
        return loss('signed_out_cookie')
      }
      await flushStartPending(null)
      if (state.kind !== 'loading') return
      const last = readRaw(USER)
      return setState(last !== null && !pendingForget(forgetPlace).includes(last) ? { kind: 'signedOut', notice: 'session-ended' } : { kind: 'signedOut' })
    }
    if (afterSignInPending && pendingProfile) {
      if (pendingProfile.userId === ans.me.userId) {
        if (await openApp(pendingProfile, false)) { setLast(null); tabs.post('signed-in') }
        return
      }
      closeHolder()
    }
    await settle(ans.me)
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
  const wake = createWake({
    waiting: () => state.kind === 'loading' && !afterSignInFailed,
    ask: async () => {
      await refresh().catch(() => undefined)
      if (idOf(state) !== null) await upgradeSession(http)
    },
    used: () => { if (state.kind === 'signedIn' && product.keys !== 'none' && stay > 0) keyStore.touch() },
    stayKey: keyStore.stayKeyName, stayChanged: () => handleTab('stay'),
  })
  async function start(): Promise<void> {
    startPending = pendingForget(forgetPlace)
    try {
      let byTrip = false
      if (returningUrl !== null) {
        const url = returningUrl
        returningUrl = null
        const back = await finishTrip(inside, url, http).catch((): TripResult => ({ kind: 'ended', reason: 'failed' }))
        byTrip = (await adoptTrip(back)).kind === 'done'
      }
      if (!byTrip) await refreshCore()
      if (state.kind === 'loading' && lastSignIn !== null && !afterSignInFailed) setState({ kind: 'signedOut' }) // the gate says why
      if (idOf(state) !== null) await upgradeSession(http)
    } finally {
      wake.listen()
      startWhoTimers(http, () => refresh())
      void keyStore.checkExpired()
      wake.askAgain()
    }
  }
  function handleTab(type: TabMessage): void {
    if (type === 'locked') {
      if (product.keys !== 'none') { keyStore.invalidate(); toLocked() }
    } else if (type === 'signed-out') {
      ended += 1; keyStore.invalidate(); closeHolder(); currentUserId = null; dropOther(null)
      if (state.kind !== 'signedOut') setState({ kind: 'signedOut' })
    } else if (type === 'signed-in') void refresh()
    else { stay = keyStore.readStay(); void keyStore.checkExpired(); notify() }
  }
  const signOut = () => endSession({
    http, before: product.beforeSignOut, meant: inside.userId, refused: handleRefused,
    async gone(uid) {
      const last = readRaw(USER)
      ended += 1
      closeHolder(); currentUserId = null
      if (uid) setState({ kind: 'loading' }) // the app lets go of its store before it is cleared
      await keyStore.clear()
      tabs.post('signed-out')
      if (last === null || last === uid) installs.forget()
      if (uid) await forget(uid, 'signed-out-here')
      setLast(null); if (currentUserId === null) setState({ kind: 'signedOut' })
    },
  })
  async function lock(): Promise<void> {
    if (product.keys === 'none') return
    toLocked(); await keyStore.clear()
    tabs.post('locked')
  }
  async function setStayUnlocked(minutes: StayUnlocked): Promise<void> {
    if (minutes !== 0 && minutes !== 15 && minutes !== 30 && minutes !== 60) throw new RangeError('stayUnlocked')
    stay = minutes; keyStore.writeStay(minutes)
    if (minutes === 0) await keyStore.clear()
    else if (holder && state.kind === 'signedIn') await keyStore.save(holder, holder.userId)
    else await keyStore.checkExpired()
    tabs.post('stay'); notify()
  }
  function openKeys(): KeyHolder {
    if (!holder || (state.kind !== 'signedIn' && !afterSignInActive)) throw new AccountLockedError()
    return holder
  }
  http = createHttp(inside)
  live = createLive(inside, http)
  installs = createInstalls(inside, http)
  const { signIn, signInWithAnotherDevice } = createSignIn({ inside, http, clearLast: () => setLast(null), adopt: adoptTrip })
  const keys = accountKeys(product.keys, openKeys)
  const client: AccountClient = {
    product, server, refresh, keys, setStayUnlocked, lock, signIn, signInWithAnotherDevice, signOut,
    accountPageUrl: (page) => accountPageUrl(server, page),
    get state() { return state }, get standing() { return standing.now }, get stayUnlocked() { return stay },
    get lastSignIn() { return lastSignIn }, get liveUrl() { return http.liveUrl },
    subscribe(listener) { all.add(listener); return () => void all.delete(listener) },
    fetch: (path, init) => http.fetch(path, init),
    json: <T,>(path: string, init?: Parameters<AccountClient['json']>[1]) => http.json<T>(path, init),
    request: (method, path, headers, body, opts) => http.request(method, path, headers, body, opts),
    sessionRefused() { void handleRefused('unauthorized') }, install: () => installs.install(),
    signals: (onSignal, opts) => live.signals(onSignal, opts),
    confirm: (question: ConfirmQuestion) => sheets.confirm(question),
    askOldMasterKey: (question: OldMasterKeyQuestion) => sheets.askOldMasterKey(question),
  }
  const retryAfterSignIn = async () => { await refresh(); if (afterSignInPending) throw new Error('not_open') }
  // The gate reaches the same queue, the core of this client, and the retry of a failed afterSignIn (`gate/opaque.ts`).
  Object.assign(client, { sheets, core: loadCore, afterSignInFailed: () => afterSignInFailed, retryAfterSignIn })
  tabs.onMessage(handleTab)
  ready = start().catch(() => undefined)
  return client
}
