// Client version commitment 06: restoring a version publishes the sealed name core produces.
// Core's counter and pin rule (sealRestoreName) is mocked here; this file pins what the web does around it:
// the body, the capability header, and that a refusal posts nothing.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mockModuleScoped } from './helpers/scoped-module-mock'
import { rememberWritableVersion } from '../src/lib/owner-repair'

const FILE = 'file-1'
const MASTER = new Uint8Array(32).fill(1)

interface Call {
  url: string
  method: string
  body: string | null
  headers: Record<string, string>
}
let calls: Call[] = []
let sealResult: string | undefined = 'sealed-name'
let sealError: Error | null = null
let sealArgs: unknown[] | null = null
let resolveError: Error | null = null
let resolved: unknown[] = []
let released: number[] = []
let listed: Array<{ id: string; version_number: number; version_metadata_encrypted?: string | null }> = []

const real = await mockModuleScoped('../src/lib/crypto', import.meta.dir, (r) => ({
  ...r,
  isForeignItemIdWorker: async () => false,
  resolveWriteTarget: async (args: unknown) => {
    if (resolveError) throw resolveError
    resolved.push(args)
    return { handle: 9, itemId: FILE, pin: 2, versionId: null, versionCounter: null, name: 'a.txt', mime: 'text/plain' }
  },
  releaseWriteTarget: async (h: number) => {
    released.push(h)
  },
  sealRestoreName: async (...args: unknown[]) => {
    sealArgs = args
    if (sealError) throw sealError
    return sealResult
  },
}))

const realFetch = globalThis.fetch
beforeEach(() => {
  calls = []
  sealResult = 'sealed-name'
  sealError = null
  resolveError = null
  sealArgs = null
  resolved = []
  released = []
  listed = [
    { id: 'v-cur', version_number: 3, version_metadata_encrypted: 'meta-cur' },
    { id: 'v-1', version_number: 1, version_metadata_encrypted: 'meta-1' },
    { id: 'v-2', version_number: 2, version_metadata_encrypted: null },
  ]
  rememberWritableVersion(`${FILE}|ov:ov1`)
  rememberWritableVersion(`${FILE}|ver:v-1`)
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const headers = Object.fromEntries(new Headers(init?.headers).entries())
    calls.push({ url, method, body: typeof init?.body === 'string' ? init.body : null, headers })
    const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { 'Content-Type': 'application/json' } })
    if (url.endsWith(`/files/${FILE}`)) return json({ id: FILE, is_folder: false, download_version: { object_version_id: 'ov1' } })
    if (url.endsWith('/versions')) return json({ file_id: FILE, current_version: 3, versions: listed })
    if (url.endsWith('/restore')) return json({ message: 'ok', version_number: 4 })
    return new Response('{}', { status: 404 })
  }) as typeof fetch
})
afterEach(() => {
  globalThis.fetch = realFetch
})

const { restoreOwnerVersion } = await import('../src/lib/owner-write-guard')

const file = { id: FILE, is_folder: false, name_encrypted: 'n-cur', size_bytes: 1, chunk_count: 1 } as never
const version = { id: 'v-1', size_bytes: 1, chunk_count: 1 }
const restoreCalls = () => calls.filter((c) => c.url.endsWith('/restore'))
const args = { file, version, masterKey: MASTER, residentUserId: 'me' }

describe('restoreOwnerVersion: version commitment', () => {
  test('a protected restore posts the sealed name twice, with the capability header', async () => {
    await restoreOwnerVersion(args)
    const posts = restoreCalls()
    expect(posts).toHaveLength(1)
    expect(posts[0]!.method).toBe('POST')
    expect(JSON.parse(posts[0]!.body!)).toEqual({ name_encrypted: 'sealed-name', version_metadata_encrypted: 'sealed-name' })
    expect(posts[0]!.headers['x-beebeeb-capabilities']).toContain('version-metadata-v1')
    expect(posts[0]!.headers['content-type']).toContain('application/json')
    expect(sealArgs).toEqual([9, 'a.txt', 'text/plain', 'meta-1', ['meta-cur', 'meta-1']])
    expect(released).toEqual([9])
  })

  test('a fully legacy file posts no body', async () => {
    sealResult = undefined
    await restoreOwnerVersion(args)
    const posts = restoreCalls()
    expect(posts).toHaveLength(1)
    expect(posts[0]!.body).toBeNull()
    expect(released).toEqual([9])
  })

  test('a refusal from core posts nothing and surfaces VersionUnreadableError', async () => {
    sealError = new real.VersionUnreadableError('refused')
    await expect(restoreOwnerVersion(args)).rejects.toBeInstanceOf(real.VersionUnreadableError)
    expect(restoreCalls()).toHaveLength(0)
    expect(released).toEqual([9])
  })

  test('an unreadable current name (resolve refuses) posts nothing', async () => {
    resolveError = new real.VersionUnreadableError('name')
    await expect(restoreOwnerVersion(args)).rejects.toBeInstanceOf(real.VersionUnreadableError)
    expect(restoreCalls()).toHaveLength(0)
  })
})
