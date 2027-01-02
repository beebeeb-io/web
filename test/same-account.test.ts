// Erasing all files and deleting the account ask who is signed in before the password window opens
// and again right before the request goes out. Controlled hooks run the real handlers.
import { describe, expect, test } from 'bun:test'
import { createElement, Fragment } from 'react'
import { readFileSync } from 'node:fs'
import ts from 'typescript-api'
import { ApiError } from '../packages/shared/src/api/errors'
import { requestAccountDeletion, resendAccountDeletion } from '../src/lib/api-account'
import * as secondFactor from '../src/lib/delete-second-factor'
import * as eraseRequest from '../src/lib/erase-request'
import { postEraseRequestOnce, type OnceDeps } from '../src/lib/erase-request-transport'
import { OTHER_ACCOUNT_TEXT, readForAccount, sameAccountOrThrow } from '../src/lib/same-account'
import { userFriendlyError } from '../src/lib/user-friendly-error'

const SENTENCE = 'Another account signed in on this browser. Reload the page.'
const TROUBLE = 'Beebeeb is having trouble. Try again in a moment.'
const ME = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'

/** The file without its imports, and the names those imports bind. */
function load(file: string) {
  const source = readFileSync(new URL(`../src/components/${file}`, import.meta.url), 'utf8')
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const imported: string[] = []
  const body: string[] = []
  for (const n of ast.statements) {
    if (!ts.isImportDeclaration(n)) {
      body.push(n.getText(ast).replace(/^export /, ''))
      continue
    }
    const named = n.importClause?.namedBindings
    if (named && ts.isNamedImports(named)) for (const el of named.elements) imported.push(el.name.text)
  }
  const compiled = ts.transpileModule(body.join('\n'), {
    compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 },
  }).outputText
  return { compiled, imported }
}

/** Runs one exported function of the file with its own hook state. A name without a stand-in is a tag. */
function mount(file: string, name: string, standIns: Record<string, unknown>) {
  const { compiled, imported } = load(file)
  const hooks: any[] = []
  let effects: Array<() => unknown> = []
  let cursor = 0
  let result: any
  const bindings: Record<string, unknown> = {
    ...Object.fromEntries(imported.map((n) => [n, n])),
    React: { createElement, Fragment },
    useState(initial: unknown) {
      const i = cursor++
      if (!(i in hooks)) hooks[i] = { value: typeof initial === 'function' ? initial() : initial }
      const h = hooks[i]
      return [h.value, (next: unknown) => { h.value = typeof next === 'function' ? next(h.value) : next }]
    },
    useRef(initial: unknown) {
      const i = cursor++
      if (!(i in hooks)) hooks[i] = { current: initial }
      return hooks[i]
    },
    useCallback: (fn: unknown) => fn,
    useMemo: (make: () => unknown) => make(),
    // Every effect runs once, on mount.
    useEffect(fn: () => unknown) {
      const i = cursor++
      if (i in hooks) return
      hooks[i] = {}
      effects.push(fn)
    },
    ...standIns,
  }
  const run = new Function(...Object.keys(bindings), `${compiled}; return ${name}`)(...Object.values(bindings))
  const render = () => {
    cursor = 0
    result = run({})
    const due = effects
    effects = []
    for (const fn of due) fn()
  }
  const flush = async () => {
    for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0))
    render()
  }
  render()
  return { flush, get result() { return result } }
}

function find(node: any, type: string, props: Record<string, unknown> = {}): any {
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = find(child, type, props)
      if (hit) return hit
    }
    return undefined
  }
  if (!node?.props) return undefined
  if (node.type === type && Object.entries(props).every(([k, v]) => node.props[k] === v)) return node
  return find(node.props.children, type, props)
}

/** Who the server says is signed in, question by question; an error is a question that failed. */
type Answers = Array<string | Error>

function line(answers: Answers, body: unknown) {
  const sent: Array<{ url: string; headers: Record<string, string> }> = []
  const left = [...answers]
  const deps: OnceDeps = {
    apiUrl: 'http://test.local',
    token: null,
    fetchImpl: (async (url: string, init: RequestInit) => {
      sent.push({ url, headers: init.headers as Record<string, string> })
      return new Response(JSON.stringify(body), { status: 200 })
    }) as unknown as typeof fetch,
  }
  const check = (userId: string | null | undefined) =>
    sameAccountOrThrow(userId, async () => {
      const next = left.shift()
      if (next === undefined) throw new Error('asked once too often')
      if (next instanceof Error) throw next
      return { user_id: next }
    })
  return { sent, deps, check, left }
}

const useAuth = () => ({ user: { user_id: ME, email: 'me@example.test', totp_enabled: false } })

function mountErase(answers: Answers, reader = ME) {
  const l = line(answers, {
    created: true,
    request: {
      id: '33333333-3333-4333-8333-333333333333',
      requested_at: '2026-10-18T10:00:00Z',
      due_at: null,
      item_count: 3,
      cancellable: true,
      verified: false,
      verify_expires_at: '2026-10-19T10:00:00Z',
    },
  })
  const m = mount('vault-locked-no-key.tsx', 'VaultLockedNoKey', {
    ...eraseRequest,
    attachEraseRefresh: () => () => {},
    ApiError,
    userFriendlyError,
    useAuth,
    useKeys: () => ({ discardStalePasswordVault: async () => false }),
    useNavigate: () => () => {},
    useDeleteRequest: () => ({ scheduled: null, sent: null, error: null, sending: false, stopping: false, dialogs: null }),
    sharedEraseStatus: { invalidate() {} },
    getEraseRequest: async () => ({ request: null, live_items: 3, cooldown_hours: 72, trash_retention_days: 30, last_executed: null }),
    sameAccountOrThrow: l.check,
    OTHER_ACCOUNT_TEXT,
    readForAccount: (userId: string, read: () => Promise<unknown>) => readForAccount(userId, read, async () => ({ user_id: reader })),
    postEraseRequestOnce: (count: number, token: string, deps: OnceDeps) => postEraseRequestOnce(count, token, { ...deps, ...l.deps }),
  })
  const card = () => find(m.result, 'EraseRequestCard').props
  const password = () => find(m.result, 'StepUpAuth').props
  return {
    ...l,
    card,
    password,
    flush: m.flush,
    async ask() {
      await m.flush()
      card().onTypedChange('3')
      await m.flush()
      card().onRequest()
      await m.flush()
    },
  }
}

function mountDelete(answers: Answers) {
  const l = line(answers, { email_link_sent: true, link_expires_at: null })
  const m = mount('delete-request.tsx', 'useDeleteRequest', {
    ...secondFactor,
    ApiError,
    userFriendlyError,
    useAuth,
    useToast: () => ({ showToast() {} }),
    useScheduledDeletion: () => null,
    useRequestedDeletion: () => null,
    accountDeletion: { refresh: async () => null },
    sameAccountOrThrow: l.check,
    requestAccountDeletion: (token: string, code: string | undefined, known: boolean, deps: OnceDeps) =>
      requestAccountDeletion(token, code, known, { ...deps, ...l.deps }),
    resendAccountDeletion: (deps: OnceDeps) => resendAccountDeletion({ ...deps, ...l.deps }),
  })
  return {
    ...l,
    flush: m.flush,
    state: () => m.result,
    password: () => find(m.result.dialogs, 'StepUpAuth', { submitLabel: 'Continue' }).props,
  }
}

describe('sameAccountOrThrow', () => {
  test('the same account passes', async () => {
    await expect(sameAccountOrThrow(ME, async () => ({ user_id: ME }))).resolves.toBeUndefined()
  })
  test('another account, or a page without one, gets the sentence', async () => {
    expect(OTHER_ACCOUNT_TEXT).toBe(SENTENCE)
    for (const shown of [OTHER, null, undefined]) {
      await expect(sameAccountOrThrow(shown, async () => ({ user_id: ME }))).rejects.toThrow(SENTENCE)
    }
  })
  test('a failed question throws its own error', async () => {
    const failed = new ApiError('down', 503)
    await expect(sameAccountOrThrow(ME, async () => { throw failed })).rejects.toBe(failed)
  })
})

describe('erasing all files', () => {
  test('the status of another account is not shown', async () => {
    const mine = mountErase([])
    await mine.flush()
    expect(mine.card().card).not.toBeNull()
    expect(mine.card().loadError).toBe('')

    const theirs = mountErase([], OTHER)
    await theirs.flush()
    expect(theirs.card().card).toBeNull()
    expect(theirs.card().loadError).toBe(SENTENCE)
  })
  test('another account before the password window: it stays closed and nothing is sent', async () => {
    const m = mountErase([OTHER])
    await m.ask()
    expect(m.password().open).toBe(false)
    expect(m.card().error).toBe(SENTENCE)
    expect(m.card().busy).toBe(false)
    expect(m.sent).toEqual([])
  })
  test('another account right before the request: nothing is sent', async () => {
    const m = mountErase([ME, OTHER])
    await m.ask()
    expect(m.password().open).toBe(true)
    m.password().onConfirmed('tok')
    await m.flush()
    expect(m.card().error).toBe(SENTENCE)
    expect(m.card().busy).toBe(false)
    expect(m.sent).toEqual([])
  })
  test('a failed question is shown and nothing is sent', async () => {
    const m = mountErase([new ApiError('down', 503)])
    await m.ask()
    expect(m.password().open).toBe(false)
    expect(m.card().error).toBe(TROUBLE)
    expect(m.sent).toEqual([])
  })
  test('the same account: one request that names it', async () => {
    const m = mountErase([ME, ME])
    await m.ask()
    m.password().onConfirmed('tok')
    await m.flush()
    expect(m.card().error).toBe('')
    expect(m.left).toEqual([])
    expect(m.sent.map((s) => s.url)).toEqual(['http://test.local/api/v1/account/erase-request'])
    expect(m.sent[0].headers['X-Beebeeb-Expected-User']).toBe(ME)
    expect(m.sent[0].headers['X-Confirm-Token']).toBe('tok')
  })
})

describe('deleting the account', () => {
  test('another account before the password window: it stays closed and nothing is sent', async () => {
    const m = mountDelete([OTHER])
    m.state().ask()
    await m.flush()
    expect(m.password().open).toBe(false)
    expect(m.state().error).toEqual({ message: SENTENCE })
    expect(m.state().sending).toBe(false)
    expect(m.sent).toEqual([])
  })
  test('another account right before the request: nothing is sent', async () => {
    const m = mountDelete([ME, OTHER])
    m.state().ask()
    await m.flush()
    expect(m.password().open).toBe(true)
    m.password().onConfirmed('tok', 'password')
    await m.flush()
    expect(m.state().error).toEqual({ message: SENTENCE })
    expect(m.state().sent).toBeNull()
    expect(m.sent).toEqual([])
  })
  test('the same account: one request that names it', async () => {
    const m = mountDelete([ME, ME])
    m.state().ask()
    await m.flush()
    m.password().onConfirmed('tok', 'password')
    await m.flush()
    expect(m.state().error).toBeNull()
    expect(m.state().sent).toEqual({ linkExpiresAt: null })
    expect(m.sent.map((s) => s.url)).toEqual(['http://test.local/api/v1/auth/account/delete-request'])
    expect(m.sent[0].headers['X-Beebeeb-Expected-User']).toBe(ME)
  })
  test('a new link asks too', async () => {
    const other = mountDelete([OTHER])
    other.state().askNewLink()
    await other.flush()
    expect(other.state().error).toEqual({ message: SENTENCE })
    expect(other.sent).toEqual([])

    const same = mountDelete([ME])
    same.state().askNewLink()
    await same.flush()
    expect(same.sent.map((s) => s.url)).toEqual(['http://test.local/api/v1/auth/account/delete-resend'])
    expect(same.sent[0].headers['X-Beebeeb-Expected-User']).toBe(ME)
  })
})
