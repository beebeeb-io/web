// The server's switch for the one sign-in, read once per page load. A page starts from 'on' when that was
// the last answer in this browser, and the answer of this page load replaces it.
// The API's public discovery document says whether the switch is on (authorization_endpoint,
// authorization_code, account:session). Nothing else on the API says so without a session, and
// the web app itself is built the same either way. While checking, or when anything fails, the
// page stays as it was before the switch: the old password and two-step sign-in.
import { useSyncExternalStore } from 'react'

export type SignInSwitch = 'checking' | 'on' | 'off'

/** The server's last 'on' is kept for the next page load. It is public, and the same for everybody. */
const LAST_ON_KEY = 'bb_sign_in_switch'

function lastAnswerWasOn(): boolean {
  try {
    return localStorage.getItem(LAST_ON_KEY) === 'on'
  } catch {
    return false // no storage in this browser
  }
}

function keepAnswer(answer: 'on' | 'off'): void {
  try {
    if (answer === 'on') localStorage.setItem(LAST_ON_KEY, 'on')
    else localStorage.removeItem(LAST_ON_KEY)
  } catch {
    // no storage in this browser: the next page load checks first
  }
}

const startsOn = lastAnswerWasOn()
let switchState: SignInSwitch = 'checking'
let switchStarted: Promise<void> | null = null
const switchListeners = new Set<() => void>()

function setSwitchState(next: SignInSwitch): void {
  switchState = next
  for (const l of switchListeners) l()
}

/** How long one try may take, and the waits before the second and the third. */
const SWITCH_TIMEOUT_MS = 8_000
const SWITCH_WAITS_MS = [500, 1_000]

/** One try. null: no clear answer (no network, too slow, 429, 5xx), so it is worth asking again. */
async function askSwitch(url: string): Promise<'on' | 'off' | null> {
  // Not `AbortSignal.timeout`: Safari 15 does not have it.
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), SWITCH_TIMEOUT_MS)
  try {
    const res = await fetch(url, {
      headers: { Accept: 'application/json' },
      credentials: 'omit',
      cache: 'no-store',
      signal: abort.signal,
    })
    if (res.status === 429 || res.status >= 500) return null
    if (!res.ok) return 'off'
    const d = (await res.json()) as {
      authorization_endpoint?: unknown
      grant_types_supported?: unknown
      scopes_supported?: unknown
    }
    const grants = Array.isArray(d.grant_types_supported) ? d.grant_types_supported : []
    const scopes = Array.isArray(d.scopes_supported) ? d.scopes_supported : []
    const on =
      typeof d.authorization_endpoint === 'string' &&
      d.authorization_endpoint.length > 0 &&
      grants.includes('authorization_code') &&
      scopes.includes('account:session')
    return on ? 'on' : 'off'
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

function startSwitchCheck(): void {
  if (switchStarted) return
  const base = (import.meta.env.VITE_API_URL as string | undefined) || 'https://api.beebeeb.io'
  if (typeof fetch !== 'function') {
    setSwitchState('off')
    switchStarted = Promise.resolve()
    return
  }
  const url = `${base}/.well-known/oauth-authorization-server`
  switchStarted = (async () => {
    let answer = await askSwitch(url)
    for (const wait of SWITCH_WAITS_MS) {
      if (answer !== null) break
      await new Promise((resolve) => setTimeout(resolve, wait))
      answer = await askSwitch(url)
    }
    if (answer) keepAnswer(answer)
    setSwitchState(answer ?? 'off')
  })()
}

function subscribeSwitch(cb: () => void): () => void {
  switchListeners.add(cb)
  startSwitchCheck()
  return () => {
    switchListeners.delete(cb)
  }
}

function switchSnapshot(): SignInSwitch {
  return switchState === 'checking' && startsOn ? 'on' : switchState
}

/** What the page shows. While checking, that is 'on' when the last page load ended with it. */
export function useSignInSwitch(): SignInSwitch {
  return useSyncExternalStore(subscribeSwitch, switchSnapshot, () => 'off')
}

/** The switch as this page load read it, for code outside a component (routes, interceptors). */
export function signInSwitchState(): SignInSwitch {
  return switchState
}

/** Begin the one check early, when the page starts. */
export function startSignInSwitchCheck(): void {
  startSwitchCheck()
}
