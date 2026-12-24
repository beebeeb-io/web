// The server's switch for the one sign-in, read once per page load.
// The API's public discovery document says whether the switch is on (authorization_endpoint,
// authorization_code, account:session). Nothing else on the API says so without a session, and
// the web app itself is built the same either way. While checking, or when anything fails, the
// page stays as it was before the switch: the old password and two-step sign-in.
import { useSyncExternalStore } from 'react'

export type SignInSwitch = 'checking' | 'on' | 'off'

let switchState: SignInSwitch = 'checking'
let switchStarted: Promise<void> | null = null
const switchListeners = new Set<() => void>()

function setSwitchState(next: SignInSwitch): void {
  switchState = next
  for (const l of switchListeners) l()
}

function startSwitchCheck(): void {
  if (switchStarted) return
  const base = (import.meta.env.VITE_API_URL as string | undefined) || 'https://api.beebeeb.io'
  if (typeof fetch !== 'function') {
    setSwitchState('off')
    switchStarted = Promise.resolve()
    return
  }
  switchStarted = fetch(`${base}/.well-known/oauth-authorization-server`, {
    headers: { Accept: 'application/json' },
    credentials: 'omit',
    cache: 'no-store',
  })
    .then(async (res) => {
      if (!res.ok) return 'off' as const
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
      return on ? ('on' as const) : ('off' as const)
    })
    .catch(() => 'off' as const)
    .then(setSwitchState)
}

function subscribeSwitch(cb: () => void): () => void {
  switchListeners.add(cb)
  startSwitchCheck()
  return () => {
    switchListeners.delete(cb)
  }
}

function switchSnapshot(): SignInSwitch {
  return switchState
}

/** 'on' only when the server's switch answered; otherwise (checking, off, no network) 'off'. */
export function useSignInSwitch(): SignInSwitch {
  return useSyncExternalStore(subscribeSwitch, switchSnapshot, () => 'off')
}

/** The switch as last read, for code outside a component (routes, interceptors). */
export function signInSwitchState(): SignInSwitch {
  return switchState
}

/** Begin the one check early, when the page starts. */
export function startSignInSwitchCheck(): void {
  startSwitchCheck()
}
