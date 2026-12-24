// Requests to our server: the cookie of this account, the app's name and version, and the account meant.
import { ApiError, parseErrorBody } from '@beebeeb/shared'
import type { RawAnswer, RequestOptions } from '../types'
import type { Http, Inside, Refusal } from './inner'

const DEFAULT_TIMEOUT_MS = 60_000
const DEFAULT_MAX_ANSWER_BYTES = 32 * 1024 * 1024
const BARE_TIMEOUT_MS = 20_000
const RETRY_DELAY_MS = 800
const NO_ANSWER = 'Could not reach the server. Check your connection and try again.'

interface Answer {
  status: number
  statusText: string
  headers: Record<string, string>
  body: Uint8Array
}

const headerMap = (headers: Headers): Record<string, string> => {
  const result: Record<string, string> = {}
  headers.forEach((value, name) => {
    result[name.toLowerCase()] = value
  })
  return result
}

const codeOf = (body: Uint8Array): string | undefined => {
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder().decode(body))
  } catch {
    parsed = undefined
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const raw = (parsed as Record<string, unknown>).error
  if (typeof raw !== 'string') return undefined
  if (raw.startsWith('{')) {
    try {
      const inner = JSON.parse(raw) as Record<string, unknown>
      if (typeof inner.error === 'string') return inner.error
    } catch {
      // Not nested JSON after all.
    }
  }
  return raw
}

const refusalOf = (status: number, body: Uint8Array): Refusal | null => {
  if (status === 401) return codeOf(body) === 'device_revoked' ? 'device_revoked' : 'unauthorized'
  if (status === 403) {
    const code = codeOf(body)
    if (code === 'account_suspended') return 'account_suspended'
    if (code === 'account_deleted') return 'account_deleted'
    return null
  }
  if (status === 409 && codeOf(body) === 'account_mismatch') return 'account_mismatch'
  return null
}

const errorFrom = (answer: Answer): { code?: string; message: string; details?: Record<string, unknown> } => {
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder().decode(answer.body))
  } catch {
    parsed = undefined
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const details = parsed as Record<string, unknown>
    const { code, message } = parseErrorBody(details, answer.statusText)
    return { code, message, details }
  }
  const message = answer.statusText
    ? `Request failed (HTTP ${answer.status}, ${answer.statusText})`
    : `Request failed (HTTP ${answer.status})`
  return { message }
}

const wait = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'))
      return
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const abort = () => {
      if (timer !== undefined) clearTimeout(timer)
      reject(new DOMException('Aborted', 'AbortError'))
    }
    timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', abort, { once: true })
  })

export function createHttp(inside: Inside): Http {
  const base = inside.server.apiOrigin.replace(/\/+$/, '')
  const clientId = `${inside.product.id}-web`
  const version = inside.product.version

  const OAUTH_ROOT = new Set(['/oauth/device_authorization', '/oauth/token'])
  const guarded = (path: string, oauthRoot = false): string => {
    if (!path.startsWith('/api/v1/') && !(oauthRoot && OAUTH_ROOT.has(path))) throw new Error('path must start with /api/v1/')
    return `${base}${path}`
  }

  const baseHeaders = (extra: HeadersInit | undefined, bearer: string | null | undefined): Headers => {
    const headers = new Headers()
    headers.set('Accept', 'application/json')
    headers.set('X-Beebeeb-Client', clientId)
    headers.set('X-Beebeeb-Client-Version', version)
    if (bearer === undefined) {
      const userId = inside.userId()
      if (userId !== null) headers.set('X-Beebeeb-Expected-User', userId)
    } else if (bearer !== null) {
      headers.set('Authorization', `Bearer ${bearer}`)
    }
    if (extra) {
      new Headers(extra).forEach((value, name) => {
        headers.set(name, value)
      })
    }
    return headers
  }

  const readBounded = async (res: Response, max: number): Promise<Uint8Array> => {
    if (!res.body) return new Uint8Array()
    const reader = res.body.getReader()
    const parts: Uint8Array[] = []
    let size = 0
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        if (!value) continue
        size += value.byteLength
        if (size > max) {
          try {
            await reader.cancel()
          } catch {
            // Nothing left to stop.
          }
          throw new ApiError('The answer was too large.', 0)
        }
        parts.push(value)
      }
    } finally {
      try {
        reader.releaseLock()
      } catch {
        // Already released.
      }
    }
    const bytes = new Uint8Array(size)
    let offset = 0
    for (const part of parts) {
      bytes.set(part, offset)
      offset += part.byteLength
    }
    return bytes
  }

  const once = async (
    url: string,
    init: RequestInit,
    signal: AbortSignal | undefined,
    timeoutMs: number,
    maxAnswerBytes: number,
  ): Promise<Answer> => {
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)
    const onAbort = () => controller.abort()
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer)
        throw new DOMException('Aborted', 'AbortError')
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    try {
      const res = await fetch(url, { ...init, signal: controller.signal })
      const body = await readBounded(res, maxAnswerBytes)
      return { status: res.status, statusText: res.statusText, headers: headerMap(res.headers), body }
    } catch (error) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
      if (error instanceof ApiError) throw error
      if (timedOut) throw new ApiError('The server took too long to answer.', 0)
      throw new ApiError(NO_ANSWER, 0)
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
  }

  const settleRefusal = async (answer: Answer): Promise<void> => {
    const why = refusalOf(answer.status, answer.body)
    if (why !== null) await inside.refused(why)
  }

  const retryLost = async <T>(method: string, run: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
    try {
      return await run()
    } catch (error) {
      if (method !== 'GET' || !(error instanceof ApiError) || error.status !== 0 || error.message !== NO_ANSWER) throw error
      await wait(RETRY_DELAY_MS, signal)
      return await run()
    }
  }

  const json = async <T>(
    path: string,
    init?: { method?: string; body?: unknown; headers?: Record<string, string>; signal?: AbortSignal },
  ): Promise<T> => {
    const url = guarded(path)
    const method = (init?.method ?? 'GET').toUpperCase()
    const headers = new Headers(init?.headers)
    let body: BodyInit | undefined
    if (init?.body !== undefined) {
      if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
      body = JSON.stringify(init.body)
    }
    const requestInit: RequestInit = {
      method,
      headers: baseHeaders(headers, undefined),
      body,
      credentials: 'include',
      cache: 'no-store',
      redirect: 'error',
    }
    const run = () => once(url, requestInit, init?.signal, DEFAULT_TIMEOUT_MS, DEFAULT_MAX_ANSWER_BYTES)
    const answer = method === 'GET' ? await retryLost(method, run, init?.signal) : await run()
    await settleRefusal(answer)
    if (answer.status >= 400) {
      const { code, message, details } = errorFrom(answer)
      throw new ApiError(message, answer.status, code, details)
    }
    if (answer.status === 204 || answer.body.byteLength === 0) return undefined as T
    const text = new TextDecoder().decode(answer.body)
    return (text === '' ? undefined : JSON.parse(text)) as T
  }

  const request = async (
    method: string,
    path: string,
    headers: Record<string, string>,
    body: Uint8Array | null,
    options?: RequestOptions,
  ): Promise<RawAnswer> => {
    const url = guarded(path)
    const answer = await once(
      url,
      {
        method,
        headers: baseHeaders(headers, undefined),
        body: body === null ? undefined : (body as BodyInit),
        credentials: 'include',
        cache: 'no-store',
        redirect: 'error',
      },
      options?.signal,
      options?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      options?.maxAnswerBytes ?? DEFAULT_MAX_ANSWER_BYTES,
    )
    await settleRefusal(answer)
    return { status: answer.status, headers: answer.headers, body: answer.body }
  }

  const httpFetch = async (path: string, init?: RequestInit): Promise<Response> => {
    const url = guarded(path)
    const method = (init?.method ?? 'GET').toUpperCase()
    const headers = baseHeaders(init?.headers, undefined)
    const signal = init?.signal ?? undefined
    const send = (): Promise<Response> =>
      fetch(url, {
        ...init,
        method,
        headers,
        credentials: 'include',
        cache: 'no-store',
        redirect: 'error',
      })
    const attempt = async (): Promise<Response> => {
      try {
        return await send()
      } catch {
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
        throw new ApiError(NO_ANSWER, 0)
      }
    }
    let res: Response
    if (method === 'GET') {
      try {
        res = await send()
      } catch {
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
        await wait(RETRY_DELAY_MS, signal)
        res = await attempt()
      }
    } else {
      res = await attempt()
    }
    if (res.status === 401 || res.status === 403 || res.status === 409) {
      const bytes = await readBounded(res, DEFAULT_MAX_ANSWER_BYTES)
      const why = refusalOf(res.status, bytes)
      if (why !== null) await inside.refused(why)
      const headersOut = new Headers(res.headers)
      headersOut.delete('content-encoding')
      headersOut.delete('content-length')
      return new Response(bytes as BodyInit, { status: res.status, statusText: res.statusText, headers: headersOut })
    }
    return res
  }

  // No `X-Beebeeb-Expected-User` here: these calls ask who is signed in, or run while that changes. A caller that means one account says so.
  const bare = async (path: string, init: RequestInit, token: string | null): Promise<Response> => {
    const url = guarded(path, true)
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, BARE_TIMEOUT_MS)
    const signal = init.signal ?? undefined
    const onAbort = () => controller.abort()
    if (signal?.aborted) controller.abort()
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      return await fetch(url, {
        ...init,
        headers: baseHeaders(init.headers, token),
        credentials: init.credentials ?? 'omit',
        cache: 'no-store',
        redirect: 'error',
        signal: controller.signal,
      })
    } catch (error) {
      if (timedOut) throw new ApiError(NO_ANSWER, 0)
      throw error
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
  }

  const liveUrl = `${base.replace(/^http/i, 'ws')}/api/v1/live`

  return { fetch: httpFetch, json, request, liveUrl, bare }
}
