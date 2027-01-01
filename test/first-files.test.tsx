// The first-files card: a dropped folder comes in whole, plain files go to the drive upload path,
// and the Pass button opens Pass in this tab.
import { beforeEach, describe, expect, test } from 'bun:test'
import { createElement, Fragment } from 'react'
import { readFileSync } from 'node:fs'
import ts from 'typescript-api'
import { preserveGlobals, setGlobal } from './helpers/scoped-global'
import { extractDroppedItems } from '../src/components/upload-zone'
import { readReturn } from '../src/account/return'
import { SIGNUP_STEP_LABELS } from '../src/components/onboarding/passkey-offer'
import { signupStep } from '../src/lib/onboarding/step-count'

preserveGlobals('window', 'localStorage')

const source = readFileSync(new URL('../src/components/onboarding/first-files.tsx', import.meta.url), 'utf8')
const ast = ts.createSourceFile('first-files.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
const body = ast.statements
  .filter((n) => !ts.isImportDeclaration(n))
  .map((n) => n.getText(ast).replace(/^export /, ''))
  .join('\n')
const compiled = ts.transpileModule(body, {
  compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 },
}).outputText

type Entry = Record<string, unknown>
const fileEntry = (fullPath: string): Entry => ({
  isFile: true,
  isDirectory: false,
  fullPath,
  file: (ok: (f: File) => void) => ok(new File(['x'], fullPath.split('/').pop()!)),
})
/** Each part is one `readEntries` answer. */
const folderEntry = (fullPath: string, parts: Entry[][]): Entry => ({
  isFile: false,
  isDirectory: true,
  fullPath,
  createReader: () => {
    let at = 0
    return {
      readEntries: (ok: (e: Entry[]) => void) => ok(at < parts.length ? parts[at++] : []),
    }
  },
})
const dropData = (entries: Entry[], files: File[] = []) =>
  ({ items: entries.map((e) => ({ webkitGetAsEntry: () => e })), files }) as unknown as DataTransfer

function pendingStore(userId = 'u1') {
  const store = new Map<string, string>([[`bb_first_files:${userId}`, 'pending']])
  return {
    store,
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  }
}

interface Mounted {
  tree: any
  onFiles: File[][]
  onFolderFiles: unknown[][]
  onShown: boolean[]
  unmount: () => void
}

function mountFirstFiles(opts: { pending?: boolean } = {}): Mounted {
  const onFiles: File[][] = []
  const onFolderFiles: unknown[][] = []
  const onShown: boolean[] = []
  const hooks: any[] = []
  let pendingEffects: Array<() => void> = []
  let cursor = 0
  let tree: any = null

  const same = (a: unknown[] | undefined, b: unknown[] | undefined) =>
    Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i])

  const bindings: Record<string, unknown> = {
    React: { createElement, Fragment },
    useState(initial: unknown) {
      const i = cursor++
      if (!(i in hooks)) hooks[i] = { kind: 'state', value: typeof initial === 'function' ? (initial as () => unknown)() : initial }
      const h = hooks[i]
      return [h.value, (next: unknown) => { h.value = typeof next === 'function' ? (next as (v: unknown) => unknown)(h.value) : next }]
    },
    useRef(initial: unknown) {
      const i = cursor++
      if (!(i in hooks)) hooks[i] = { kind: 'ref', current: initial }
      return hooks[i]
    },
    useCallback(fn: unknown) {
      return fn
    },
    useEffect(fn: () => void, deps: unknown[]) {
      const i = cursor++
      const prev = hooks[i]
      if (!prev) {
        hooks[i] = { kind: 'effect', deps }
        pendingEffects.push(fn)
      } else if (!same(prev.deps, deps)) {
        prev.deps = deps
        pendingEffects.push(fn)
      }
    },
    useAuth: () => ({ user: { user_id: 'u1' } }),
    AuthShellFrame: (p: { children?: unknown }) => createElement('shell', null, p.children),
    BBButton: 'button',
    Icon: 'icon',
    readReturn,
    extractDroppedItems,
    useBrowseFolders: () => ({ browseFolder: () => {}, HiddenFolderInput: () => null }),
    signupStep,
    SIGNUP_STEP_LABELS,
  }
  const Component = new Function(
    ...Object.keys(bindings),
    `${compiled}; return FirstFiles`,
  )(...Object.values(bindings)) as (props: unknown) => unknown

  const props = { onFiles: (files: File[]) => onFiles.push(files), onFolderFiles: (...args: unknown[]) => onFolderFiles.push(args), onShown: (shown: boolean) => onShown.push(shown) }

  function render() {
    for (;;) {
      cursor = 0
      pendingEffects = []
      tree = Component(props)
      if (pendingEffects.length === 0) break
      const fns = pendingEffects
      pendingEffects = []
      for (const fn of fns) fn()
    }
  }
  async function flush() {
    for (let i = 0; i < 10; i++) await Promise.resolve()
    await new Promise((r) => setTimeout(r, 0))
    render()
  }
  function all(node: any): any[] {
    if (node == null || typeof node === 'string' || typeof node === 'number') return []
    if (Array.isArray(node)) return node.flatMap(all)
    if (typeof node === 'object') {
      const out = [node]
      if (node.props && 'children' in node.props) out.push(...all(node.props.children))
      return out
    }
    return []
  }
  const byTestId = (id: string) => all(tree).find((n) => n.props?.['data-testid'] === id)

  setGlobal('localStorage', opts.pending === false ? { getItem: () => null, setItem() {}, removeItem() {} } : pendingStore())
  render()
  return {
    get tree() { return tree },
    onFiles,
    onFolderFiles,
    onShown,
    unmount() {},
    byTestId,
    render,
    flush,
  } as Mounted & { byTestId: (id: string) => any; render: () => void; flush: () => Promise<void> }
}

beforeEach(() => {
  setGlobal('window', { location: { href: '' } })
})

describe('a drop with a folder comes in whole', () => {
  test('a folder with a folder in it hands every path and file to the folder upload', async () => {
    const m = mountFirstFiles() as any
    const trip = folderEntry('/trip', [[folderEntry('/trip/deep', [[fileEntry('/trip/deep/b.jpg')]])]])
    m.byTestId('first-files-drop').props.onDrop({ preventDefault() {}, dataTransfer: dropData([trip]) })
    await m.flush()
    expect(m.onFiles).toEqual([])
    expect(m.onFolderFiles).toHaveLength(1)
    const [folderFiles, unreadable, emptyFolders] = m.onFolderFiles[0]
    expect((folderFiles as Array<{ relativePath: string }>).map((f) => f.relativePath)).toEqual(['trip/deep/b.jpg'])
    expect(unreadable).toEqual([])
    expect(emptyFolders).toEqual([])
    expect(m.tree).toBeNull()
    expect(m.onShown).toEqual([true, false])
  })

  test('files alone go to the file upload path, not the folder path', async () => {
    const m = mountFirstFiles() as any
    const files = [new File(['a'], 'a.txt'), new File(['b'], 'b.txt')]
    const data = dropData(files.map((f) => fileEntry(`/${f.name}`)), files)
    m.byTestId('first-files-drop').props.onDrop({ preventDefault() {}, dataTransfer: data })
    await m.flush()
    expect(m.onFolderFiles).toEqual([])
    expect(m.onFiles).toHaveLength(1)
    expect(m.onFiles[0].map((f) => f.name)).toEqual(['a.txt', 'b.txt'])
    expect(m.tree).toBeNull()
  })

  test('an empty folder is handed over so it is made empty', async () => {
    const m = mountFirstFiles() as any
    m.byTestId('first-files-drop').props.onDrop({ preventDefault() {}, dataTransfer: dropData([folderEntry('/new', [])]) })
    await m.flush()
    expect(m.onFiles).toEqual([])
    expect(m.onFolderFiles).toEqual([[[], [], ['new']]])
    expect(m.tree).toBeNull()
  })
})

describe('the card buttons', () => {
  test('Import passwords into Pass closes the card and opens Pass in this tab', () => {
    const m = mountFirstFiles() as any
    expect(m.onShown).toEqual([true])
    m.byTestId('first-files-pass').props.onClick()
    m.render()
    expect((globalThis as any).window.location.href).toBe('https://pass.beebeeb.io/')
    expect(m.tree).toBeNull()
    expect(m.onShown).toEqual([true, false])
  })

  test('on a computer: Choose a folder sits beside Choose files, no Choose photos', () => {
    const m = mountFirstFiles() as any
    expect(m.byTestId('first-files-choose')).toBeTruthy()
    expect(m.byTestId('first-files-choose-folder')).toBeTruthy()
    expect(m.byTestId('first-files-choose-photos')).toBeUndefined()
    expect(m.byTestId('first-files-choose-folder').props.onClick).toBeTypeOf('function')
  })

  test('a phone: Choose photos opens the image and video picker, no drop zone', () => {
    setGlobal('window', {
      location: { href: '' },
      matchMedia: (q: string) => ({ matches: q === '(pointer: coarse) and (max-width: 767px)', media: q, addEventListener() {}, removeEventListener() {} }),
    })
    const m = mountFirstFiles() as any
    expect(m.byTestId('first-files-drop')).toBeUndefined()
    expect(m.byTestId('first-files-choose-photos')).toBeTruthy()
    expect(m.byTestId('first-files-choose')).toBeTruthy()
    expect(m.byTestId('first-files-open-drive')).toBeTruthy()
    expect(m.byTestId('first-files-photo-input').props.accept).toBe('image/*,video/*')
  })

  test('Open Drive closes the card without leaving the page', () => {
    const m = mountFirstFiles() as any
    m.byTestId('first-files-open-drive').props.onClick()
    m.render()
    expect((globalThis as any).window.location.href).toBe('')
    expect(m.tree).toBeNull()
  })

  test('without the pending flag the card is never there and says so once', () => {
    const m = mountFirstFiles({ pending: false }) as any
    expect(m.tree).toBeNull()
    expect(m.onShown).toEqual([false])
  })
})
