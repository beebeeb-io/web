/**
 * A read that answers `429 server_busy` waits and asks again, up to three
 * times; any other method or 429 code is a final answer. Time is faked
 * (bun `jest.useFakeTimers`), as in test/1870-server-busy-retry.test.ts.
 */
import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test'
import { mockModuleScoped } from './helpers/scoped-module-mock'

await mockModuleScoped('../packages/shared/src/api/token', import.meta.dir, {
  getToken: () => null,
  clearToken: () => {},
  setToken: () => {},
  setTokenStorageKey: () => {},
  registerOnTokenCleared: () => {},
})

const { request, setApiUrl, ApiError } = await import('../packages/shared/src/api/index')
setApiUrl('http://test.local')

function busy(retryAfter: number): Response {
  return new Response(JSON.stringify({ error: 'server_busy', message: 'busy', retry_after: retryAfter }), {
    status: 429,
    headers: { 'content-type': 'application/json', 'Retry-After': String(retryAfter) },
  })
}

function ok(): Response {
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

async function flush(): Promise<void> {
  for (let i = 0; i < 25; i++) await Promise.resolve()
}

async function settle<T>(p: Promise<T>): Promise<T> {
  for (let i = 0; i < 8; i++) {
    await flush()
    jest.advanceTimersByTime(30_000)
  }
  return p
}

const originalFetch = globalThis.fetch
beforeEach(() => jest.useFakeTimers())
afterEach(() => {
  jest.useRealTimers()
  globalThis.fetch = originalFetch
})

describe('request() on 429 server_busy', () => {
  test('a read that gets server_busy then 200 answers 200 after the wait', async () => {
    const calls: number[] = []
    const queue = [() => busy(2), ok]
    globalThis.fetch = (async () => {
      calls.push(Date.now())
      return (queue.shift() ?? ok)()
    }) as unknown as typeof fetch
    const start = Date.now()
    const result = await settle(request<{ ok: boolean }>('/api/v1/files'))
    expect(result).toEqual({ ok: true })
    expect(calls.length).toBe(2)
    expect(calls[1] - start).toBeGreaterThanOrEqual(2000)
  })

  test('four times server_busy on a read gives ApiError 429 server_busy', async () => {
    let calls = 0
    globalThis.fetch = (async () => {
      calls++
      return busy(1)
    }) as unknown as typeof fetch
    const err = await settle(request('/api/v1/files').catch((e) => e))
    expect(err).toBeInstanceOf(ApiError)
    expect(err.status).toBe(429)
    expect(err.code).toBe('server_busy')
    expect(calls).toBe(4)
  })

  test('a POST with server_busy is asked once', async () => {
    let calls = 0
    globalThis.fetch = (async () => {
      calls++
      return busy(1)
    }) as unknown as typeof fetch
    const err = await settle(
      request('/api/v1/files', { method: 'POST', body: '{}' }).catch((e) => e),
    )
    expect(err).toBeInstanceOf(ApiError)
    expect(err.status).toBe(429)
    expect(err.code).toBe('server_busy')
    expect(calls).toBe(1)
  })
})
