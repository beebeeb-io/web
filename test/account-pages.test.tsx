// Task 10 (epic account-signin, I8): the account pages keep the part after # in memory only, ignore
// a code in a link, send core's requests to the API origin's root, go only where the server says,
// and show no sign-up link to an -ios visit.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { renderToString } from 'react-dom/server'
import { MemoryRouter } from 'react-router-dom'
import { setApiUrl } from '@beebeeb/shared'
import {
  IGNORED_CODE_NOTICE,
  captureVisit,
  forgetFragment,
  getVisit,
  isIosClient,
  noteClient,
  resetVisit,
  safeRedirect,
  visitFragment,
  withClient,
} from '../src/account/return'
import { SERVER_DEVICE_KINDS, WEB_DEVICE_KIND, accountName, browserSystem, clientLabel, clientName, describeBrowser, firstName, groupCode, lookupFailure, sendWire } from '../src/account/pages/flow'
import { measuredRows } from '../src/account/pages/review'
import { SignInFlow } from '../src/account/pages/sign-in'

function fakeWindow(url: string) {
  const u = new URL(url)
  const replaced: string[] = []
  const win = {
    location: { pathname: u.pathname, search: u.search, hash: u.hash },
    history: {
      state: null,
      replaceState: (_s: unknown, _t: string, next: string) => {
        replaced.push(next)
        const n = new URL(next, u.origin)
        win.location.pathname = n.pathname
        win.location.search = n.search
        win.location.hash = n.hash
      },
    },
  }
  return { win: win as unknown as Pick<Window, 'location' | 'history'>, replaced, loc: win.location }
}

const kv = new Map<string, string>()
;(globalThis as Record<string, unknown>).sessionStorage = {
  getItem: (k: string) => kv.get(k) ?? null,
  setItem: (k: string, v: string) => void kv.set(k, v),
  removeItem: (k: string) => void kv.delete(k),
}
beforeEach(() => {
  kv.clear()
  resetVisit()
})

describe('the part after # (AS-04)', () => {
  test('is taken out of the address bar at once and kept in memory', () => {
    const { win, replaced, loc } = fakeWindow('https://account.beebeeb.io/authorize?request=abc#beebeeb-link:v3:SECRET')
    captureVisit(win)
    expect(visitFragment()).toBe('beebeeb-link:v3:SECRET')
    expect(loc.hash).toBe('')
    expect(replaced).toEqual(['/authorize?request=abc'])
  })

  test('is forgotten when the request is over', () => {
    captureVisit(fakeWindow('https://account.beebeeb.io/authorize?request=abc#x').win)
    forgetFragment()
    expect(visitFragment()).toBeNull()
  })

  test('a finished request is not "incomplete": approve forgets the text, the page still goes on to the server address', () => {
    captureVisit(fakeWindow('https://account.beebeeb.io/authorize?request=abc#beebeeb-link:v3:SECRET').win)
    expect(getVisit().requestSeen).toBe(true)
    forgetFragment() // what approver.tsx does when the request is over
    expect(visitFragment()).toBeNull()
    expect(getVisit().requestSeen).toBe(true)
    // A visit that never had the text (reload) is the incomplete one.
    resetVisit()
    expect(getVisit().requestSeen).toBe(false)
  })

  test('is never written to storage', () => {
    const writes: string[] = []
    const g = globalThis as Record<string, unknown>
    const saved = { l: g.localStorage, s: g.sessionStorage }
    const spy = { setItem: (k: string) => writes.push(k), getItem: () => null, removeItem: () => {}, clear: () => {} }
    g.localStorage = spy
    g.sessionStorage = spy
    try {
      captureVisit(fakeWindow('https://account.beebeeb.io/authorize?request=abc#x').win)
      forgetFragment()
    } finally {
      g.localStorage = saved.l
      g.sessionStorage = saved.s
    }
    expect(writes).toEqual([])
  })
})

describe('a code in a link', () => {
  test('is ignored, dropped from the address, and the page says so', () => {
    const { win, replaced } = fakeWindow('https://account.beebeeb.io/device?code=K7QM4WTD9HXP')
    captureVisit(win)
    expect(replaced).toEqual(['/device'])
    const html = renderToString(
      <MemoryRouter>
        <SignInFlow needKey={false} onDone={() => {}} />
      </MemoryRouter>,
    )
    expect(html).toContain(IGNORED_CODE_NOTICE.replace("'", '&#x27;'))
    expect(html).not.toContain('K7QM4WTD9HXP')
  })
})

describe('an -ios visit survives a full page load', () => {
  test('the link out keeps the client id, never the fragment, and a reload reads it again', () => {
    captureVisit(fakeWindow('https://account.beebeeb.io/authorize?request=a&client_id=pass-ios#SECRETFRAG').win)
    const href = withClient('/')
    expect(href).toBe('/?client_id=pass-ios')
    expect(href).not.toContain('SECRETFRAG')
    resetVisit(true) // the next page load starts with empty memory
    captureVisit(fakeWindow('https://account.beebeeb.io' + href).win)
    expect(isIosClient(getVisit().clientId)).toBe(true)
  })
  test('a visit with no client adds nothing', () => {
    expect(withClient('/sessions')).toBe('/sessions')
  })
})

describe('an -ios visit sells nothing on any page, after navigation and reload (fix-K)', () => {
  const pages = async () => {
    const { Overview } = await import('../src/account/pages/overview')
    const { SignOut } = await import('../src/account/pages/sign-out')
    const { Sessions } = await import('../src/account/pages/sessions')
    const { Device } = await import('../src/account/pages/device')
    const { Authorize } = await import('../src/account/pages/authorize')
    const { SessionProvider } = await import('../src/account/session')
    const { ToastProvider } = await import('../src/components/toast')
    const at = (el: JSX.Element, path: string) =>
      renderToString(
        <MemoryRouter initialEntries={[path]}>
          <ToastProvider>
            <SessionProvider>{el}</SessionProvider>
          </ToastProvider>
        </MemoryRouter>,
      )
    return [
      at(<Overview />, '/'),
      at(<Sessions />, '/sessions'),
      at(<SignOut />, '/sign-out'),
      at(<Device />, '/sessions/x'),
      at(<Authorize />, '/authorize'),
      renderToString(<MemoryRouter><SignInFlow needKey={false} onDone={() => {}} /></MemoryRouter>),
    ]
  }
  const sells = /Plan and billing|Create an account|Sign up|\/settings\/billing|per month|€/
  test('a request client never replaces the visit client', () => {
    captureVisit(fakeWindow('https://account.beebeeb.io/authorize?request=a&client_id=pass-ios#x').win)
    noteClient('pass-desktop')
    expect(getVisit().clientId).toBe('pass-ios')
  })
  test('a reload with no client_id in the address still knows it', async () => {
    captureVisit(fakeWindow('https://account.beebeeb.io/authorize?request=a&client_id=pass-ios#x').win)
    for (const path of ['/', '/sessions', '/sign-out', '/sign-in', '/sessions/x', '/authorize']) {
      resetVisit(true)
      captureVisit(fakeWindow('https://account.beebeeb.io' + path).win)
      expect(isIosClient(getVisit().clientId)).toBe(true)
      for (const html of await pages()) expect(html).not.toMatch(sells)
    }
  })
  test('stored value is the client id only', () => {
    captureVisit(fakeWindow('https://account.beebeeb.io/authorize?request=a&client_id=pass-ios#SECRETFRAG').win)
    expect([...kv.values()]).toEqual(['pass-ios'])
  })
  test('a visit with a non-ios client clears it', () => {
    captureVisit(fakeWindow('https://account.beebeeb.io/?client_id=pass-ios').win)
    resetVisit(true)
    captureVisit(fakeWindow('https://account.beebeeb.io/?client_id=pass-web').win)
    expect(kv.size).toBe(0)
    resetVisit(true)
    captureVisit(fakeWindow('https://account.beebeeb.io/').win)
    expect(isIosClient(getVisit().clientId)).toBe(false)
  })
})

describe('an -ios visit', () => {
  const sign = () =>
    renderToString(
      <MemoryRouter>
        <SignInFlow needKey={false} onDone={() => {}} />
      </MemoryRouter>,
    )

  test('shows no sign-up link; a normal visit does', () => {
    expect(sign()).toContain('Create an account')
    captureVisit(fakeWindow('https://account.beebeeb.io/authorize?request=a&client_id=pass-ios#x').win)
    expect(isIosClient('pass-ios')).toBe(true)
    expect(sign()).not.toContain('Create an account')
    expect(sign()).toContain('Pass on this iPhone')
  })

  test('learns the client from the request too', () => {
    noteClient('drive-ios')
    expect(sign()).not.toContain('Create an account')
  })

  test('the sentence about the master key is gone', () => {
    expect(sign()).not.toContain('never sees')
  })
})

describe('where Continue may go', () => {
  test('only to a real address, never a script', () => {
    expect(safeRedirect('beebeeb-pass://signin?code=1&state=2')).toBe('beebeeb-pass://signin?code=1&state=2')
    expect(safeRedirect('http://127.0.0.1:8123/signin?code=1')).toBe('http://127.0.0.1:8123/signin?code=1')
    expect(safeRedirect('javascript:alert(1)')).toBeNull()
    expect(safeRedirect('data:text/html,x')).toBeNull()
    expect(safeRedirect('not a url')).toBeNull()
  })
})

describe('core requests on the wire', () => {
  const g = globalThis as Record<string, unknown>
  const savedFetch = g.fetch
  let seen: { url: string; init: RequestInit }[] = []
  beforeEach(() => {
    seen = []
    setApiUrl('http://localhost:3001')
    g.fetch = async (url: string, init: RequestInit) => {
      seen.push({ url, init })
      return new Response('{"ok":true}', { status: 200, headers: { 'Retry-After': '7' } })
    }
  })
  afterEach(() => {
    g.fetch = savedFetch
  })

  test('/oauth/* goes to the API origin root, as a form, with the cookie', async () => {
    const res = await sendWire({ method: 'POST', path: '/oauth/token', contentType: 'application/x-www-form-urlencoded', form: 'a=b', needsSession: false })
    expect(seen[0]!.url.endsWith('/oauth/token')).toBe(true)
    expect(seen[0]!.url).not.toContain('/api/v1/oauth')
    expect(seen[0]!.init.body).toBe('a=b')
    expect(seen[0]!.init.credentials).toBe('include')
    expect((seen[0]!.init.headers as Record<string, string>)['Content-Type']).toBe('application/x-www-form-urlencoded')
    expect(res.retryAfter).toBe(7)
  })

  test('a JSON request carries its confirm token; a path off the origin is refused', async () => {
    await sendWire({ method: 'POST', path: '/api/v1/auth/signin-requests/x/approve', contentType: 'application/json', body: { via: 'none' }, needsSession: true, confirmToken: 'T' })
    expect((seen[0]!.init.headers as Record<string, string>)['X-Confirm-Token']).toBe('T')
    expect(seen[0]!.init.body).toBe('{"via":"none"}')
    await expect(sendWire({ method: 'GET', path: '//evil.example/x', contentType: 'application/json', needsSession: false })).rejects.toThrow()
    await expect(sendWire({ method: 'GET', path: 'https://evil.example/x', contentType: 'application/json', needsSession: false })).rejects.toThrow()
    expect(seen.length).toBe(1)
  })
})

describe('small helpers', () => {
  test('codes group by four', () => {
    expect(groupCode('k7qm4wtd9hxp')).toBe('K7QM-4WTD-9HXP')
    expect(groupCode('k7qm-4wtd-9h')).toBe('K7QM-4WTD-9H')
  })
  test('a browser is named in plain words', () => {
    expect(describeBrowser('Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:146.0) Gecko/20100101 Firefox/146.0')).toBe('Firefox on macOS')
  })
  test('the network warning shows when the network is not yours', () => {
    const rows = measuredRows({ measured: { country: 'DE', same_network: false, address: '203.0.113.x', at: null } } as never)
    expect(rows.find((r) => r.label === 'Network')?.tone).toBe('red')
    expect(rows.find((r) => r.label === 'Network address')?.value).toBe('203.0.113.x')
  })
})

describe('/device lookup failures (account-signin fix E)', () => {
  test('an unknown or used code (request_not_found) is a wrong code, not "could not look up"', () => {
    expect(lookupFailure('request_not_found')).toEqual({ kind: 'wrong' })
  })
  test('429 blocks entry with the minutes left; other errors stay generic', () => {
    expect(lookupFailure('rate_limited', 480)).toEqual({ kind: 'blocked', minutes: 8 })
    expect(lookupFailure('rate_limited')).toEqual({ kind: 'blocked', minutes: 10 })
    expect(lookupFailure('invalid_input')).toEqual({ kind: 'problem', problem: 'shape' })
    expect(lookupFailure('network')).toEqual({ kind: 'problem', problem: 'network' })
    expect(lookupFailure('boom')).toEqual({ kind: 'problem', problem: 'failed' })
  })
})

describe('account-signin fix G', () => {
  test("the browser's device kind is one the server takes", () => {
    expect([...SERVER_DEVICE_KINDS]).toEqual(['web', 'extension', 'desktop', 'ios', 'android', 'cli', 'app'])
    expect(SERVER_DEVICE_KINDS).toContain(WEB_DEVICE_KIND)
  })
  test('the client is named as the frames name it', () => {
    expect(clientName('Beebeeb Pass extension')).toBe('Pass')
    expect(clientLabel('Beebeeb Pass extension')).toBe('Pass extension')
    expect(clientName('Pass for iPhone')).toBe('Pass')
  })
  test('first name, else nothing', () => {
    expect(firstName(accountName({ display_name: 'Anna Visser' }) ?? '')).toBe('Anna')
    expect(accountName({ name: '  ' })).toBeNull()
  })
  test('Browser and System come from a browser-like device name only', () => {
    expect(browserSystem('Firefox on macOS')).toEqual({ browser: 'Firefox', system: 'macOS' })
    expect(browserSystem("Anna's MacBook Pro")).toBeNull()
  })
})
