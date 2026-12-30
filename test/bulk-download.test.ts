/**
 * Task 2237b — the zip packager is shared by the owner drive and the guest
 * link holder. This file pins the behavioural equivalence of the port
 * delegation and the error manifest, without a DOM: the archive is captured
 * through an injected sink instead of the service worker / anchor download.
 */
import { describe, expect, test } from 'bun:test'
import { strFromU8, unzipSync } from 'fflate'
import { mockModuleScoped } from './helpers/scoped-module-mock'
import { preserveGlobals, setGlobal } from './helpers/scoped-global'
import type { BulkDownloadPorts, ZipSink } from '../src/lib/bulk-download'
import type { DriveFile } from '../src/lib/api'

// Other files of the same run take the global navigator away.
preserveGlobals('navigator')
if (typeof navigator === 'undefined') setGlobal('navigator', {})

function file(id: string, nameEncrypted: string, overrides: Partial<DriveFile> = {}): DriveFile {
  return {
    id,
    name_encrypted: nameEncrypted,
    mime_type: null,
    size_bytes: 4,
    is_folder: false,
    is_trashed: false,
    parent_id: null,
    chunk_count: 1,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...overrides,
  }
}

const root = file('f-root', 'Holiday', { is_folder: true, size_bytes: 0 })
const sub = file('f-sub', '2019', { is_folder: true, parent_id: 'f-root', size_bytes: 0 })
const photo = file('f-photo', 'x.jpg', { parent_id: 'f-sub' })
const note = file('f-note', 'note.txt', { parent_id: 'f-root' })

let tree: Record<string, DriveFile[]> = {
  'f-root': [sub, note],
  'f-sub': [photo],
}

await mockModuleScoped('../src/lib/api', import.meta.dir, {
  listAllFiles: async (folderId: string) => tree[folderId] ?? [],
})

const names: Record<string, string> = {
  'f-root': 'Holiday',
  'f-sub': '2019',
  'f-photo': 'x.jpg',
  'f-note': 'note.txt',
}

await mockModuleScoped('../src/lib/encrypted-download', import.meta.dir, {
  decryptToBlob: async (fileId: string) => ({
    plaintext: new Blob([`bytes:${fileId}`]),
    filename: names[fileId] ?? `file-${fileId}`,
  }),
  openFileMetadata: async (fileId: string) => ({
    name: names[fileId] ?? `file-${fileId}`,
    mimeType: null,
    content: null,
  }),
})

const {
  downloadAsZip,
  downloadAsZipWith,
  expandDownloadEntries,
  ownerDownloadPorts,
  packageZip,
  uniqueZipPath,
} = await import('../src/lib/bulk-download')

function keyFor(id: string): Uint8Array {
  return new TextEncoder().encode(id.padEnd(32, '.'))
}

function recordingSink(): { sink: ZipSink; bytes: () => Uint8Array } {
  const chunks: Uint8Array[] = []
  return {
    sink: {
      write: async (chunk) => {
        chunks.push(chunk)
      },
      close: async () => {},
      abort: async () => {},
    },
    bytes: () => {
      const total = chunks.reduce((n, c) => n + c.length, 0)
      const out = new Uint8Array(total)
      let at = 0
      for (const chunk of chunks) {
        out.set(chunk, at)
        at += chunk.length
      }
      return out
    },
  }
}

/** Names in the order their local file headers appear in the archive. */
function entryNames(bytes: Uint8Array): string[] {
  const found: string[] = []
  for (let i = 0; i + 30 <= bytes.length; i++) {
    if (bytes[i] !== 0x50 || bytes[i + 1] !== 0x4b || bytes[i + 2] !== 0x03 || bytes[i + 3] !== 0x04) {
      continue
    }
    const nameLength = bytes[i + 26] | (bytes[i + 27] << 8)
    if (nameLength <= 0 || i + 30 + nameLength > bytes.length) continue
    found.push(new TextDecoder().decode(bytes.subarray(i + 30, i + 30 + nameLength)))
  }
  return found
}

/** The DOS date and time words of `name`'s local header. */
function headerDate(bytes: Uint8Array, name: string): { date: number; time: number } | null {
  for (let i = 0; i + 30 <= bytes.length; i++) {
    if (bytes[i] !== 0x50 || bytes[i + 1] !== 0x4b || bytes[i + 2] !== 0x03 || bytes[i + 3] !== 0x04) {
      continue
    }
    const nameLength = bytes[i + 26] | (bytes[i + 27] << 8)
    if (nameLength <= 0 || i + 30 + nameLength > bytes.length) continue
    if (new TextDecoder().decode(bytes.subarray(i + 30, i + 30 + nameLength)) !== name) continue
    return {
      time: bytes[i + 10] | (bytes[i + 11] << 8),
      date: bytes[i + 12] | (bytes[i + 13] << 8),
    }
  }
  return null
}

function portsFor(
  onDecrypt?: (file: DriveFile) => void,
): BulkDownloadPorts {
  return {
    listChildren: async (folderId) => tree[folderId] ?? [],
    getFileKey: async (f) => keyFor(f.id),
    decryptToBlob: async (f, key) => {
      onDecrypt?.(f)
      return { plaintext: new Blob([`bytes:${f.id}`]), filename: names[f.id] ?? `file-${f.id}` }
    },
  }
}

describe('bulk download ports', () => {
  test('downloadAsZip delegates to downloadAsZipWith with owner ports', async () => {
    const getKey = async (f: DriveFile) => keyFor(f.id)
    const direct = recordingSink()
    await downloadAsZip([root], getKey, { sink: direct.sink, zipFilename: 'a.zip' })
    const viaPorts = recordingSink()
    await downloadAsZipWith(ownerDownloadPorts(getKey), [root], {
      sink: viaPorts.sink,
      zipFilename: 'a.zip',
    })

    const directNames = entryNames(direct.bytes())
    expect(directNames).toEqual(viaPorts ? entryNames(viaPorts.bytes()) : [])
    expect(directNames).toEqual(['Holiday/2019/x.jpg', 'Holiday/note.txt'])
  })

  test('a failing port contributes one error and an _errors.txt entry', async () => {
    const ports: BulkDownloadPorts = {
      ...portsFor(),
      decryptToBlob: async (f) => {
        if (f.id === 'f-photo') throw new Error('boom')
        return { plaintext: new Blob(['ok']), filename: names[f.id] ?? f.id }
      },
    }
    const sink = recordingSink()
    const result = await downloadAsZipWith(ports, [root], { sink: sink.sink })

    expect(result.errorCount).toBe(1)
    const packed = entryNames(sink.bytes())
    expect(packed).toEqual(['Holiday/note.txt', '_errors.txt'])
  })

  test('a folder that cannot be listed is an error, never a complete archive', async () => {
    const ports: BulkDownloadPorts = {
      ...portsFor(),
      listChildren: async (folderId) => {
        if (folderId === 'f-sub') throw new Error('offline')
        return tree[folderId] ?? []
      },
    }
    const sink = recordingSink()
    const result = await downloadAsZipWith(ports, [root], { sink: sink.sink })

    expect(result.errorCount).toBe(1)
    expect(entryNames(sink.bytes())).toEqual(['Holiday/note.txt', '_errors.txt'])
  })

  test('nothing but an unreadable folder still reports the error', async () => {
    const ports: BulkDownloadPorts = {
      ...portsFor(),
      listChildren: async () => {
        throw new Error('offline')
      },
    }
    const sink = recordingSink()
    const result = await downloadAsZipWith(ports, [root], { sink: sink.sink })

    expect(result.errorCount).toBe(1)
    expect(entryNames(sink.bytes())).toEqual(['_errors.txt'])
  })

  test('an empty folder goes in the archive as its own entry', async () => {
    const sink = recordingSink()
    const result = await downloadAsZipWith({ ...portsFor(), listChildren: async () => [] }, [root], { sink: sink.sink })
    expect(result).toMatchObject({ errorCount: 0, fileCount: 1 })
    expect(entryNames(sink.bytes())).toEqual(['Holiday/'])
    expect(Object.keys(unzipSync(sink.bytes()))).toEqual(['Holiday/'])
  })

  test('a stop while a file is fetched rejects with AbortError, aborts the destination once and never closes it', async () => {
    const controller = new AbortController()
    let abortCalls = 0
    let closeCalls = 0
    const sink: ZipSink = {
      write: async () => {},
      close: async () => { closeCalls += 1 },
      abort: async () => { abortCalls += 1 },
    }
    let began!: () => void
    const started = new Promise<void>((resolve) => { began = resolve })
    const made = packageZip([
      {
        pathFor: (name) => name,
        fallbackName: 'a.jpg',
        load: (signal) => {
          began()
          return new Promise((_, reject) => {
            signal?.addEventListener('abort', () => {
              reject(new DOMException('The download was cancelled.', 'AbortError'))
            }, { once: true })
          })
        },
      },
    ], { sink, signal: controller.signal })
    const outcome = made.then(() => null, (err: unknown) => err)
    await started
    controller.abort()
    const err = await outcome
    expect(err instanceof Error && err.name).toBe('AbortError')
    expect(abortCalls).toBe(1)
    expect(closeCalls).toBe(0)
  })

  test('sink.stopped does the same: AbortError, destination aborted once, never closed', async () => {
    const stopped = new AbortController()
    let abortCalls = 0
    let closeCalls = 0
    const sink: ZipSink = {
      stopped: stopped.signal,
      write: async () => {},
      close: async () => { closeCalls += 1 },
      abort: async () => { abortCalls += 1 },
    }
    let began!: () => void
    const started = new Promise<void>((resolve) => { began = resolve })
    const made = packageZip([
      {
        pathFor: (name) => name,
        fallbackName: 'a.jpg',
        load: (signal) => {
          began()
          return new Promise((_, reject) => {
            signal?.addEventListener('abort', () => {
              reject(new DOMException('The download was cancelled.', 'AbortError'))
            }, { once: true })
          })
        },
      },
    ], { sink })
    const outcome = made.then(() => null, (err: unknown) => err)
    await started
    stopped.abort()
    const err = await outcome
    expect(err instanceof Error && err.name).toBe('AbortError')
    expect(abortCalls).toBe(1)
    expect(closeCalls).toBe(0)
  })

  test('a stop during the listing rejects with AbortError and lists no folder after it', async () => {
    const controller = new AbortController()
    const inner = file('f-inner', 'Inner', { is_folder: true, parent_id: 'f-dir', size_bytes: 0 })
    const listed: string[] = []
    const ports: BulkDownloadPorts = {
      ...portsFor(),
      listChildren: async (folderId) => {
        listed.push(folderId)
        if (folderId === 'f-dir') {
          controller.abort()
          return [inner]
        }
        return []
      },
    }
    const err = await expandDownloadEntries(
      [file('f-dir', 'Dir', { is_folder: true, size_bytes: 0 })],
      ports,
      '',
      undefined,
      undefined,
      controller.signal,
    ).then(() => null, (e: unknown) => e)
    expect(err instanceof Error && err.name).toBe('AbortError')
    expect(listed).toEqual(['f-dir'])
  })

  test('a file that fails is named in the error list under its own name, with a plain sentence', async () => {
    const ports: BulkDownloadPorts = {
      ...portsFor(),
      decryptToBlob: async (f) => {
        if (f.id === 'f-photo') throw new Error('network dropped')
        return { plaintext: new Blob(['ok']), filename: names[f.id] ?? f.id }
      },
    }
    const sink = recordingSink()
    const result = await downloadAsZipWith(ports, [root], { sink: sink.sink })
    expect(result.errorCount).toBe(1)
    const manifest = strFromU8(unzipSync(sink.bytes())['_errors.txt'])
    expect(manifest).toContain('Holiday/2019/x.jpg: Check your connection and try again.')
  })

  test('files and empty folders keep their dates in their headers', async () => {
    const when = '2025-06-15T13:24:30'
    const d = new Date(when)
    const expected = {
      date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
      time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    }
    const sink = recordingSink()
    const ports: BulkDownloadPorts = {
      ...portsFor(),
      listChildren: async (folderId) => (folderId === 'f-empty' ? [] : tree[folderId] ?? []),
    }
    const packed = await downloadAsZipWith(
      ports,
      [
        { ...photo, updated_at: when },
        { ...root, id: 'f-empty', name_encrypted: 'Empty', updated_at: when },
      ],
      { sink: sink.sink },
    )
    expect(packed.fileCount).toBe(2)
    expect(headerDate(sink.bytes(), 'x.jpg')).toEqual(expected)
    expect(headerDate(sink.bytes(), 'Empty/')).toEqual(expected)
  })

  test('a signal that is aborted already throws before anything is fetched', async () => {
    let aborts = 0
    let loads = 0
    const sink: ZipSink = {
      write: async () => {},
      close: async () => {},
      abort: async () => { aborts += 1 },
    }
    const err = await packageZip([
      {
        pathFor: (name) => name,
        fallbackName: 'a',
        load: async () => {
          loads += 1
          return { plaintext: new Blob(['a']), filename: 'a' }
        },
      },
    ], { sink, signal: AbortSignal.abort() }).then(() => null, (e: unknown) => e)
    expect(err instanceof Error && err.name).toBe('AbortError')
    expect(loads).toBe(0)
    expect(aborts).toBe(0)
  })

  test('expandDownloadEntries walks the tree once and keeps zip prefixes', async () => {
    const entries = await expandDownloadEntries([root], portsFor())
    expect(entries.map((entry) => `${entry.prefix}${names[entry.file.id]}`)).toEqual([
      'Holiday/2019/x.jpg',
      'Holiday/note.txt',
    ])
  })

  test('duplicate archive paths get a numbered suffix instead of clobbering', () => {
    const used = new Set<string>()
    expect(uniqueZipPath('Holiday/note.txt', used)).toBe('Holiday/note.txt')
    expect(uniqueZipPath('Holiday/note.txt', used)).toBe('Holiday/note (2).txt')
    expect(uniqueZipPath('Holiday/note.txt', used)).toBe('Holiday/note (3).txt')
  })
})

test('without a registered service worker the archive is built in memory', async () => {
  const real = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker')
  const listeners = { addEventListener: () => {}, removeEventListener: () => {} }
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: { ready: new Promise(() => {}), controller: null, getRegistration: async () => undefined, ...listeners },
  })
  const hadWindow = 'window' in globalThis
  if (!hadWindow) (globalThis as { window?: unknown }).window = globalThis
  try {
    // The limit applies only to an archive in memory, and is checked once the destination is known.
    const made = packageZip(
      [{ pathFor: (name) => name, fallbackName: 'a', load: async () => ({ plaintext: new Blob(['a']), filename: 'a' }) }],
      { totalEstimatedBytes: 2, bufferedLimitBytes: 1 },
    )
    await expect(made).rejects.toThrow('too large')
  } finally {
    if (!hadWindow) delete (globalThis as { window?: unknown }).window
    if (real) Object.defineProperty(navigator, 'serviceWorker', real)
    else delete (navigator as { serviceWorker?: unknown }).serviceWorker
  }
})
