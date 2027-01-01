import { beforeEach, describe, expect, test } from 'bun:test'
import React from 'react'
import { mockModuleScoped } from './helpers/scoped-module-mock'
import { preserveGlobals, setGlobal } from './helpers/scoped-global'
import { askBeforeLeaving, finishNewAccount, leavingAsks } from '../src/components/onboarding/signup-context'
import { runCreateAccount, type CreateAccountDeps } from '../src/lib/onboarding/create-account'
import type { Screen } from '../src/lib/onboarding/plan'
import type { AccountCreatedInfo, OnboardingPorts } from '../src/lib/onboarding/ports'

/**
 * Sign-up: the vault key is kept in this browser before the passkey card, `/signup` sends a signed-in
 * person with a locked vault to `/`, and the page asks before it is left until the key is kept.
 */

preserveGlobals('window', 'document', 'navigator', 'localStorage', 'sessionStorage')

// ── What follows once the account exists ─────────────────────────────────────

type AfterAccount = Pick<OnboardingPorts, 'keepAccountKey' | 'onAccountCreated'>

function newAccount(): AccountCreatedInfo {
  return { userId: 'u1', email: 'a@example.com', masterKey: new Uint8Array(32).fill(7), password: 'Correct-Horse-Battery-9' }
}

function recorder(keepError?: unknown) {
  const calls: string[] = []
  const ports: AfterAccount = {
    async keepAccountKey() {
      calls.push('keepAccountKey')
      if (keepError) throw keepError
    },
    async onAccountCreated(info) {
      calls.push(`onAccountCreated:${info.masterKey[0]}`)
    },
  }
  const kept = () => void calls.push('kept')
  const card = async (info: AccountCreatedInfo) => void calls.push(`card:${info.masterKey[0]}`)
  return { calls, ports, kept, card }
}

describe('finishNewAccount', () => {
  test('the key is kept first, then the card, then the port that moves on', async () => {
    const { calls, ports, kept, card } = recorder()
    const info = newAccount()
    await finishNewAccount(info, ports, kept, card)
    expect(calls).toEqual(['keepAccountKey', 'kept', 'card:7', 'onAccountCreated:7'])
    expect(info.masterKey.every((b) => b === 0)).toBe(true) // wiped once everybody is done with it
  })

  test('without keepAccountKey the card and the port still follow', async () => {
    const { calls, ports, kept, card } = recorder()
    await finishNewAccount(newAccount(), { onAccountCreated: ports.onAccountCreated }, kept, card)
    expect(calls).toEqual(['kept', 'card:7', 'onAccountCreated:7'])
  })

  test('a key that could not be kept: no card, account_exists_setup_failed, the key wiped', async () => {
    const { calls, ports, kept, card } = recorder(new Error('IndexedDB blocked'))
    const masterKey = new Uint8Array(32).fill(7)
    const deps: CreateAccountDeps = {
      ceremony: {
        startRegistration: async () => new Uint8Array([1]),
        finishRegistration: async () =>
          ({ upload: new Uint8Array([2]), x25519_public: new Uint8Array([3]), recovery_check: new Uint8Array([4]) }) as never,
        accountCreated: async () => masterKey,
        registrationFailed: async () => void calls.push('registrationFailed'),
        emailTicketInvalidated: async () => {},
      },
      ports: {
        actions: {
          registerStart: async () => new Uint8Array([5]),
          registerFinish: async () => ({ userId: 'u1' }),
        } as never,
        onAccountCreated: (info) => finishNewAccount(info, ports, kept, card),
      },
      session: { email: 'a@example.com', pilotKey: '', ticket: 't', password: 'Correct-Horse-Battery-9' },
      doc: { policy: null },
    }
    expect(await runCreateAccount(deps)).toEqual({ kind: 'account_exists_setup_failed' })
    expect(calls).toEqual(['keepAccountKey'])
    expect(masterKey.every((b) => b === 0)).toBe(true)
  })
})

// ── The question before leaving ──────────────────────────────────────────────

const step = (stepId: string) => ({ kind: 'step', stepId }) as unknown as Screen

describe('the question before leaving', () => {
  test('there from the words until the key is kept', () => {
    for (const id of ['save_recovery_phrase', 'set_password', 'create_account']) {
      expect(leavingAsks(step(id), false)).toBe(true)
      expect(leavingAsks(step(id), true)).toBe(false)
    }
  })

  test('not before the words, and not on a screen that is no step', () => {
    for (const id of ['enter_email', 'verify_email_code', 'accept_terms']) {
      expect(leavingAsks(step(id), false)).toBe(false)
    }
    expect(leavingAsks({ kind: 'created' } as unknown as Screen, false)).toBe(false)
  })

  test('the listener asks, and the clean-up takes it away', () => {
    const target = new EventTarget()
    setGlobal('window', target)
    const stop = askBeforeLeaving()
    const asked = new Event('beforeunload', { cancelable: true })
    target.dispatchEvent(asked)
    expect(asked.defaultPrevented).toBe(true)
    stop()
    const quiet = new Event('beforeunload', { cancelable: true })
    target.dispatchEvent(quiet)
    expect(quiet.defaultPrevented).toBe(false)
  })
})

// ── /signup for somebody who is signed in ────────────────────────────────────

let user: { user_id: string } | null = null
let isUnlocked = false

await mockModuleScoped('../src/lib/auth-context.tsx', import.meta.dir, (real) => ({
  ...real,
  useAuth: () => ({ user, loading: false, startProblem: null }),
}))
await mockModuleScoped('../src/lib/key-context.tsx', import.meta.dir, (real) => ({
  ...real,
  useKeys: () => ({ isUnlocked }),
}))

function makeNode(tag: string): Record<string, unknown> {
  const children: Array<Record<string, unknown>> = []
  const el: Record<string, unknown> = {
    nodeType: tag === '#text' ? 3 : tag === '#comment' ? 8 : 1,
    tagName: tag.startsWith('#') ? undefined : tag.toUpperCase(),
    appendChild(c: Record<string, unknown>) { children.push(c); return c },
    removeChild(c: Record<string, unknown>) { const i = children.indexOf(c); if (i >= 0) children.splice(i, 1); return c },
    insertBefore(c: Record<string, unknown>) { children.push(c); return c },
    setAttribute() {}, getAttribute() { return null }, removeAttribute() {},
    addEventListener() {}, removeEventListener() {},
    style: {}, dataset: {},
    get firstChild() { return children[0] ?? null },
    contains() { return false },
    textContent: '',
  }
  el.childNodes = children
  return el
}

/** Enough of a page for createRoot and a router in memory. */
function installDom(): Record<string, unknown> {
  const doc: Record<string, unknown> = {
    createElement: (t: string) => makeNode(t),
    createElementNS: (_ns: string, t: string) => makeNode(t),
    createTextNode: () => makeNode('#text'),
    createComment: () => makeNode('#comment'),
    addEventListener() {}, removeEventListener() {},
  }
  const storage = { getItem: () => null, setItem() {}, removeItem() {} }
  const navigator = { onLine: true, userAgent: 'bun-test' }
  const win: Record<string, unknown> = {
    event: undefined,
    addEventListener() {}, removeEventListener() {},
    document: doc,
    // react-dom's getActiveElementDeep checks `instanceof win.HTMLIFrameElement`.
    HTMLIFrameElement: function HTMLIFrameElement() {},
    matchMedia: (q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} }),
    location: { href: 'http://localhost/signup', pathname: '/signup', search: '', hash: '', origin: 'http://localhost', host: 'localhost', hostname: 'localhost', port: '', protocol: 'http:' },
    localStorage: storage,
    sessionStorage: storage,
    navigator,
  }
  doc.defaultView = win
  const container = makeNode('div')
  container.ownerDocument = doc
  doc.activeElement = container
  for (const [name, tag] of [['body', 'body'], ['documentElement', 'html']] as const) {
    const node = makeNode(tag)
    node.ownerDocument = doc
    doc[name] = node
  }
  setGlobal('window', win)
  setGlobal('document', doc)
  setGlobal('navigator', navigator)
  setGlobal('localStorage', storage)
  setGlobal('sessionStorage', storage)
  return container
}

/** Opens `path` behind GuestRoute and says where the person ends, and whether the guest page was drawn. */
async function open(path: string): Promise<{ at: string; guestPage: boolean }> {
  const container = installDom()
  const { GuestRoute } = await import('../src/app')
  const { MemoryRouter, Route, Routes, useLocation } = await import('react-router-dom')
  const { createRoot } = await import('react-dom/client')
  let at = ''
  let guestPage = false
  function Where() {
    at = useLocation().pathname
    return null
  }
  function GuestPage() {
    guestPage = true
    return null
  }
  const h = React.createElement
  const root = createRoot(container as unknown as HTMLElement)
  root.render(
    h(MemoryRouter, { initialEntries: [path] },
      h(Where),
      h(Routes, null,
        h(Route, { path: '/', element: null }),
        h(Route, { path: path, element: h(GuestRoute, null, h(GuestPage)) }))),
  )
  await new Promise((r) => setTimeout(r, 100))
  root.unmount()
  await new Promise((r) => setTimeout(r, 50))
  return { at, guestPage }
}

describe('GuestRoute', () => {
  beforeEach(() => {
    user = null
    isUnlocked = false
  })

  test('/signup, signed in with a locked vault: to the page that opens the vault', async () => {
    user = { user_id: 'u1' }
    expect(await open('/signup')).toEqual({ at: '/', guestPage: false })
  })

  test('/signup with nobody signed in: the form', async () => {
    expect(await open('/signup')).toEqual({ at: '/signup', guestPage: true })
  })

  test('/login and /onboarding, signed in with a locked vault: stay', async () => {
    user = { user_id: 'u1' }
    expect(await open('/login')).toEqual({ at: '/login', guestPage: true })
    expect(await open('/onboarding')).toEqual({ at: '/onboarding', guestPage: true })
  })
})
