/** Lifting your own freeze asks for the password or a passkey first and sends that proof along. */
import { afterEach, describe, expect, test } from 'bun:test'
import { createElement, Fragment } from 'react'
import { readFileSync } from 'node:fs'
import ts from 'typescript-api'
import { ApiError, unfreezeAccount } from '../src/lib/api'

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

test('the request carries the confirm token', async () => {
  const calls: { url: string; init?: RequestInit }[] = []
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), init })
    return new Response(JSON.stringify({ frozen: false }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as unknown as typeof fetch

  expect(await unfreezeAccount('proof')).toEqual({ frozen: false })
  expect(calls).toHaveLength(1)
  expect(calls[0].url).toContain('/api/v1/me/unfreeze')
  expect(calls[0].init?.method).toBe('POST')
  expect((calls[0].init?.headers as Record<string, string>)['X-Confirm-Token']).toBe('proof')
})

describe('the card on the privacy page', () => {
  function mount() {
    const source = readFileSync(new URL('../src/pages/settings/privacy.tsx', import.meta.url), 'utf8')
    const ast = ts.createSourceFile('privacy.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
    const card = ast.statements.find((n) => ts.isFunctionDeclaration(n) && n.name?.text === 'RestrictProcessingCard')
    if (!card) throw new Error('RestrictProcessingCard not found')
    const code = ts.transpileModule(card.getText(ast), {
      compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 },
    }).outputText
    const states: unknown[] = []
    const sent: unknown[] = []
    let cursor = 0
    let tree: any
    const bindings = {
      React: { createElement, Fragment },
      useState(initial: unknown) {
        const i = cursor++
        if (!(i in states)) states[i] = initial
        return [states[i], (next: unknown) => { states[i] = next }]
      },
      useCallback: (fn: unknown) => fn,
      useToast: () => ({ showToast: () => {} }),
      useAuth: () => ({ refreshUser: async () => {} }),
      useFrozen: () => ({ isFrozen: true }),
      freezeAccount: async () => {},
      unfreezeAccount: async (token: unknown) => { sent.push(token) },
      userFriendlyError: String,
      ApiError,
      Card: 'card',
      BBButton: 'bb-button',
      Icon: 'icon',
      StepUpAuth: 'step-up',
    }
    const Component = new Function(...Object.keys(bindings), `${code}; return RestrictProcessingCard`)(...Object.values(bindings))
    const render = () => { cursor = 0; tree = Component() }
    const elements = (node: any): any[] =>
      Array.isArray(node) ? node.flatMap(elements) : node?.props ? [node, ...elements(node.props.children)] : []
    const find = (type: string) => elements(tree).find((n) => n.type === type)
    render()
    return { sent, find, render }
  }

  test('the button only opens the question; closing it sends nothing', () => {
    const m = mount()
    expect(m.find('step-up').props.open).toBe(false)
    m.find('bb-button').props.onClick()
    m.render()
    expect(m.find('step-up').props.open).toBe(true)
    m.find('step-up').props.onClose()
    m.render()
    expect(m.find('step-up').props.open).toBe(false)
    expect(m.sent).toEqual([])
  })

  test('the proof goes along with the one request', async () => {
    const m = mount()
    m.find('bb-button').props.onClick()
    m.render()
    m.find('step-up').props.onConfirmed('proof', 'password')
    for (let i = 0; i < 5; i++) await Promise.resolve()
    m.render()
    expect(m.sent).toEqual(['proof'])
    expect(m.find('step-up').props.open).toBe(false)
    expect(m.find('bb-button').props.disabled).toBe(false)
  })
})
