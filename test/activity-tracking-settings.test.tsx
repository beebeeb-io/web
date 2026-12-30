// Controlled hooks execute the production handlers. Browser focus/layout is a release check.
import { describe, expect, test } from 'bun:test'
import { createElement, Fragment } from 'react'
import { readFileSync } from 'node:fs'
import ts from 'typescript-api'
import { ApiError } from '../packages/shared/src/api/errors'
import * as words from '../src/lib/activity-words'

const source = readFileSync(new URL('../src/components/settings/activity-tracking.tsx', import.meta.url), 'utf8')
const ast = ts.createSourceFile('tracking.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
/** Everything in the file but its imports, which are the bindings below. */
const body = ast.statements.filter(n => !ts.isImportDeclaration(n)).map(n => n.getText(ast).replace(/^export /, '')).join('\n')
const compiled = ts.transpileModule(body, {
  compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 },
}).outputText

/** `fail`: what a save is refused with. `after`: what the server says once a save was tried. */
function mount(initial: boolean, fail?: Error, loadFailures = 0, after: boolean | Error = initial) {
  const states: unknown[] = [], writes: boolean[] = [], tokens: unknown[] = [], toasts: unknown[] = []
  let cursor = 0, tree: any, effectDeps: unknown[] | undefined
  /** What the settings pages know in memory, for this mount only. */
  let value: any, failed: unknown = null
  const bindings = {
    React: { createElement, Fragment },
    useState(value: unknown) {
      const i = cursor++
      if (!(i in states)) states[i] = value
      return [states[i], (next: unknown) => { states[i] = typeof next === 'function' ? next(states[i]) : next }]
    },
    useEffect(fn: () => void, deps: unknown[]) {
      if (!effectDeps || deps.some((value, i) => value !== effectDeps![i])) { effectDeps = [...deps]; fn() }
    },
    useCallback: (fn: unknown) => fn,
    useKnown(_key: string, read: () => Promise<unknown>) {
      const reload = () => read().then((v) => { value = v; failed = null }, (e) => { failed = e })
      bindings.useEffect(() => { void reload() }, [])
      return { value, loading: value === undefined && failed === null, error: failed, reload }
    },
    known: () => value,
    knownEpoch: () => null,
    remember: (_epoch: unknown, _key: string, next: unknown) => { value = next },
    forgetKnown: () => {},
    useToast: () => ({ showToast: (toast: unknown) => toasts.push(toast) }),
    getTrackingPreference: async () => { 
      if (loadFailures-- > 0) throw Error('offline')
      if (writes.length === 0) return { tracking_opted_in: initial }
      if (after instanceof Error) throw after
      return { tracking_opted_in: after }
    },
    setTrackingPreference: async (on: boolean, token?: string) => { writes.push(on); tokens.push(token); if (fail) throw fail },
    BBButton: 'button', BBToggle: 'toggle', Icon: 'icon', SettingsRow: 'row', StepUpAuth: 'stepup', ApiError,
    ...words,
  }
  const Component = new Function(...Object.keys(bindings), `${compiled}; return ActivityTrackingSettings`)(...Object.values(bindings))
  function render() { cursor = 0; tree = Component() }
  function elements(node: any): any[] {
    if (Array.isArray(node)) return node.flatMap(elements)
    return node?.props ? [node, ...elements(node.props.children)] : []
  }
  const find = (type: string, label?: string) => elements(tree).find(n => n.type === type && (!label || n.props.children === label))
  async function flush() { render(); for (let i = 0; i < 8; i++) await Promise.resolve(); render() }
  render()
  return { writes, tokens, toasts, find, flush, render }
}

describe('activity tracking says in one sentence what it keeps', () => {
  test('the turned-on text is the exact sentence', () => {
    expect(words.TURNED_ON).toBe(
      'Keeps your sign-ins (shortened IP address and device, and the country when you approve a device) and what you do in your account (uploads, downloads, shares, deletes, security changes), never what is in the files. File names stay encrypted. You can turn this off at any time.',
    )
  })
})

describe('activity tracking keeps the existing consent boundary', () => {
  test('turning off requires confirmation; cancel writes nothing', async () => {
    const m = mount(true); await m.flush()
    m.find('toggle').props.onChange(false); m.render()
    expect(m.writes).toEqual([])
    expect(m.find('toggle').props.on).toBe(true)
    m.find('button', 'Cancel').props.onClick(); m.render()
    expect(m.writes).toEqual([])
    expect(m.find('button', words.TURN_OFF_BUTTON)).toBeUndefined()
    expect(m.find('stepup').props.open).toBe(false)
  })
  test('confirmation sends one false preference update', async () => {
    const m = mount(true); await m.flush()
    m.find('toggle').props.onChange(false); m.render()
    m.find('button', words.TURN_OFF_BUTTON).props.onClick(); await m.flush()
    expect(m.writes).toEqual([])
    expect(m.find('toggle').props.on).toBe(true)
    expect(m.find('stepup').props.open).toBe(true)
    expect(m.find('stepup').props.description).toBe(words.TURN_OFF_CONFIRM)
    m.find('stepup').props.onConfirmed('tok'); await m.flush()
    expect(m.writes).toEqual([false])
    expect(m.tokens).toEqual(['tok'])
    expect(m.find('stepup').props.open).toBe(false)
    expect(m.find('toggle').props.on).toBe(false)
    expect(m.find('toggle').props.disabled).toBe(false)
  })
  test('a failed save restores the previous consent and reports the error', async () => {
    for (const initial of [false, true]) {
      const m = mount(initial, Error('offline')); await m.flush()
      m.find('toggle').props.onChange(!initial); m.render()
      if (initial) {
        m.find('button', words.TURN_OFF_BUTTON).props.onClick(); m.render()
        m.find('stepup').props.onConfirmed('tok')
      }
      await m.flush()
      expect(m.writes).toEqual([!initial])
      expect(m.find('toggle').props.on).toBe(initial)
      expect(m.toasts).toHaveLength(1)
    }
  })
  async function refused(fail: Error, after: boolean | Error) {
    const m = mount(true, fail, 0, after); await m.flush()
    m.find('toggle').props.onChange(false); m.render()
    m.find('button', words.TURN_OFF_BUTTON).props.onClick(); m.render()
    m.find('stepup').props.onConfirmed('tok'); await m.flush()
    expect(m.writes).toEqual([false])
    expect(m.find('toggle').props.disabled).toBe(false)
    return m
  }
  const expired = () => new ApiError('Confirm again', 403, 'confirmation_required')
  test('a confirmation that is no longer valid is asked again, without a message', async () => {
    const m = await refused(expired(), true)
    expect(m.find('toggle').props.on).toBe(true)
    expect(m.find('stepup').props.open).toBe(true)
    expect(m.find('stepup').props.description).toBe(words.TURN_OFF_AGAIN)
    expect(m.toasts).toEqual([])
  })
  test('a refusal while the server says it is off leaves it off, without a message', async () => {
    for (const fail of [expired(), Error('offline')]) {
      const m = await refused(fail, false)
      expect(m.find('toggle').props.on).toBe(false)
      expect(m.find('stepup').props.open).toBe(false)
      expect(m.toasts).toEqual([])
    }
  })
  test('when the server cannot say how it stands, no switch says it either', async () => {
    for (const initial of [false, true]) {
      const m = mount(initial, Error('offline'), 0, Error('offline')); await m.flush()
      m.find('toggle').props.onChange(!initial); m.render()
      if (initial) {
        m.find('button', words.TURN_OFF_BUTTON).props.onClick(); m.render()
        m.find('stepup').props.onConfirmed('tok')
      }
      await m.flush()
      expect(m.writes).toEqual([!initial])
      expect(m.find('toggle')).toBeUndefined()
      expect(m.find('button', 'Try again')).toBeDefined()
      expect(m.find('stepup').props.open).toBe(false)
      expect(m.toasts).toEqual([])
    }
  })
  test('turning on that was saved while its answer was lost stays on, without a message', async () => {
    const m = mount(false, Error('offline'), 0, true); await m.flush()
    m.find('toggle').props.onChange(true); await m.flush()
    expect(m.find('toggle').props.on).toBe(true)
    expect(m.toasts).toEqual([])
  })
  test('a failed load offers retry without claiming tracking is disabled', async () => {
    const m = mount(true, undefined, 1); await m.flush()
    expect(m.find('toggle')).toBeUndefined()
    expect(m.writes).toEqual([])
    m.find('button', 'Try again').props.onClick(); await m.flush()
    expect(m.find('toggle').props.on).toBe(true)
    expect(m.writes).toEqual([])
  })

})
