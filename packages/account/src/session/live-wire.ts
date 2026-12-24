// The live socket's frames and questions, without the connection: what the server may say to us, and what we ask it for.
import type { AccountSignal } from '../types'

export const MAX_PRODUCTS = 6
export const MAX_FRAME_CHARS = 64 * 1024
export const MAX_QUESTIONS = 32
const SLUG = /^[a-z][a-z0-9-]{0,31}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface Question {
  key: string
  products: string[]
  deviceId: string | null
}

export interface WireSignal {
  type: string
  product?: string
  revision?: number
  deviceId?: string
  data: Record<string, unknown>
  seq?: number
}

export interface Sub {
  question: Question
  onSignal: (signal: AccountSignal) => void
}

export const randomId = (): string => {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  } catch {
    // Fall back to a random string.
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}

export const questionOf = (products: string[], deviceId: string | null): Question => ({
  key: `${products.join(',')}|${deviceId ?? ''}`,
  products,
  deviceId,
})

/** A device id is a UUID, lowercase; anything else means "all devices". */
export const cleanDevice = (raw: unknown): string | null =>
  typeof raw === 'string' && UUID.test(raw) ? raw.toLowerCase() : null

/** The products a tab listens for, sorted and bounded; an empty list means this app's own product. */
export const cleanProducts = (raw: readonly string[] | undefined, fallback: string): string[] => {
  const list: string[] = []
  for (const product of raw ?? [fallback]) {
    if (typeof product === 'string' && SLUG.test(product) && !list.includes(product)) list.push(product)
  }
  list.sort()
  return list.slice(0, MAX_PRODUCTS)
}

const sanitizeQuestion = (raw: unknown, fallback: string): Question | null => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (!Array.isArray(r.products)) return null
  const products = cleanProducts(r.products.filter((p): p is string => typeof p === 'string'), fallback)
  if (products.length === 0) return null
  return questionOf(products, cleanDevice(r.deviceId))
}

/** The questions another tab sent, cleaned and without repeats; a bad one is dropped, the rest stand. */
export const parseQuestions = (raw: unknown, fallback: string): Question[] => {
  if (!Array.isArray(raw)) return []
  const list: Question[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    const q = sanitizeQuestion(item, fallback)
    if (q && !seen.has(q.key)) {
      seen.add(q.key)
      list.push(q)
      if (list.length >= MAX_QUESTIONS) break
    }
  }
  return list
}

export const toWire = (value: unknown): WireSignal | null => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const r = value as Record<string, unknown>
  if (typeof r.type !== 'string' || r.type === '') return null
  const rawData = r.data
  const data: Record<string, unknown> =
    rawData && typeof rawData === 'object' && !Array.isArray(rawData) ? (rawData as Record<string, unknown>) : {}
  return {
    type: r.type,
    product: typeof r.product === 'string' ? r.product : undefined,
    revision: typeof r.revision === 'number' && Number.isFinite(r.revision) ? r.revision : undefined,
    deviceId: typeof r.deviceId === 'string' ? r.deviceId : undefined,
    data,
    seq: typeof r.seq === 'number' && Number.isInteger(r.seq) ? r.seq : undefined,
  }
}

export const wireFromText = (text: string): WireSignal | null => {
  if (text.length > MAX_FRAME_CHARS) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const frame = parsed as Record<string, unknown>
  const type = frame.type
  if (typeof type !== 'string' || type === '') return null
  const rawData = frame.data
  const data: Record<string, unknown> =
    rawData && typeof rawData === 'object' && !Array.isArray(rawData) ? (rawData as Record<string, unknown>) : {}
  return {
    type,
    product: typeof data.product === 'string' ? data.product : undefined,
    revision: typeof data.revision === 'number' && Number.isFinite(data.revision) ? data.revision : undefined,
    deviceId: typeof data.device_id === 'string' ? data.device_id : undefined,
    data,
    seq: type === 'wake' && typeof data.seq === 'number' && Number.isInteger(data.seq) ? data.seq : undefined,
  }
}

export const makeSignal = (wire: WireSignal, acknowledge: (seq: number) => void): AccountSignal => {
  const seq = wire.type === 'wake' ? wire.seq : undefined
  let done = false
  return {
    type: wire.type,
    product: wire.product,
    revision: wire.revision,
    deviceId: wire.deviceId,
    data: wire.data,
    acknowledge: () => {
      if (done || seq === undefined) return
      done = true
      acknowledge(seq)
    },
  }
}
