// The live socket: one tab with the Web Lock holds it for all, and passes the signals on over its own BroadcastChannel.
import { ApiError } from '@beebeeb/shared'
import type { AccountSignal, SignalOptions } from '../types'
import type { Http, Inside, Live } from './inner'

const MAX_PRODUCTS = 6
const MAX_FRAME_CHARS = 64 * 1024
const MAX_QUESTIONS = 32
const OPEN_TIMEOUT_MS = 30_000
const HELD_MS = 30_000
const STALE_HIDDEN_MS = 75_000
const HEARTBEAT_MS = 20_000
const FOLLOW_STALE_MS = 75_000
const SLUG = /^[a-z][a-z0-9-]{0,31}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

interface Question {
  key: string
  products: string[]
  deviceId: string | null
}

interface WireSignal {
  type: string
  product?: string
  revision?: number
  deviceId?: string
  data: Record<string, unknown>
  seq?: number
}

interface Sub {
  question: Question
  onSignal: (signal: AccountSignal) => void
}

type EndKind = 'cut' | 'stopped' | 'refused' | 'missed' | 'replaced' | 'broken'
interface End {
  kind: EndKind
  held: boolean
}

const randomId = (): string => {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  } catch {
    // Fall back to a random string.
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}

const questionOf = (products: string[], deviceId: string | null): Question => ({
  key: `${products.join(',')}|${deviceId ?? ''}`,
  products,
  deviceId,
})

const cleanDevice = (raw: unknown): string | null =>
  typeof raw === 'string' && UUID.test(raw) ? raw.toLowerCase() : null

const toWire = (value: unknown): WireSignal | null => {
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

const wireFromText = (text: string): WireSignal | null => {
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

const makeSignal = (wire: WireSignal, acknowledge: (seq: number) => void): AccountSignal => {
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

const closeKind = (code: number): EndKind => {
  if (code === 4001) return 'refused'
  if (code === 4002) return 'missed'
  if (code === 4003) return 'replaced'
  return 'broken'
}

export function createLive(inside: Inside, http: Http): Live {
  const lockName = `bb-account-${inside.product.id}-live`
  const tabId = randomId()
  const hasLocks = typeof navigator !== 'undefined' && typeof navigator.locks?.request === 'function'
  const hasChannel = typeof BroadcastChannel === 'function'
  let mode: 'shared' | 'solo' = hasLocks && hasChannel ? 'shared' : 'solo'

  const localSubs = new Set<Sub>()
  const runners = new Map<string, { ack(connId: number, seq: number): void; stop(): void }>()
  const followers = new Map<string, { questions: Question[]; seenAt: number }>()
  const cutters = new Set<() => void>()
  const pokers = new Set<() => void>()
  let channel: BroadcastChannel | null = null
  let leading = false
  let lockPending = false
  let lockController: AbortController | null = null
  let releaseLock: (() => void) | null = null
  let heartbeat: ReturnType<typeof setInterval> | null = null
  let listenersOn = false
  let hiddenAt: number | null = null
  let unsubscribeState: (() => void) | null = null
  let whyAsk: Promise<'refused' | 'ok' | 'error'> | null = null

  const post = (message: unknown): void => {
    const ch = channel
    if (!ch) return
    try {
      ch.postMessage(message)
    } catch {
      // The channel closed meanwhile.
    }
  }

  const pokeAll = (): void => {
    for (const poke of [...pokers]) poke()
  }

  const cutAll = (): void => {
    for (const cut of [...cutters]) cut()
    pokeAll()
  }

  const onVisibility = (): void => {
    if (typeof document === 'undefined') return
    if (document.visibilityState === 'visible') {
      const hiddenFor = hiddenAt === null ? 0 : Date.now() - hiddenAt
      hiddenAt = null
      if (hiddenFor >= STALE_HIDDEN_MS) cutAll()
      else pokeAll()
    } else {
      hiddenAt = Date.now()
    }
  }

  const onOnline = (): void => cutAll()
  const onFocus = (): void => pokeAll()

  const openListeners = (): void => {
    if (listenersOn) return
    listenersOn = true
    hiddenAt = typeof document !== 'undefined' && document.visibilityState === 'hidden' ? Date.now() : null
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
    if (typeof window !== 'undefined') {
      window.addEventListener('online', onOnline)
      window.addEventListener('focus', onFocus)
    }
    unsubscribeState = inside.onState(() => cutAll())
  }

  const closeListeners = (): void => {
    if (!listenersOn) return
    listenersOn = false
    hiddenAt = null
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', onOnline)
      window.removeEventListener('focus', onFocus)
    }
    unsubscribeState?.()
    unsubscribeState = null
  }

  const cleanProducts = (raw: readonly string[] | undefined): string[] => {
    const list: string[] = []
    for (const product of raw ?? [inside.product.id]) {
      if (typeof product === 'string' && SLUG.test(product) && !list.includes(product)) list.push(product)
    }
    list.sort()
    return list.slice(0, MAX_PRODUCTS)
  }

  const sanitizeQuestion = (raw: unknown): Question | null => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const r = raw as Record<string, unknown>
    if (!Array.isArray(r.products)) return null
    const products = cleanProducts(r.products.filter((p): p is string => typeof p === 'string'))
    if (products.length === 0) return null
    return questionOf(products, cleanDevice(r.deviceId))
  }

  const parseQuestions = (raw: unknown): Question[] => {
    if (!Array.isArray(raw)) return []
    const list: Question[] = []
    const seen = new Set<string>()
    for (const item of raw) {
      const q = sanitizeQuestion(item)
      if (q && !seen.has(q.key)) {
        seen.add(q.key)
        list.push(q)
        if (list.length >= MAX_QUESTIONS) break
      }
    }
    return list
  }

  const localQuestionList = (): Question[] => {
    const seen = new Map<string, Question>()
    for (const sub of localSubs) seen.set(sub.question.key, sub.question)
    return [...seen.values()]
  }

  const deliverSub = (sub: Sub, wire: WireSignal, ack: (seq: number) => void): void => {
    const signal = makeSignal(wire, ack)
    try {
      sub.onSignal(signal)
    } catch {
      // A listener that throws is the app's; the line goes on.
    }
  }

  const publish = (question: Question, user: string, connId: number, wire: WireSignal, ack: (seq: number) => void): void => {
    for (const sub of [...localSubs]) {
      if (sub.question.key === question.key) deliverSub(sub, wire, ack)
    }
    if (mode === 'shared' && leading) {
      post({ kind: 'signal', questionKey: question.key, connId, user, wire })
    }
  }

  const askWhy = (): Promise<'refused' | 'ok' | 'error'> => {
    if (whyAsk) return whyAsk
    const ask = (async (): Promise<'refused' | 'ok' | 'error'> => {
      try {
        await http.json<unknown>('/api/v1/products')
        return 'ok'
      } catch (error) {
        if (error instanceof ApiError && (error.status === 401 || error.status === 403 || error.status === 409)) {
          return 'refused'
        }
        return 'error'
      }
    })()
    whyAsk = ask
    void ask.then(
      () => {
        if (whyAsk === ask) whyAsk = null
      },
      () => {
        if (whyAsk === ask) whyAsk = null
      },
    )
    return ask
  }

  const startRunner = (question: Question): { ack(connId: number, seq: number): void; stop(): void } => {
    let stopped = false
    let cutMark = false
    let closeSocket: (() => void) | null = null
    let connections = 0
    let activeConn = 0
    let sendAck: ((seq: number) => void) | null = null
    let waiter: { resolve: (why: string) => void; timer?: ReturnType<typeof setTimeout> } | null = null

    const settle = (why: string): void => {
      const w = waiter
      if (!w) return
      waiter = null
      if (w.timer !== undefined) clearTimeout(w.timer)
      w.resolve(why)
    }

    const wait = (ms?: number): Promise<string> =>
      new Promise((resolve) => {
        if (stopped) {
          resolve('stopped')
          return
        }
        const w: { resolve: (why: string) => void; timer?: ReturnType<typeof setTimeout> } = { resolve }
        if (ms !== undefined) {
          w.timer = setTimeout(() => {
            if (waiter === w) waiter = null
            resolve('timeout')
          }, ms)
        }
        waiter = w
      })

    const poke = (): void => settle('poked')
    const cut = (): void => {
      cutMark = true
      closeSocket?.()
      settle('poked')
    }
    const stop = (): void => {
      if (stopped) return
      stopped = true
      cutMark = true
      closeSocket?.()
      settle('stopped')
      cutters.delete(cut)
      pokers.delete(poke)
    }

    const backoff = (tries: number): Promise<string> => {
      const base = Math.min(1000 * 2 ** Math.min(tries, 6), 60_000)
      return wait(base + Math.floor(Math.random() * (base / 2)))
    }

    const openLine = (user: string, ticket: string): Promise<End> => {
      const query =
        `ticket=${encodeURIComponent(ticket)}&products=${encodeURIComponent(question.products.join(','))}` +
        (question.deviceId ? `&device=${encodeURIComponent(question.deviceId)}` : '')
      let socket: WebSocket
      try {
        socket = new WebSocket(`${http.liveUrl}?${query}`)
      } catch {
        return Promise.resolve({ kind: 'broken', held: false })
      }
      return new Promise<End>((resolve) => {
        let finished = false
        let openedAt: number | null = null
        let timer: ReturnType<typeof setTimeout> | undefined
        let sent: Set<number> = new Set()
        const finish = (kind: EndKind): void => {
          if (finished) return
          finished = true
          if (timer !== undefined) clearTimeout(timer)
          closeSocket = null
          activeConn = 0
          sendAck = null
          resolve({ kind, held: openedAt !== null && Date.now() - openedAt >= HELD_MS })
        }
        timer = setTimeout(() => {
          try {
            socket.close()
          } catch {
            // Already gone.
          }
          finish('broken')
        }, OPEN_TIMEOUT_MS)
        closeSocket = () => {
          if (finished) return
          try {
            socket.close()
          } catch {
            finish(stopped ? 'stopped' : cutMark ? 'cut' : 'broken')
          }
        }
        socket.onopen = () => {
          if (finished) return
          if (timer !== undefined) {
            clearTimeout(timer)
            timer = undefined
          }
          openedAt = Date.now()
          const mine = ++connections
          activeConn = mine
          sent = new Set()
          sendAck = (seq: number) => {
            if (finished || socket.readyState !== 1 || sent.has(seq)) return
            sent.add(seq)
            try {
              socket.send(JSON.stringify({ type: 'ack', seq }))
            } catch {
              // The line is gone; the server sends the wake again.
            }
          }
          const ack = (seq: number): void => {
            if (mine === activeConn && sendAck !== null) sendAck(seq)
          }
          for (const product of question.products) {
            publish(question, user, mine, { type: 'records.changed', product, data: { product } }, () => {})
          }
          publish(question, user, mine, { type: 'products.changed', data: {} }, () => {})
          void ack
        }
        socket.onmessage = (event: MessageEvent) => {
          if (finished || activeConn === 0 || typeof event.data !== 'string') return
          const wire = wireFromText(event.data)
          if (!wire) return
          const conn = activeConn
          publish(question, user, conn, wire, (seq) => {
            if (conn === activeConn && sendAck !== null) sendAck(seq)
          })
        }
        socket.onerror = () => {
          // The close event follows.
        }
        socket.onclose = (event: CloseEvent) => finish(stopped ? 'stopped' : cutMark ? 'cut' : closeKind(event.code))
      })
    }

    const loop = async (): Promise<void> => {
      let tries = 0
      while (!stopped) {
        const user = inside.userId()
        if (user === null) {
          cutMark = false
          tries = 0
          const why = await wait()
          if (stopped || why === 'stopped') break
          continue
        }
        if (cutMark) {
          cutMark = false
          tries = 0
        }
        let ticket: string
        try {
          const answer = await http.json<{ ticket?: unknown }>('/api/v1/live/ticket', { method: 'POST' })
          if (!answer || typeof answer.ticket !== 'string' || answer.ticket === '') throw new Error('no ticket')
          ticket = answer.ticket
        } catch {
          if (stopped) break
          if (cutMark || inside.userId() !== user) {
            cutMark = false
            tries = 0
            continue
          }
          const why = await backoff(tries)
          if (stopped) break
          if (why === 'timeout') tries = Math.min(tries + 1, 6)
          else {
            tries = 0
            cutMark = false
          }
          continue
        }
        if (stopped) break
        if (cutMark || inside.userId() !== user) {
          cutMark = false
          tries = 0
          continue
        }
        const end = await openLine(user, ticket)
        if (stopped) break
        if (end.held) tries = 0
        if (end.kind === 'cut') {
          cutMark = false
          tries = 0
          continue
        }
        if (end.kind === 'missed') {
          if (tries === 0) {
            tries = 1
            cutMark = false
            continue
          }
          const why = await backoff(tries)
          if (stopped) break
          if (why === 'timeout') tries = Math.min(tries + 1, 6)
          else tries = 0
          cutMark = false
          continue
        }
        if (end.kind === 'replaced') {
          tries = 0
          cutMark = false
          const why = await wait()
          if (stopped || why === 'stopped') break
          cutMark = false
          continue
        }
        if (end.kind === 'refused') {
          tries = 0
          if (inside.userId() !== user) {
            cutMark = false
            continue
          }
          const outcome = await askWhy()
          if (stopped) break
          if (cutMark || inside.userId() !== user) {
            cutMark = false
            continue
          }
          if (outcome === 'refused') {
            cutMark = false
            const why = await wait()
            if (stopped || why === 'stopped') break
            cutMark = false
            continue
          }
          const why = await backoff(tries)
          if (stopped) break
          if (why === 'timeout') tries = Math.min(tries + 1, 6)
          else tries = 0
          cutMark = false
          continue
        }
        const why = await backoff(tries)
        if (stopped) break
        if (why === 'timeout') tries = Math.min(tries + 1, 6)
        else tries = 0
        cutMark = false
      }
    }

    cutters.add(cut)
    pokers.add(poke)
    void loop().catch(() => {
      // The line never throws into the app.
    })

    return {
      ack(connId, seq) {
        if (connId === activeConn && sendAck !== null) sendAck(seq)
      },
      stop,
    }
  }

  const reconcile = (): void => {
    if (!leading) return
    const wanted = new Map<string, Question>()
    for (const q of localQuestionList()) wanted.set(q.key, q)
    if (mode === 'shared') {
      for (const follower of followers.values()) {
        for (const q of follower.questions) wanted.set(q.key, q)
      }
    }
    for (const [key, runner] of [...runners]) {
      if (!wanted.has(key)) {
        runner.stop()
        runners.delete(key)
      }
    }
    for (const [key, q] of wanted) {
      if (!runners.has(key)) runners.set(key, startRunner(q))
    }
    if (wanted.size === 0) leaveLeader()
  }

  const cleanupIfIdle = (): void => {
    if (localSubs.size > 0 || leading || lockPending) return
    closeListeners()
    const ch = channel
    channel = null
    if (ch) {
      try {
        ch.onmessage = null
        ch.close()
      } catch {
        // Already closed.
      }
    }
  }

  const leaveLeader = (): void => {
    if (!leading) return
    leading = false
    for (const runner of runners.values()) runner.stop()
    runners.clear()
    if (heartbeat !== null) {
      clearInterval(heartbeat)
      heartbeat = null
    }
    followers.clear()
    const release = releaseLock
    releaseLock = null
    release?.()
    cleanupIfIdle()
  }

  const onChannelMessage = (data: unknown): void => {
    if (!data || typeof data !== 'object') return
    const msg = data as Record<string, unknown>
    const kind = msg.kind
    if (kind === 'ask' || kind === 'here') {
      if (typeof msg.from !== 'string' || msg.from === tabId) return
      const questions = parseQuestions(msg.questions)
      if (kind === 'ask') {
        if (!leading) return
        followers.set(msg.from, { questions, seenAt: Date.now() })
        reconcile()
      } else {
        if (!leading) return
        followers.set(msg.from, { questions, seenAt: Date.now() })
        reconcile()
      }
      return
    }
    if (kind === 'where') {
      if (leading) return
      if (localSubs.size > 0) post({ kind: 'here', from: tabId, questions: localQuestionList() })
      return
    }
    if (kind === 'signal') {
      if (leading) return
      const questionKey = msg.questionKey
      const connId = msg.connId
      const user = msg.user
      const wire = toWire(msg.wire)
      if (typeof questionKey !== 'string' || typeof connId !== 'number' || typeof user !== 'string' || !wire) return
      if (inside.userId() !== user) return
      for (const sub of [...localSubs]) {
        if (sub.question.key === questionKey) {
          deliverSub(sub, wire, (seq) => post({ kind: 'ack', from: tabId, questionKey, connId, seq }))
        }
      }
      return
    }
    if (kind === 'ack') {
      if (!leading) return
      const questionKey = msg.questionKey
      const connId = msg.connId
      const seq = msg.seq
      if (typeof questionKey !== 'string' || typeof connId !== 'number' || typeof seq !== 'number') return
      runners.get(questionKey)?.ack(connId, seq)
    }
  }

  const openChannel = (): void => {
    const ch = new BroadcastChannel(lockName)
    channel = ch
    ch.onmessage = (event: MessageEvent) => onChannelMessage(event.data)
  }

  const announce = (): void => {
    post({ kind: 'ask', from: tabId, questions: localQuestionList() })
  }

  const requestLock = (): void => {
    if (mode !== 'shared' || leading || lockPending) return
    if (localSubs.size === 0) return
    const controller = new AbortController()
    lockController = controller
    lockPending = true
    const request = navigator.locks.request(lockName, { signal: controller.signal }, async () => {
      if (lockController === controller) {
        lockController = null
        lockPending = false
      }
      if (controller.signal.aborted || localSubs.size === 0) {
        cleanupIfIdle()
        return
      }
      leading = true
      let release!: () => void
      const hold = new Promise<void>((resolve) => {
        release = resolve
      })
      releaseLock = () => release()
      openListeners()
      followers.clear()
      post({ kind: 'where', from: tabId })
      heartbeat = setInterval(() => {
        const now = Date.now()
        for (const [id, follower] of followers) {
          if (now - follower.seenAt > FOLLOW_STALE_MS) followers.delete(id)
        }
        post({ kind: 'where', from: tabId })
        reconcile()
      }, HEARTBEAT_MS)
      ;(heartbeat as unknown as { unref?: () => void }).unref?.()
      reconcile()
      await hold
    })
    void request.catch(() => {
      if (lockController === controller) {
        lockController = null
        lockPending = false
      }
      cleanupIfIdle()
    })
  }

  const ensureStarted = (): void => {
    openListeners()
    if (mode === 'shared' && channel === null) {
      try {
        openChannel()
      } catch {
        mode = 'solo'
        channel = null
      }
    }
    if (mode === 'solo') {
      leading = true
      reconcile()
      return
    }
    if (leading) {
      reconcile()
    } else {
      announce()
      requestLock()
    }
  }

  const signals = (onSignal: (signal: AccountSignal) => void, options?: SignalOptions): (() => void) => {
    const products = cleanProducts(options?.products)
    if (products.length === 0) return () => {}
    const question = questionOf(products, cleanDevice(options?.deviceId))
    const sub: Sub = { question, onSignal }
    localSubs.add(sub)
    ensureStarted()
    return () => {
      if (!localSubs.delete(sub)) return
      if (leading) reconcile()
      else if (mode === 'shared') {
        announce()
        if (localSubs.size === 0 && lockController !== null) {
          const controller = lockController
          lockController = null
          lockPending = false
          controller.abort()
        }
      }
      cleanupIfIdle()
    }
  }

  return { signals }
}
