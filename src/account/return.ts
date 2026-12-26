// What one visit to account.beebeeb.io remembers, in memory only, and the fixed ?return= map for /sign-in.
// A name, never a URL: anything not listed is ignored.
import { useSyncExternalStore } from 'react'

export type ReturnName = 'station' | 'drive' | 'pass'

export interface ReturnTarget {
  name: ReturnName
  /** The app's name as a person reads it. */
  label: string
  url: string
}

const TARGETS: Record<ReturnName, ReturnTarget> = {
  station: { name: 'station', label: 'Station', url: 'https://station.beebeeb.io/' },
  drive: { name: 'drive', label: 'Drive', url: 'https://app.beebeeb.io/' },
  pass: { name: 'pass', label: 'Pass', url: 'https://pass.beebeeb.io/' },
}

export function readReturn(value: string | null): ReturnTarget | null {
  if (value === null) return null
  return Object.prototype.hasOwnProperty.call(TARGETS, value) ? TARGETS[value as ReturnName] : null
}

// ── The visit ──────────────────────────────────────────────────────────
// The part after # of /authorize is the QR text of the app that sent you: it proves the request
// is real. It is taken out of the address bar at once and kept here, never in storage, until the
// request is done or the page is left. Never log it.

interface Visit {
  /** The text after #, without the #. */
  fragment: string | null
  /** A fragment was captured in this visit and stays true after it is forgotten: the request is not "incomplete" once it is done. */
  requestSeen: boolean
  /** The client that sent the visit (a ?client_id= or the request's own), e.g. "pass-ios". */
  clientId: string | null
  /** A link carried a code. It is ignored; the page says so. */
  ignoredCode: boolean
}

// The visit's client id is public (no key, code or fragment). An -ios one is kept in sessionStorage so a
// reload or a link without ?client_id= still knows it; it goes when a visit arrives with a non-ios
// client_id, or when the tab closes.
const CLIENT_KEY = 'bb-account-visit-client'
const CLIENT_RE = /^[a-z0-9-]{1,40}$/

function store(): Storage | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage
  } catch {
    return null
  }
}

function readStoredClient(): string | null {
  try {
    const v = store()?.getItem(CLIENT_KEY) ?? null
    return v && CLIENT_RE.test(v) && v.endsWith('-ios') ? v : null
  } catch {
    return null
  }
}

function writeStoredClient(id: string | null): void {
  try {
    if (id && id.endsWith('-ios')) store()?.setItem(CLIENT_KEY, id)
    else store()?.removeItem(CLIENT_KEY)
  } catch {
    // Storage blocked: the memory copy and ?client_id= still carry it.
  }
}

let visit: Visit = { fragment: null, requestSeen: false, clientId: null, ignoredCode: false }
const listeners = new Set<() => void>()

function emit(): void {
  visit = { ...visit }
  for (const l of listeners) l()
}

/** Read the address once: take the fragment out of the bar, note the client, drop any ?code=. */
export function captureVisit(win: Pick<Window, 'location' | 'history'> | undefined = typeof window === 'undefined' ? undefined : window): void {
  if (!win) return
  const { location, history } = win
  let changed = false
  let search = location.search
  if (location.hash.length > 1) {
    visit.fragment = location.hash.slice(1)
    visit.requestSeen = true
    changed = true
  }
  const params = new URLSearchParams(search)
  const client = params.get('client_id')
  if (client && CLIENT_RE.test(client)) {
    writeStoredClient(client)
    if (client !== visit.clientId) {
      visit.clientId = client
      changed = true
    }
  } else if (visit.clientId === null) {
    const kept = readStoredClient()
    if (kept) {
      visit.clientId = kept
      changed = true
    }
  }
  if (params.has('code')) {
    params.delete('code')
    search = params.toString() ? '?' + params.toString() : ''
    visit.ignoredCode = true
    changed = true
  }
  if (location.hash || search !== location.search) {
    try {
      history.replaceState(history.state, '', location.pathname + search)
    } catch {
      // A sandboxed frame: the fragment stays in the bar, but is also kept here.
    }
  }
  if (changed) emit()
}

/** The visit as it is now (for the page and its tests). */
export function getVisit(): Readonly<Visit> {
  return visit
}

export function visitFragment(): string | null {
  return visit.fragment
}

/** The client of this request is now known (from the lookup). */
export function noteClient(clientId: string): void {
  // The visit's client is set once; a request's client never replaces it (an iPhone visit stays one).
  if (visit.clientId !== null) return
  visit.clientId = clientId
  writeStoredClient(clientId)
  emit()
}

/** The request is over (approved, denied, left): forget the fragment. */
export function forgetFragment(): void {
  if (visit.fragment === null) return
  visit.fragment = null
  emit()
}

/** For tests: forget the memory (a new page load); the tab's storage stays unless `keepStored` is false. */
export function resetVisit(keepStored = false): void {
  if (!keepStored) writeStoredClient(null)
  visit = { fragment: null, requestSeen: false, clientId: null, ignoredCode: false }
  emit()
}

/**
 * A page address inside the account site that keeps this visit's client (not a secret) in ?client_id=,
 * so a full page load (a link, a reload) still knows an -ios visit. Never carries the fragment or a code.
 */
export function withClient(path: string): string {
  const id = visit.clientId
  if (!id || !/^[a-z0-9-]{1,40}$/.test(id)) return path
  return path + (path.includes('?') ? '&' : '?') + 'client_id=' + encodeURIComponent(id)
}

/** Visits from an -ios client show no sign-up, plan or price link on any page. */
export function isIosClient(clientId: string | null): boolean {
  return clientId !== null && clientId.endsWith('-ios')
}

export function useVisit(): Visit & { ios: boolean } {
  const v = useSyncExternalStore(
    (cb) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    () => visit,
    () => visit,
  )
  return { ...v, ios: isIosClient(v.clientId) }
}

/** What the page tells a person whose link carried a code. */
export const IGNORED_CODE_NOTICE = 'This link had a code in it. We did not use it. Type the code yourself.'

/**
 * Where "Continue" may send the browser: only the address the server returned, and never a
 * script, data or file address. A custom app scheme (beebeeb-pass://signin) is fine.
 */
export function safeRedirect(url: string): string | null {
  try {
    const u = new URL(url)
    const scheme = u.protocol.toLowerCase()
    if (['javascript:', 'data:', 'vbscript:', 'file:', 'blob:', 'about:'].includes(scheme)) return null
    return u.href
  } catch {
    return null
  }
}

/** The apps by the first part of their client id. An app that is not here gets the page's plain sentence. */
const APP_NAMES: Record<string, string> = {
  drive: 'Drive',
  pass: 'Pass',
  station: 'Station',
}

/** Where an app runs, by the last part of its client id. */
const APP_PLACES: Record<string, string> = {
  ios: 'on this iPhone',
  android: 'on this phone',
  macos: 'on this computer',
  windows: 'on this computer',
  desktop: 'on this computer',
  web: 'in this browser',
  extension: 'in this browser',
}

// Object.hasOwn is missing in the oldest browsers this page still opens in (Safari 15.0).
const own = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k)

/** The short name of a client for a sentence: "Pass on this iPhone". Null for a client without one. */
export function clientPhrase(clientId: string | null): string | null {
  const m = /^([a-z0-9]+)-([a-z]+)$/.exec(clientId ?? '')
  if (!m || !own(APP_NAMES, m[1]) || !own(APP_PLACES, m[2])) return null
  return `${APP_NAMES[m[1]]} ${APP_PLACES[m[2]]}`
}
