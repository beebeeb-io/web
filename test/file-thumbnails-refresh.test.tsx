/**
 * A picture that was made anew reaches the row of that file: after the event the row
 * asks again without the old length from the list, and the other rows stay as they are.
 * A lock in between shows nothing.
 */
import { afterEach, describe, expect, test } from 'bun:test'
import React from 'react'
import { preserveGlobals } from './helpers/scoped-global'
import { setGlobal } from './helpers/scoped-global'
import { mockModuleScoped } from './helpers/scoped-module-mock'
import type { DriveFile } from '../src/lib/api'
import type { FileThumbnails } from '../src/components/file-list/use-file-thumbnails'

preserveGlobals('window', 'document', 'navigator', 'IntersectionObserver', 'CustomEvent')

const fetched: Array<{ fileId: string; listed: number | undefined }> = []
let urls = 0

await mockModuleScoped('../src/lib/key-context', import.meta.dir, (real) => ({
  ...real,
  useKeys: (() => ({
    isUnlocked: true,
    getFileKeyForFile: async () => new Uint8Array(32).fill(3),
  })) as never,
}))

await mockModuleScoped('../src/lib/thumbnail', import.meta.dir, (real) => ({
  ...real,
  listedPictureBytes: (file: object) => (file as { thumbnail_bytes?: number | null }).thumbnail_bytes || undefined,
  fetchAndDecryptThumbnail: async (fileId: string, _key: Uint8Array, opts?: { listed?: number }) => {
    fetched.push({ fileId, listed: opts?.listed })
    return `blob:picture-${++urls}`
  },
}))

const { useFileThumbnails } = await import('../src/components/file-list/use-file-thumbnails')

// ── A minimal DOM: enough for createRoot + window events ────────────────────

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

function installDom(listeners: Map<string, Set<(event: unknown) => void>>): Record<string, unknown> {
  const doc: Record<string, unknown> = {
    createElement: (t: string) => makeNode(t),
    createElementNS: (_ns: string, t: string) => makeNode(t),
    createTextNode: () => makeNode('#text'),
    createComment: () => makeNode('#comment'),
    addEventListener() {}, removeEventListener() {},
  }
  const win: Record<string, unknown> = {
    event: undefined,
    addEventListener(type: string, listener: (event: unknown) => void) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type)!.add(listener)
    },
    removeEventListener(type: string, listener: (event: unknown) => void) {
      listeners.get(type)?.delete(listener)
    },
    dispatchEvent(event: { type: string }) {
      for (const listener of [...(listeners.get(event.type) ?? [])]) listener(event)
      return true
    },
    document: doc,
    HTMLIFrameElement: function HTMLIFrameElement() {},
    navigator: { onLine: true, userAgent: 'bun-test' },
  }
  doc.defaultView = win
  const container = makeNode('div')
  container.ownerDocument = doc
  doc.activeElement = container
  const body = makeNode('body')
  body.ownerDocument = doc
  doc.body = body
  setGlobal('window', win)
  setGlobal('document', doc)
  setGlobal('navigator', { onLine: true, userAgent: 'bun-test' })
  return container
}

/** One fake observer; the test fires entries for the elements its rows gave it. */
interface FakeObserver {
  observed: Array<Record<string, unknown>>
  fire(entries: Array<{ target: Record<string, unknown>; isIntersecting: boolean }>): void
  disconnect(): void
}

const observers: FakeObserver[] = []
function installObserver(): void {
  observers.length = 0
  class FakeIntersectionObserver implements FakeObserver {
    observed: Array<Record<string, unknown>> = []
    private readonly cb: (entries: Array<{ target: unknown; isIntersecting: boolean }>) => void
    constructor(cb: (entries: Array<{ target: unknown; isIntersecting: boolean }>) => void) {
      this.cb = cb
      observers.push(this)
    }
    observe(el: Record<string, unknown>) { this.observed.push(el) }
    unobserve() {}
    disconnect() {}
    fire(entries: Array<{ target: Record<string, unknown>; isIntersecting: boolean }>) {
      this.cb(entries)
    }
  }
  setGlobal('IntersectionObserver', FakeIntersectionObserver)
}

function file(id: string, bytes = 1000): DriveFile {
  return {
    id,
    name_encrypted: 'sealed',
    mime_type: 'image/jpeg',
    size_bytes: bytes,
    is_folder: false,
    is_trashed: false,
    parent_id: null,
    chunk_count: 1,
    is_starred: false,
    has_thumbnail: true,
    thumbnail_bytes: bytes,
    created_at: '2026-10-01T10:00:00.000Z',
    updated_at: '2026-10-01T10:00:00.000Z',
  } as DriveFile
}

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

let unmount: (() => void) | null = null
afterEach(async () => {
  unmount?.()
  unmount = null
  await tick(4)
})

async function mount(initialUnlocked: boolean, files: DriveFile[]) {
  const listeners = new Map<string, Set<(event: unknown) => void>>()
  const container = installDom(listeners)
  installObserver()
  const client = (await import('react-dom/client')) as unknown as {
    createRoot(node: unknown): { render(node: unknown): void; unmount(): void }
  }
  const out: { thumbs: FileThumbnails | null } = { thumbs: null }
  const elements: Record<string, Record<string, unknown>> = {}
  for (const f of files) elements[f.id] = { dataset: { fileId: f.id } }
  let currentUnlocked = initialUnlocked

  function Probe() {
    out.thumbs = useFileThumbnails(currentUnlocked, { current: null })
    return null
  }
  const root = client.createRoot(container)
  unmount = () => root.unmount()
  root.render(React.createElement(Probe))
  await tick()
  // Give every row its slot, as the file list does for the rows on screen.
  for (const f of files) out.thumbs!.setThumbRef(f, elements[f.id] as unknown as HTMLElement)
  await tick()
  const observer = observers[0]
  observer.fire(files.map((f) => ({ target: elements[f.id], isIntersecting: true })))
  await tick()
  return {
    out,
    elements,
    observer,
    rerender: async (unlocked: boolean) => {
      currentUnlocked = unlocked
      root.render(React.createElement(Probe))
      await tick()
    },
    listeners,
  }
}

describe('useFileThumbnails: a picture that was made anew', () => {
  test('refreshes one row without the listed bytes and leaves the others', async () => {
    fetched.length = 0
    const a = file('file-a', 1111)
    const b = file('file-b', 2222)
    const { out, rerender } = await mount(true, [a, b])
    await waitFor(() => !!out.thumbs?.thumbnails['file-a'] && !!out.thumbs?.thumbnails['file-b'], 'both pictures')
    // Both first loads asked with the length the list gave.
    expect(fetched.filter((c) => c.fileId === 'file-a').map((c) => c.listed)).toEqual([1111])
    expect(fetched.filter((c) => c.fileId === 'file-b').map((c) => c.listed)).toEqual([2222])

    const beforeB = out.thumbs!.thumbnails['file-b']
    const beforeBLoads = fetched.filter((c) => c.fileId === 'file-b').length
    window.dispatchEvent(new CustomEvent('beebeeb:picture-changed', { detail: { fileId: 'file-a' } }))
    await tick()
    // The old picture of the changed row is gone until the new one is there.
    await waitFor(
      () => fetched.filter((c) => c.fileId === 'file-a').length === 2 && !!out.thumbs?.thumbnails['file-a'],
      'the row to ask again and show the new picture',
    )
    const loadsA = fetched.filter((c) => c.fileId === 'file-a')
    expect(loadsA[1].listed).toBeUndefined()
    expect(out.thumbs!.thumbnails['file-a']).not.toBe(beforeB)
    // The other row was not asked again and kept its picture.
    expect(fetched.filter((c) => c.fileId === 'file-b').length).toBe(beforeBLoads)
    expect(out.thumbs!.thumbnails['file-b']).toBe(beforeB)
    await rerender(true)
  }, 15_000)

  test('a lock in between shows nothing and asks for nothing', async () => {
    fetched.length = 0
    const a = file('file-a', 1111)
    const { out, rerender } = await mount(true, [a])
    await waitFor(() => !!out.thumbs?.thumbnails['file-a'], 'the first picture')
    const loads = fetched.length

    await rerender(false)
    expect(out.thumbs!.thumbnails).toEqual({})
    window.dispatchEvent(new CustomEvent('beebeeb:picture-changed', { detail: { fileId: 'file-a' } }))
    await tick()
    expect(out.thumbs!.thumbnails).toEqual({})
    expect(fetched.length).toBe(loads)
  }, 15_000)
})
