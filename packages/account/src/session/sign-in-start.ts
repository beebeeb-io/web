// The two ways to start a sign-in: the trip to the account page in this tab, and another device that approves.
import { ApiError } from '@beebeeb/shared'
import type { AccountCore } from '../core'
import type { AnotherDevice, SignInResult } from '../types'
import type { Http, Inside, TripResult } from './inner'
import { beginAnotherDevice, beginTrip, groupCode, validNext } from './trip'

/** Core is loaded once, and asked again after it failed. */
export function loadOnce(load: () => Promise<AccountCore>): () => Promise<AccountCore> {
  let loading: Promise<AccountCore> | null = null
  return () => {
    if (!loading) {
      loading = Promise.resolve().then(load)
      loading.catch(() => (loading = null))
    }
    return loading
  }
}

export interface SignInDeps {
  inside: Inside
  http: Http
  clearLast(): void
  adopt(result: TripResult): Promise<SignInResult>
}

const startError = (e: unknown) => (e instanceof ApiError ? e : new ApiError('Sign-in could not start.', 0))
/** Never `/signin` itself: that address is only the way back from the account page. */
const here = () =>
  typeof location !== 'undefined' && location.pathname !== '/signin' ? `${location.pathname}${location.search}${location.hash}` : '/'

export function createSignIn({ inside, http, clearLast, adopt }: SignInDeps) {
  async function signIn(opts?: { next?: string }): Promise<void> {
    clearLast()
    let url: string
    try { url = await beginTrip(inside, validNext(opts?.next ?? here()) ?? '/', http) }
    catch (e) { throw startError(e) }
    if (typeof location === 'undefined') throw new ApiError('Sign-in needs a browser page.', 0)
    location.assign(url)
  }
  async function signInWithAnotherDevice(signal: AbortSignal): Promise<AnotherDevice> {
    clearLast()
    let trip: Awaited<ReturnType<typeof beginAnotherDevice>>
    try { trip = await beginAnotherDevice(inside, http, signal) }
    catch (e) { throw startError(e) }
    return {
      qrText: trip.shown.qrText,
      code: groupCode(trip.shown.typedCode),
      address: trip.shown.verificationUri,
      expiresInSeconds: Math.max(1, Math.round(trip.shown.expiresIn)),
      // The person went back: nothing went wrong, so nothing is said.
      result: trip.result.then((r) => (signal.aborted && r.kind === 'ended' ? r : adopt(r))),
    }
  }
  return { signIn, signInWithAnotherDevice }
}
