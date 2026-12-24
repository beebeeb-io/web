// One live socket for one question: asking for a ticket, opening the line, and coming back (or waiting) when it ends.
import type { Http } from './inner'
import type { Question, WireSignal } from './live-wire'
import { wireFromText } from './live-wire'

const OPEN_TIMEOUT_MS = 30_000
const HELD_MS = 30_000

export type EndKind = 'cut' | 'stopped' | 'refused' | 'missed' | 'replaced' | 'broken'
export interface End {
  kind: EndKind
  held: boolean
}

export const closeKind = (code: number): EndKind => {
  if (code === 4001) return 'refused'
  if (code === 4002) return 'missed'
  if (code === 4003) return 'replaced'
  return 'broken'
}

export interface RunnerHost {
  question: Question
  userId(): string | null
  http: Pick<Http, 'liveUrl' | 'json'>
  askWhy(): Promise<'refused' | 'ok' | 'error'>
  publish(question: Question, user: string, connId: number, wire: WireSignal, ack: (seq: number) => void): void
}

export interface Runner {
  ack(connId: number, seq: number): void
  stop(): void
  cut(): void
  poke(): void
}

/** Opens and keeps the line for one question. A cut is a signal to reconnect now; stop ends it for good. */
export function startRunner(host: RunnerHost): Runner {
  const { question, http, publish } = host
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
      const user = host.userId()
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
        if (cutMark || host.userId() !== user) {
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
      if (cutMark || host.userId() !== user) {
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
        if (host.userId() !== user) {
          cutMark = false
          continue
        }
        // 4001 does not come back: ask once why, then stay put until the app is used again or the session changes.
        await host.askWhy()
        if (stopped) break
        if (cutMark || host.userId() !== user) {
          cutMark = false
          continue
        }
        cutMark = false
        const why = await wait()
        if (stopped || why === 'stopped') break
        continue
      }
      const why = await backoff(tries)
      if (stopped) break
      if (why === 'timeout') tries = Math.min(tries + 1, 6)
      else tries = 0
      cutMark = false
    }
  }

  void loop().catch(() => {
    // The line never throws into the app.
  })

  return {
    ack(connId, seq) {
      if (connId === activeConn && sendAck !== null) sendAck(seq)
    },
    stop,
    cut,
    poke,
  }
}
