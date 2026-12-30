/**
 * `/account/delete/confirm#t=<token>`: the page the account deletion email links to.
 *
 *  1. every call posts the token in the body, once, without credentials, and maps every answer;
 *  2. opening the page changes nothing (it only asks how things stand) and offers both ways, delete and keep; the token never reaches the markup;
 *  3. every state says what is true (nothing deleted yet, the dates, how to keep the account);
 *  4. the page is public and vault-free: no guard, locked vault or redirect sits in front of it.
 */
import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router-dom'
import { APPLE_SUBSCRIPTIONS_URL, cancelDeleteByLink, checkDeleteLink, confirmDeleteByLink, GOOGLE_RENEWAL_TEXT, STORE_RENEWAL_TEXT, STORE_RENEWAL_TEXT_BEFORE } from '../src/lib/account-delete-link'
import { formatDay } from '../src/lib/coupon'
import { formatDue } from '../src/lib/erase-request'
import { createPressGate, PAUSE_AFTER_ANSWER_MS } from '../src/lib/press-gate'
import { isVaultFreePath } from '../src/lib/vault-free-paths'
import {
  AccountDeleteConfirmPage,
  DeleteConfirmContent,
  deleteConfirmAnnouncement,
  viewAfterCheck,
  viewAfterConfirm,
  viewAfterKeep,
  type DeleteConfirmView,
} from '../src/pages/account-delete-confirm'

const SRC = path.resolve(import.meta.dir, '../src')
const TOKEN = 'Qm9vbS1ib29tLWJvb20tYm9vbS1ib29tLWJvb20tYm9v'
const SHRED = '2027-01-21T14:05:00Z'
const CANCEL = '2027-01-21T13:05:00Z'
const SCHEDULED = { scheduled: true, shred_after: SHRED, cancel_until: CANCEL }

function recorder(status: number, body: unknown) {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })
  }) as unknown as typeof fetch
  return { calls, deps: { fetchImpl, apiUrl: 'https://api.example', online: true } }
}

const down = {
  fetchImpl: (async () => {
    throw new TypeError('failed')
  }) as unknown as typeof fetch,
  apiUrl: 'x',
  online: true,
}

function decode(html: string): string {
  return html.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&')
}

function render(view: DeleteConfirmView): string {
  return decode(renderToStaticMarkup(<DeleteConfirmContent view={view} onConfirm={() => {}} onKeep={() => {}} />))
}

const buttons = (html: string) => html.match(/<button/g)?.length ?? 0

describe('the calls of the link', () => {
  test.each([
    ['delete-check', checkDeleteLink, { valid: true, scheduled: false, store_subscription_active: true }],
    ['delete-confirm', confirmDeleteByLink, SCHEDULED],
    ['delete-cancel', cancelDeleteByLink, { cancelled: true, not_restored: [] }],
  ] as const)('%s: one POST, the token in the body only, no cookies, no referrer', async (action, call, body) => {
    const { calls, deps } = recorder(200, body)
    await call(TOKEN, deps)
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe(`https://api.example/api/v1/auth/account/${action}`)
    expect(calls[0].init.method).toBe('POST')
    expect(calls[0].init.credentials).toBe('omit')
    expect(calls[0].init.referrerPolicy).toBe('no-referrer')
    expect(calls[0].init.signal).toBeInstanceOf(AbortSignal)
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ token: TOKEN })
  })

  test('check: only a clear yes counts, every other answer leaves the page as it is', async () => {
    const answer = async (status: number, body: unknown) => checkDeleteLink(TOKEN, recorder(status, body).deps)
    expect(await answer(200, { valid: true, store_subscription_active: true })).toMatchObject({ stores: ['apple'], scheduled: false })
    expect(await answer(200, { valid: true, scheduled: true, store_subscription_active: true })).toMatchObject({ stores: ['apple'], scheduled: true })
    expect(await answer(200, { valid: true, store_subscription_active: true, store_subscriptions: ['google_play'] })).toMatchObject({ stores: ['google_play'], scheduled: false })
    expect(await answer(200, { valid: true, store_subscription_active: true, store_subscriptions: ['google_play', 'apple'] })).toMatchObject({ stores: ['apple', 'google_play'], scheduled: false })
    expect(await answer(200, { valid: true, store_subscription_active: false })).toMatchObject({ stores: [], scheduled: false })
    expect(await answer(200, { valid: true })).toMatchObject({ stores: [], scheduled: false })
    expect(await answer(404, { error: 'delete_link_invalid' })).toMatchObject({ stores: [], scheduled: false })
    expect(await answer(404, '')).toMatchObject({ stores: [], scheduled: false })
    expect(await answer(429, {})).toMatchObject({ stores: [], scheduled: false })
    expect(await answer(500, { store_subscription_active: true })).toMatchObject({ stores: [], scheduled: false })
    expect(await checkDeleteLink(TOKEN, down)).toMatchObject({ stores: [], scheduled: false })
  })

  test('check: the dates come along when the server says them', async () => {
    const { deps } = recorder(200, { valid: true, ...SCHEDULED, store_subscription_active: false })
    expect(await checkDeleteLink(TOKEN, deps)).toEqual({ stores: [], scheduled: true, canCancel: true, shredAfter: SHRED, cancelUntil: CANCEL })
    const older = recorder(200, { valid: true, scheduled: true, store_subscription_active: false })
    expect(await checkDeleteLink(TOKEN, older.deps)).toEqual({ stores: [], scheduled: true, canCancel: true, shredAfter: null, cancelUntil: null })
    const closed = recorder(200, { valid: true, ...SCHEDULED, can_cancel: false, store_subscription_active: false })
    expect(await checkDeleteLink(TOKEN, closed.deps)).toEqual({ stores: [], scheduled: true, canCancel: false, shredAfter: SHRED, cancelUntil: CANCEL })
  })

  test('confirm maps every answer', async () => {
    const answer = async (status: number, body: unknown) => confirmDeleteByLink(TOKEN, recorder(status, body).deps)
    expect(await answer(200, SCHEDULED)).toEqual({ kind: 'scheduled', shredAfter: SHRED, cancelUntil: CANCEL })
    expect(await answer(200, { ...SCHEDULED, store_subscription_active: false })).toEqual({ kind: 'scheduled', shredAfter: SHRED, cancelUntil: CANCEL })
    expect(await answer(200, { ...SCHEDULED, store_subscription_active: true })).toMatchObject({ kind: 'scheduled', storeRenews: ['apple'] })
    expect(await answer(200, { ...SCHEDULED, store_subscription_active: true, store_subscriptions: ['google_play'] })).toMatchObject({ kind: 'scheduled', storeRenews: ['google_play'] })
    expect(await answer(409, { error: 'delete_subscription_active' })).toEqual({ kind: 'subscription' })
    expect(await answer(403, { error: 'account_frozen' })).toEqual({ kind: 'on-hold' })
    expect(await answer(403, {})).toEqual({ kind: 'problem', problem: 'no-answer' })
    expect(await answer(409, { error: 'managed_by_apple' })).toEqual({ kind: 'problem', problem: 'no-answer' })
    expect(await answer(404, { error: 'delete_link_invalid' })).toEqual({ kind: 'invalid' })
    expect(await answer(429, {})).toEqual({ kind: 'problem', problem: 'rate-limited' })
    expect(await answer(500, { error: 'internal' })).toEqual({ kind: 'problem', problem: 'no-answer' })
    expect(await answer(502, '<html>')).toEqual({ kind: 'problem', problem: 'no-answer' })
    expect(await confirmDeleteByLink(TOKEN, down)).toEqual({ kind: 'problem', problem: 'no-answer' })
  })

  test('a 200 without dates or a 404 that is not about the link claims nothing', async () => {
    expect(await confirmDeleteByLink(TOKEN, recorder(200, {}).deps)).toEqual({ kind: 'problem', problem: 'no-answer' })
    expect(await confirmDeleteByLink(TOKEN, recorder(404, {}).deps)).toEqual({ kind: 'problem', problem: 'no-answer' })
  })

  test('cancel maps every answer', async () => {
    const answer = async (status: number, body: unknown) => cancelDeleteByLink(TOKEN, recorder(status, body).deps)
    expect(await answer(200, { cancelled: true, not_restored: [] })).toEqual({ kind: 'kept' })
    expect(await answer(404, { error: 'delete_link_invalid' })).toEqual({ kind: 'invalid' })
    expect(await answer(429, {})).toEqual({ kind: 'problem', problem: 'rate-limited' })
    expect(await answer(500, {})).toEqual({ kind: 'problem', problem: 'no-answer' })
  })

  test('offline sends nothing', async () => {
    const { calls, deps } = recorder(200, SCHEDULED)
    expect(await confirmDeleteByLink(TOKEN, { ...deps, online: false })).toEqual({ kind: 'problem', problem: 'offline' })
    expect(await cancelDeleteByLink(TOKEN, { ...deps, online: false })).toEqual({ kind: 'problem', problem: 'offline' })
    expect(await checkDeleteLink(TOKEN, { ...deps, online: false })).toMatchObject({ stores: [], scheduled: false })
    expect(calls).toHaveLength(0)
  })
})

describe('opening the page', () => {
  const open = (url: string) =>
    decode(
      renderToStaticMarkup(
        <MemoryRouter initialEntries={[url]}>
          <AccountDeleteConfirmPage />
        </MemoryRouter>,
      ),
    )

  test('with a token: what will happen, and both ways: delete and keep; the token is not in the markup', () => {
    const html = open(`/account/delete/confirm#t=${TOKEN}`)
    expect(html).toContain('Delete your Beebeeb account?')
    expect(html).toContain('If nobody has confirmed yet, nothing has changed')
    expect(html).toContain('Already confirmed and changed your mind?')
    expect(html).toContain('data-testid="account-delete-confirm"')
    expect(html).toContain('data-testid="account-delete-keep"')
    expect(buttons(html)).toBe(2)
    expect(html).not.toContain(TOKEN)
  })

  test.each(['', '#t=', '#t=short', `?t=${TOKEN}`])('without a usable token in the fragment (%p): no button at all', (tail) => {
    const html = open(`/account/delete/confirm${tail}`)
    expect(html).toContain('data-testid="account-delete-no-token"')
    expect(html).toContain('Open the link in our email again')
    expect(html).toContain('you still want to delete your account')
    expect(buttons(html)).toBe(0)
  })

  test('delete and keep sit in the press handlers only, the check runs once on opening, and the token is never stored', () => {
    const src = readFileSync(path.join(SRC, 'pages/account-delete-confirm.tsx'), 'utf8')
    const effects = [...src.matchAll(/useEffect\(\(\) => \{([\s\S]*?)\}, \[/g)].map((m) => m[1])
    expect(effects.length).toBeGreaterThan(0)
    for (const body of effects) expect(body).not.toMatch(/(confirmDelete|cancelDelete)ByLink|confirm\(|keep\(/)
    expect(src.match(/checkDeleteLink\(/g)).toHaveLength(1)
    const check = effects.find((body) => body.includes('checkDeleteLink(token)'))
    expect(check).toContain('if (!token || checked.current) return')
    expect(check).toMatch(/gate\.pause\(\)\n\s+setStore\(answer\)/)
    expect(src.match(/confirmDeleteByLink\(/g)).toHaveLength(1)
    expect(src).toContain('navigate(location.pathname, { replace: true })')
    for (const file of ['pages/account-delete-confirm.tsx', 'lib/account-delete-link.ts']) {
      expect(readFileSync(path.join(SRC, file), 'utf8')).not.toMatch(/localStorage|sessionStorage|indexedDB|console\.|reportError/)
    }
  })
})

describe('a double press', () => {
  test('sends one call: nothing goes out while it runs or in the pause after its answer', () => {
    let time = 0
    const gate = createPressGate(() => time)
    expect(gate.press()).toBe(true)
    time = 60_000
    expect(gate.press()).toBe(false)
    gate.answered()
    expect(gate.isWaiting()).toBe(false)
    expect(gate.press()).toBe(false)
    time += PAUSE_AFTER_ANSWER_MS - 1
    expect(gate.press()).toBe(false)
    time += 1
    expect(gate.press()).toBe(true)
  })

  test('the notice about Apple moves the buttons, so it starts the same pause and never ends a running call', () => {
    let time = 0
    const gate = createPressGate(() => time)
    gate.pause()
    expect(gate.isPaused()).toBe(true)
    expect(gate.press()).toBe(false)
    time = PAUSE_AFTER_ANSWER_MS
    expect(gate.press()).toBe(true)
    gate.pause()
    time += PAUSE_AFTER_ANSWER_MS
    expect(gate.isWaiting()).toBe(true)
    expect(gate.press()).toBe(false)
  })

  test('both buttons go through the same gate', () => {
    const src = readFileSync(path.join(SRC, 'pages/account-delete-confirm.tsx'), 'utf8')
    expect(src.match(/createPressGate\(\)/g)).toHaveLength(1)
    expect(src.match(/!gate\.press\(\)\) return/g)).toHaveLength(2)
    expect(src.match(/gate\.answered\(\)\n\s+setView\(/g)).toHaveLength(2)
  })
})

describe('every state says what is true', () => {
  test('while a call runs, neither button can be pressed', () => {
    for (const view of [{ kind: 'working' }, { kind: 'ready', keep: 'working', unsure: false }] as const) {
      expect(render(view).match(/<button[^>]*\sdisabled=/g)).toHaveLength(2)
    }
  })

  test('scheduled: nothing deleted yet, both dates, and Keep my account', () => {
    const html = render({ kind: 'scheduled', shredAfter: SHRED, cancelUntil: CANCEL, keep: 'idle', unsure: false })
    expect(html).toContain('Deletion scheduled')
    expect(html).toContain('Nothing is deleted yet.')
    expect(html).toContain('keeps working as usual on every device')
    expect(html).toContain(formatDay(SHRED))
    expect(html).toContain(formatDue(CANCEL))
    expect(html).toContain('Keep my account')
  })

  test('a deletion that can no longer be stopped offers nothing to stop it: can_cancel false has no keep button, an older server keeps it', async () => {
    const closed = viewAfterCheck(
      { kind: 'ready', keep: 'idle', unsure: false },
      { stores: [], scheduled: true, canCancel: false, shredAfter: SHRED, cancelUntil: CANCEL },
    )
    const closedHtml = render(closed)
    expect(closedHtml).toContain('This account is being deleted. It can\'t be stopped any more.')
    expect(closedHtml).not.toContain('Keep my account')
    expect(buttons(closedHtml)).toBe(0)
  })

  test('without the field an older server leaves everything as it was', async () => {
    const recorded = recorder(200, { valid: true, ...SCHEDULED, store_subscription_active: false })
    const check = await checkDeleteLink(TOKEN, recorded.deps)
    const html = render(viewAfterCheck({ kind: 'ready', keep: 'idle', unsure: false }, check))
    expect(html).toContain('Keep my account')
    expect(html).toContain('Changed your mind?')
  })

  test('subscription: nothing changed, the same link later, and the billing page', () => {
    const html = render({ kind: 'subscription' })
    expect(html).toContain('Nothing changed')
    expect(html).toContain('The same link keeps working')
    expect(html).toContain('href="/settings/billing"')
    expect(buttons(html)).toBe(0)
  })

  test('on hold: nothing changed, where to ask, and the same link later', () => {
    const view = viewAfterConfirm({ kind: 'on-hold' }, false)
    expect(view).toEqual({ kind: 'on-hold' })
    const html = render(view)
    expect(html).toContain('Your account is on hold')
    expect(html).toContain('Questions? Write to support@beebeeb.io.')
    expect(html).toContain('The link keeps working until the time in our email.')
    expect(buttons(html)).toBe(0)
    expect(deleteConfirmAnnouncement(view)).toBe('Nothing changed. Your account is on hold.')
  })

  test('a plan that renews through Apple is said above the Delete button, before and after a press', () => {
    const views: DeleteConfirmView[] = [
      { kind: 'ready', keep: 'idle', unsure: false },
      { kind: 'ready', keep: 'invalid', unsure: false },
      { kind: 'working' },
      { kind: 'problem', problem: 'offline', keep: 'idle', unsure: false },
      { kind: 'problem', problem: 'no-answer', keep: 'invalid', unsure: true },
    ]
    for (const view of views) {
      const html = decode(
        renderToStaticMarkup(<DeleteConfirmContent view={view} storeRenews={['apple']} onConfirm={() => {}} onKeep={() => {}} />),
      )
      const said = html.indexOf(STORE_RENEWAL_TEXT_BEFORE)
      expect(said).toBeGreaterThan(-1)
      expect(said).toBeLessThan(html.indexOf('<button'))
      expect(html).toContain(`href="${APPLE_SUBSCRIPTIONS_URL}"`)
      expect(buttons(html)).toBe(buttons(render(view)))
      expect(deleteConfirmAnnouncement(view, ['apple'])).toBe(STORE_RENEWAL_TEXT_BEFORE)
      expect(render(view)).not.toContain('Apple')
      expect(deleteConfirmAnnouncement(view)).toBe('')
    }
  })

  test('a deletion confirmed before the page opened: the notice no longer says "not deleted yet", also read aloud', () => {
    const view = { kind: 'ready', keep: 'idle', unsure: false } as const
    const html = decode(
      renderToStaticMarkup(
        <DeleteConfirmContent view={view} storeRenews={['apple']} alreadyScheduled onConfirm={() => {}} onKeep={() => {}} />,
      ),
    )
    expect(html.split(STORE_RENEWAL_TEXT)).toHaveLength(3)
    expect(html).not.toContain(STORE_RENEWAL_TEXT_BEFORE)
    expect(deleteConfirmAnnouncement(view, ['apple'], true)).toBe(STORE_RENEWAL_TEXT)
    expect(deleteConfirmAnnouncement(view, [], true)).toBe('')
  })

  test('the link opened again after the confirm: the scheduled state with Keep my account, and no red button', () => {
    const ready = { kind: 'ready', keep: 'idle', unsure: false } as const
    const check = { stores: [], scheduled: true, canCancel: true, shredAfter: SHRED, cancelUntil: CANCEL }
    const html = render(viewAfterCheck(ready, check))
    expect(html).toContain('Deletion scheduled')
    expect(html).toContain(formatDay(SHRED))
    expect(html).toContain(formatDue(CANCEL))
    expect(html).toContain('data-testid="account-delete-keep"')
    expect(html).not.toContain('Delete my account')
    expect(html).not.toContain('Delete your Beebeeb account?')
    expect(buttons(html)).toBe(1)
    const undated = render(viewAfterCheck(ready, { ...check, shredAfter: null, cancelUntil: null }))
    expect(undated).toContain('30 days after the deletion was confirmed')
    expect(undated).toContain('an hour before it is deleted')
    expect(undated).not.toContain('Invalid Date')
    expect(render(viewAfterCheck(ready, { ...check, stores: ['apple'] }))).toContain(STORE_RENEWAL_TEXT)
  })

  test('the check changes nothing on a link that is not confirmed, or once a button was pressed', () => {
    const check = { stores: ['apple'], scheduled: true, canCancel: true, shredAfter: null, cancelUntil: null }
    const ready = { kind: 'ready', keep: 'idle', unsure: false } as const
    expect(viewAfterCheck(ready, { ...check, scheduled: false })).toBe(ready)
    for (const view of [{ kind: 'working' }, { ...ready, keep: 'working' }, { kind: 'kept' }, { kind: 'invalid', keep: 'idle', unsure: false }] as const) {
      expect(viewAfterCheck(view, check)).toBe(view)
    }
  })

  test('scheduled with a plan that renews through Apple: says so, with the link, and only then', () => {
    const view = { kind: 'scheduled', shredAfter: SHRED, cancelUntil: CANCEL } as const
    const renews = viewAfterConfirm({ ...view, storeRenews: ['apple'] }, false)
    expect(render(renews)).toContain(STORE_RENEWAL_TEXT)
    expect(render(renews)).not.toContain(STORE_RENEWAL_TEXT_BEFORE)
    expect(render(renews)).toContain(`href="${APPLE_SUBSCRIPTIONS_URL}"`)
    expect(deleteConfirmAnnouncement(renews)).toContain(STORE_RENEWAL_TEXT)
    expect(render(viewAfterKeep(renews as Extract<DeleteConfirmView, { kind: 'scheduled' }>, { kind: 'problem', problem: 'offline' }))).toContain(STORE_RENEWAL_TEXT)
    const google = viewAfterConfirm({ ...view, storeRenews: ['google_play'] }, false)
    expect(render(google)).toContain(GOOGLE_RENEWAL_TEXT)
    expect(render(google)).toContain('href="https://play.google.com/store/account/subscriptions"')
    expect(render(google)).toContain('Open Google Play subscriptions')
    expect(render(google)).not.toContain(STORE_RENEWAL_TEXT)
    expect(deleteConfirmAnnouncement(google)).toContain(GOOGLE_RENEWAL_TEXT)
    const plain = viewAfterConfirm(view, false)
    expect(render(plain)).not.toContain('Apple')
    expect(deleteConfirmAnnouncement(plain)).not.toContain('Apple')
  })

  test('invalid: why, how to keep the account, and how to ask again', () => {
    const html = render({ kind: 'invalid', keep: 'idle', unsure: false })
    expect(html).toContain('This link cannot confirm a deletion any more')
    expect(html).toContain('the time in the email has passed')
    expect(html).toContain('until an hour before it is deleted')
    expect(html).toContain('Keep my account')
    expect(html).toContain('open the link in the newest one')
    expect(html).toContain('you do not have to do anything, unless we emailed you that the deletion was stopped')
    expect(html).toContain('If nobody confirmed and you still want to delete your account, open the Beebeeb app')
  })

  const SCREENS = [
    { kind: 'ready', keep: 'idle', unsure: false },
    { kind: 'scheduled', shredAfter: SHRED, cancelUntil: CANCEL, keep: 'idle', unsure: false },
    { kind: 'invalid', keep: 'idle', unsure: false },
    { kind: 'problem', problem: 'offline', keep: 'idle', unsure: false },
    { kind: 'problem', problem: 'no-answer', keep: 'idle', unsure: true },
  ] as const
  const DONT_KNOW = 'We do not know whether your account is scheduled for deletion'

  test('a refused keep points to the newest email, and no text names the button that is gone', () => {
    for (const screen of SCREENS) {
      const html = render(viewAfterKeep(screen, { kind: 'invalid' }))
      expect(html).toContain('There is no deletion this link can stop')
      expect(html).toContain('open the link in the newest email')
      expect(html).not.toContain('data-testid="account-delete-keep"')
      expect(html).not.toContain('Keep my account')
      expect(html).not.toContain('you can keep your account')
      expect(html).not.toContain(DONT_KNOW)
      expect(html).toContain('href="mailto:support@beebeeb.io"')
      expect(html).not.toContain('ask again')
      expect(buttons(html)).toBe(screen.kind === 'ready' || screen.kind === 'problem' ? 1 : 0)
    }
  })

  test('on the problem screen a refused keep appears below Delete, where Keep was', () => {
    const html = render(viewAfterKeep(SCREENS[3], { kind: 'invalid' }))
    expect(html.indexOf('data-testid="account-delete-keep-error"')).toBeGreaterThan(
      html.indexOf('data-testid="account-delete-retry"'),
    )
  })

  test('a failed keep offers Keep my account again, never a bare "try again"', () => {
    for (const screen of SCREENS) {
      for (const problem of ['offline', 'rate-limited', 'no-answer'] as const) {
        const html = render(viewAfterKeep(screen, { kind: 'problem', problem }))
        expect(html).toContain('ress Keep my account again')
        expect(html).toContain('data-testid="account-delete-keep"')
        expect(html).not.toMatch(/try again/i)
      }
    }
  })

  test('a failed delete keeps both choices, each under its own name', () => {
    for (const problem of ['offline', 'rate-limited', 'no-answer'] as const) {
      for (const unsure of [false, true]) {
        const html = render(viewAfterConfirm({ kind: 'problem', problem }, unsure))
        expect(html).toContain('press Delete my account')
        expect(html).not.toContain('Nothing is deleted yet')
        expect(html).toContain('press Keep my account')
        expect(html).not.toMatch(/try again/i)
        expect(buttons(html)).toBe(2)
        const known = problem !== 'no-answer' && !unsure
        expect(html.includes('Nothing changed')).toBe(known)
        expect(html.includes(DONT_KNOW)).toBe(!known)
      }
    }
  })

  test('after a lost answer the page stays unsure until the server settles it', () => {
    const lost = viewAfterConfirm({ kind: 'problem', problem: 'no-answer' }, false)
    if (lost.kind !== 'problem') throw new Error('expected a problem')
    for (const problem of ['offline', 'rate-limited'] as const) {
      const html = render(viewAfterKeep(lost, { kind: 'problem', problem }))
      expect(html).toContain(DONT_KNOW)
      expect(html).not.toContain('Nothing changed')
      expect(buttons(html)).toBe(2)
    }
    const used = viewAfterConfirm({ kind: 'invalid' }, true)
    expect(render(used)).toContain(DONT_KNOW)
    expect(render(used)).toContain('data-testid="account-delete-keep"')
    expect(render(used)).not.toContain('Nothing changed')
    expect(deleteConfirmAnnouncement(used)).toContain(DONT_KNOW)
    const settled = viewAfterConfirm({ kind: 'scheduled', shredAfter: SHRED, cancelUntil: CANCEL }, true)
    expect(render(settled)).toContain('Deletion scheduled')
    expect(viewAfterKeep(lost, { kind: 'kept' })).toEqual({ kind: 'kept' })
  })

  test('a keep without an answer no longer claims the deletion is scheduled', () => {
    const html = render(viewAfterKeep(SCREENS[1], { kind: 'problem', problem: 'no-answer' }))
    expect(html).toContain('Deletion may still be scheduled')
    expect(html).toContain('If the deletion was not stopped')
  })

  test('kept: the account stays, and the result is announced', () => {
    expect(render({ kind: 'kept' })).toContain('Your account stays as it was')
    expect(render({ kind: 'kept' })).toContain('Change your email password and your Beebeeb password')
    expect(deleteConfirmAnnouncement({ kind: 'kept' })).toBe('Deletion cancelled. Your account stays.')
  })
})

/** Every file under src/ the entry reaches through relative imports. */
function importClosure(entry: string): string[] {
  const seen = new Set<string>()
  const queue = [entry]
  while (queue.length) {
    const file = queue.shift()!
    if (seen.has(file)) continue
    seen.add(file)
    for (const m of readFileSync(file, 'utf8').matchAll(/(?:from\s+|import\s*\(\s*|import\s+)['"](\.{1,2}\/[^'"]+)['"]/g)) {
      const base = path.resolve(path.dirname(file), m[1])
      const next = [`${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')].find((f) => existsSync(f))
      if (next) queue.push(next)
    }
  }
  return [...seen].map((f) => path.relative(SRC, f))
}

describe('the page is public and vault-free', () => {
  test('on the exact path, routed outside the sign-in and vault providers', () => {
    expect(isVaultFreePath('/account/delete/confirm')).toBe(true)
    expect(isVaultFreePath('/account/delete/confirm/')).toBe(true)
    expect(isVaultFreePath('/account/delete')).toBe(false)
    expect(isVaultFreePath('/account/delete/confirm/extra')).toBe(false)
    const app = readFileSync(path.join(SRC, 'app.tsx'), 'utf8')
    const vaultFree = app.slice(app.indexOf('function VaultFreePages'), app.indexOf('export function App'))
    expect(vaultFree).toContain('<Route path="/account/delete/confirm" element={<AccountDeleteConfirmPage />} />')
    expect(app).toContain('/^\\/account\\/delete\\/confirm(\\/|$)/')
  })

  test('its imports never reach the credentialed client or the crypto stack', () => {
    const closure = importClosure(path.join(SRC, 'pages/account-delete-confirm.tsx'))
    expect(closure).toContain('lib/account-delete-link.ts')
    for (const banned of ['lib/api.ts', 'components/auth-shell.tsx', 'lib/key-context.tsx', 'lib/crypto.ts']) {
      expect(closure).not.toContain(banned)
    }
  })
})
