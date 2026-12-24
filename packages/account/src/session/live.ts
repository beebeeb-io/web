// The live socket: one tab with the Web Lock holds it for all, and passes the signals on over its own BroadcastChannel.
import { ApiError } from '@beebeeb/shared'
import type { AccountSignal, SignalOptions } from '../types'
import type { Http, Inside, Live } from './inner'
import { cleanDevice, cleanProducts, makeSignal, parseQuestions, questionOf, randomId, toWire } from './live-wire'
import type { Question, Sub, WireSignal } from './live-wire'
import { startRunner } from './live-runner'
import type { Runner } from './live-runner'

const STALE_HIDDEN_MS = 75_000
const HEARTBEAT_MS = 20_000
const FOLLOW_STALE_MS = 75_000

export function createLive(inside: Inside, http: Http): Live {
  const lockName = `bb-account-${inside.product.id}-live`
  const tabId = randomId()
  const hasLocks = typeof navigator !== 'undefined' && typeof navigator.locks?.request === 'function'
  const hasChannel = typeof BroadcastChannel === 'function'
  let mode: 'shared' | 'solo' = hasLocks && hasChannel ? 'shared' : 'solo'
  const fallbackProduct = inside.product.id

  const localSubs = new Set<Sub>()
  const runners = new Map<string, Runner>()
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
  let lastUser: string | null = null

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

  const look = (cut: boolean): void => {
    if (mode === 'shared' && !leading && localSubs.size > 0) post({ kind: 'look', from: tabId, cut })
  }

  const onVisibility = (): void => {
    if (typeof document === 'undefined') return
    if (document.visibilityState === 'visible') {
      const hiddenFor = hiddenAt === null ? 0 : Date.now() - hiddenAt
      hiddenAt = null
      if (hiddenFor >= STALE_HIDDEN_MS) cutAll()
      else pokeAll()
      look(hiddenFor >= STALE_HIDDEN_MS)
    } else {
      hiddenAt = Date.now()
    }
  }

  const onOnline = (): void => cutAll()
  const onFocus = (): void => {
    pokeAll()
    look(false)
  }

  const openListeners = (): void => {
    if (listenersOn) return
    listenersOn = true
    lastUser = inside.userId()
    hiddenAt = typeof document !== 'undefined' && document.visibilityState === 'hidden' ? Date.now() : null
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
    if (typeof window !== 'undefined') {
      window.addEventListener('online', onOnline)
      window.addEventListener('focus', onFocus)
    }
    unsubscribeState = inside.onState(() => {
      cutAll()
      const user = inside.userId()
      if (user !== lastUser) {
        lastUser = user
        if (!leading) freshen([...localSubs])
      }
    })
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

  const freshen = (subs: readonly Sub[]): void => {
    if (inside.userId() === null) return
    for (const sub of subs) {
      if (!localSubs.has(sub)) continue
      for (const product of sub.question.products) {
        deliverSub(sub, { type: 'records.changed', product, data: { product } }, () => {})
      }
      deliverSub(sub, { type: 'products.changed', data: {} }, () => {})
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

  /** Gets one answer of the server about the session, once for all tabs of this page's callers. */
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

  const addRunner = (question: Question): Runner => {
    const runner = startRunner({
      question,
      userId: () => inside.userId(),
      http,
      askWhy,
      publish,
    })
    cutters.add(runner.cut)
    pokers.add(runner.poke)
    return runner
  }

  const dropRunner = (runner: Runner): void => {
    cutters.delete(runner.cut)
    pokers.delete(runner.poke)
    runner.stop()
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
        dropRunner(runner)
        runners.delete(key)
      }
    }
    for (const [key, q] of wanted) {
      if (!runners.has(key)) runners.set(key, addRunner(q))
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
    for (const runner of runners.values()) dropRunner(runner)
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
      if (!leading) return
      const questions = parseQuestions(msg.questions, fallbackProduct)
      followers.set(msg.from, { questions, seenAt: Date.now() })
      reconcile()
      return
    }
    if (kind === 'look') {
      if (leading) {
        if (msg.cut === true) cutAll()
        else pokeAll()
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
    const products = cleanProducts(options?.products, fallbackProduct)
    if (products.length === 0) return () => {}
    const question = questionOf(products, cleanDevice(options?.deviceId))
    const sub: Sub = { question, onSignal }
    localSubs.add(sub)
    ensureStarted()
    queueMicrotask(() => freshen([sub]))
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
