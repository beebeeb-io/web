/**
 * Dropping on a file request: plain files and folders.
 *
 * A folder is read in the same tick as the drop, its files are added under
 * their own names, and the person is told what happened to the folder and to
 * anything the browser could not read. The path of the folder is never added.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import React from 'react'
import { preserveGlobals } from './helpers/scoped-global'
import { mockModuleScoped } from './helpers/scoped-module-mock'

preserveGlobals('window', 'document', 'navigator')

const requestInfo = {
  title: 'Send me your photos',
  description: null,
  max_files: 3,
  files_received: 0,
  max_total_bytes: null,
  total_bytes_received: 0,
  expires_at: null,
}

await mockModuleScoped('../src/lib/api', import.meta.dir, (real: Record<string, unknown>) => ({
  ...real,
  getFileRequestPublic: async () => ({ ...requestInfo }),
}))
await mockModuleScoped('../src/lib/crypto', import.meta.dir, (real: Record<string, unknown>) => ({
  ...real,
  initCrypto: async () => {},
}))

type Listener = (event: unknown) => void

interface FakeNode {
  nodeType: number
  tagName: string | undefined
  children: FakeNode[]
  parentNode: FakeNode | null
  textContent: string
  nodeValue: string | null
  addEventListener(type: string, listener: Listener): void
  removeEventListener(type: string, listener: Listener): void
  fire(type: string, event: unknown): void
  [key: string]: unknown
}

function makeDom() {
  const created: FakeNode[] = []
  function makeNode(tag: string): FakeNode {
    const children: FakeNode[] = []
    const listeners = new Map<string, Set<Listener>>()
    const node: FakeNode = {
      nodeType: tag === '#text' ? 3 : tag === '#comment' ? 8 : 1,
      tagName: tag.startsWith('#') ? undefined : tag.toUpperCase(),
      nodeName: tag === '#text' ? '#text' : tag.toUpperCase(),
      children,
      childNodes: children,
      parentNode: null,
      ownerDocument: null,
      appendChild(c: FakeNode) { c.parentNode = node; children.push(c); return c },
      removeChild(c: FakeNode) {
        const i = children.indexOf(c)
        if (i >= 0) children.splice(i, 1)
        c.parentNode = null
        return c
      },
      insertBefore(c: FakeNode, ref: FakeNode | null) {
        if (!ref) { children.push(c); c.parentNode = node; return c }
        const i = children.indexOf(ref)
        if (i >= 0) children.splice(i, 0, c)
        else children.push(c)
        c.parentNode = node
        return c
      },
      remove() { node.parentNode?.removeChild(node) },
      setAttribute() {}, getAttribute() { return null }, removeAttribute() {},
      addEventListener(type: string, listener: Listener) {
        if (!listeners.has(type)) listeners.set(type, new Set())
        listeners.get(type)!.add(listener)
      },
      removeEventListener(type: string, listener: Listener) {
        listeners.get(type)?.delete(listener)
      },
      fire(type: string, event: unknown) {
        for (const listener of [...(listeners.get(type) ?? [])]) listener(event)
      },
      style: {}, dataset: {},
      get firstChild() { return children[0] ?? null },
      get nextSibling() {
        const p = node.parentNode
        if (!p) return null
        const i = p.children.indexOf(node)
        return i >= 0 ? p.children[i + 1] ?? null : null
      },
      contains(other: FakeNode) { return other === node || children.includes(other) },
      focus() {}, blur() {},
      _text: '',
      get textContent(): string {
        if (node._text) return node._text as string
        return children.map((c) => c.textContent as string).join('')
      },
      set textContent(v: string) {
        node._text = v
        if (v === '') children.length = 0
      },
      get nodeValue() { return node._text as string },
      set nodeValue(v: string) { node._text = v },
    }
    created.push(node)
    return node
  }
  const doc: Record<string, unknown> = {
    nodeType: 9,
    createElement: (t: string) => makeNode(t),
    createElementNS: (_ns: string, t: string) => makeNode(t),
    createTextNode: (t: string) => { const n = makeNode('#text'); n.textContent = t; return n },
    createComment: (t: string) => makeNode('#comment'),
    createDocumentFragment: () => makeNode('#fragment'),
    addEventListener() {}, removeEventListener() {},
  }
  const hash = `#${Buffer.from(new Uint8Array(32).fill(7)).toString('base64url')}`
  const win: Record<string, unknown> = {
    event: undefined,
    addEventListener() {}, removeEventListener() {},
    document: doc,
    HTMLIFrameElement: function HTMLIFrameElement() {},
    matchMedia: (q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} }),
    location: { hash, href: `http://localhost/r/tok${hash}`, pathname: '/r/tok', search: '', origin: 'http://localhost', reload() {} },
    navigator: { onLine: true, userAgent: 'bun-test' },
  }
  doc.defaultView = win
  const container = makeNode('div')
  container.ownerDocument = doc
  doc.activeElement = container
  const body = makeNode('body')
  body.ownerDocument = doc
  doc.body = body
  return { doc, win, container, created }
}

function installDom() {
  const dom = makeDom()
  const g = globalThis as Record<string, unknown>
  g.window = dom.win
  g.document = dom.doc
  g.navigator = { onLine: true, userAgent: 'bun-test' }
  return dom
}

type Entry = Record<string, unknown>
const fileEntry = (fullPath: string, readable = true): Entry => ({
  isFile: true, isDirectory: false, fullPath,
  file: (ok: (f: File) => void, fail: (e: Error) => void) =>
    readable ? ok(new File(['x'], fullPath.split('/').pop()!)) : fail(new Error('NotReadableError')),
})
const folderEntry = (fullPath: string, parts: Entry[][]): Entry => ({
  isFile: false, isDirectory: true, fullPath,
  createReader: () => {
    let at = 0
    return {
      readEntries: (ok: (e: Entry[]) => void, fail: (e: Error) => void) => {
        const part = at < parts.length ? parts[at++] : []
        if (part) ok(part)
        else fail(new Error('NotReadableError'))
      },
    }
  },
})
const dropWith = (entries: Entry[], plainFiles: File[] = []) => ({
  files: plainFiles,
  items: entries.map((e) => ({ webkitGetAsEntry: () => e })),
}) as unknown as DataTransfer

async function tick(times = 3): Promise<void> {
  for (let i = 0; i < times; i++) await new Promise((r) => setTimeout(r, 5))
}

async function waitFor(cond: () => boolean, label: string, tries = 400): Promise<void> {
  for (let i = 0; i < tries; i++) {
    if (cond()) return
    await tick(1)
  }
  throw new Error(`timed out waiting for ${label}`)
}

interface Rendered {
  text: () => string
  drop: (data: DataTransfer) => void
  unmount: () => void
}

let rendered: Rendered | null = null

afterEach(async () => {
  rendered?.unmount()
  rendered = null
  await tick(4)
})

beforeEach(() => {
  requestInfo.max_files = 3
  requestInfo.files_received = 0
})

async function renderPage(): Promise<Rendered> {
  const { container, created } = installDom()
  const rr = (await import('react-router-dom')) as unknown as {
    MemoryRouter: React.FC<{ initialEntries?: string[]; children?: React.ReactNode }>
    Routes: React.FC<{ children?: React.ReactNode }>
    Route: React.FC<{ path: string; element: React.ReactNode }>
  }
  const client = (await import('react-dom/client')) as unknown as {
    createRoot(node: unknown): { render(node: unknown): void; unmount(): void }
  }
  const { UploadRequestPage } = (await import('../src/pages/upload-request')) as unknown as {
    UploadRequestPage: React.FC
  }
  const root = client.createRoot(container)
  root.render(
    React.createElement(rr.MemoryRouter, { initialEntries: ['/r/tok'] },
      React.createElement(rr.Routes, null,
        React.createElement(rr.Route, { path: '/r/:token', element: React.createElement(UploadRequestPage) }))),
  )
  const text = () => container.textContent as string
  const drop = (data: DataTransfer) => {
    // The page puts its drop listener on the drop zone div.
    for (const node of created) {
      if (node === container) continue
      node.fire('drop', { preventDefault() {}, dataTransfer: data })
    }
  }
  const r = { text, drop, unmount: () => root.unmount() }
  rendered = r
  await waitFor(() => text().includes('Drop '), 'the upload form to render')
  await tick(1)
  return r
}

describe('a drop on a file request', () => {
  test('plain files are added without a folder notice', async () => {
    const page = await renderPage()
    page.drop(dropWith([fileEntry('/a.jpg')], [new File(['x'], 'a.jpg')]))
    await waitFor(() => page.text().includes('a.jpg'), 'the dropped file to be listed')
    expect(page.text()).toContain('a.jpg')
    expect(page.text()).not.toContain('The folder itself is not sent.')
  }, 15_000)

  test('a folder adds its files under their own names and says the folder is not sent', async () => {
    const page = await renderPage()
    page.drop(dropWith([folderEntry('/trip', [[fileEntry('/trip/a.jpg'), fileEntry('/trip/b.jpg')]])]))
    await waitFor(
      () => page.text().includes('The files in the folder were added. The folder itself is not sent.'),
      'the folder notice',
    )
    const t = page.text()
    expect(t).toContain('a.jpg')
    expect(t).toContain('b.jpg')
    expect(t).not.toContain('trip/a.jpg')
    expect(t).not.toContain('trip')
  }, 15_000)

  test('files that could not be read are counted behind the folder notice, one and more than one', async () => {
    const page = await renderPage()
    page.drop(dropWith([folderEntry('/trip', [[fileEntry('/trip/a.jpg'), fileEntry('/trip/locked.jpg', false)]])]))
    await waitFor(
      () => page.text().includes('1 file could not be read.'),
      'the one unreadable file notice',
    )
    expect(page.text()).toContain('The files in the folder were added. The folder itself is not sent. 1 file could not be read.')

    page.unmount()
    rendered = null
    await tick(4)
    requestInfo.max_files = 5
    const page2 = await renderPage()
    page2.drop(dropWith([folderEntry('/trip', [[fileEntry('/trip/a.jpg'), fileEntry('/trip/x.jpg', false), fileEntry('/trip/y.jpg', false)]])]))
    await waitFor(
      () => page2.text().includes('2 files could not be read.'),
      'the two unreadable files notice',
    )
    expect(page2.text()).toContain('The files in the folder were added. The folder itself is not sent. 2 files could not be read.')
  }, 15_000)

  test('an empty folder says so', async () => {
    const page = await renderPage()
    page.drop(dropWith([folderEntry('/trip', [[]])]))
    await waitFor(() => page.text().includes('This folder is empty.'), 'the empty folder notice')
    expect(page.text()).toContain('This folder is empty.')
  }, 15_000)

  test('the notice about too many files goes first', async () => {
    requestInfo.max_files = 1
    const page = await renderPage()
    page.drop(dropWith([folderEntry('/trip', [[fileEntry('/trip/a.jpg'), fileEntry('/trip/b.jpg')]])]))
    await waitFor(
      () => page.text().includes("1 of 2 files added. This request can't take more files."),
      'the limit notice',
    )
    const t = page.text()
    const limitAt = t.indexOf("1 of 2 files added. This request can't take more files.")
    const folderAt = t.indexOf('The files in the folder were added. The folder itself is not sent.')
    expect(limitAt).toBeGreaterThanOrEqual(0)
    expect(folderAt).toBeGreaterThan(limitAt)
    expect(t).toContain('a.jpg')
    expect(t).not.toContain('b.jpg')
  }, 15_000)
})
