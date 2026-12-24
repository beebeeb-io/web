// Between the tabs of one app: only the four words, never a key or a token.
export type TabMessage = 'locked' | 'signed-out' | 'signed-in' | 'stay'

export interface Tabs {
  /** Tells every other tab of the app. */
  post(type: TabMessage): void
  /** Returns the function that stops it. */
  onMessage(listener: (type: TabMessage) => void): () => void
  close(): void
}

const MESSAGES: readonly TabMessage[] = ['locked', 'signed-out', 'signed-in', 'stay']

export function createTabs(productId: string): Tabs {
  let channel: BroadcastChannel | null = null
  try {
    if (typeof BroadcastChannel !== 'undefined') channel = new BroadcastChannel(`bb-account-${productId}`)
  } catch {
    channel = null
  }
  const listeners = new Set<(type: TabMessage) => void>()
  const onRaw = (event: MessageEvent) => {
    const data = event.data as { type?: unknown } | null
    if (!data || typeof data !== 'object') return
    const type = data.type
    if (typeof type !== 'string' || !(MESSAGES as readonly string[]).includes(type)) return
    const msg = type as TabMessage
    listeners.forEach((l) => l(msg))
  }
  if (channel) channel.addEventListener('message', onRaw)
  return {
    post(type) {
      if (!MESSAGES.includes(type)) return
      try {
        channel?.postMessage({ type })
      } catch {
        // the channel is closed
      }
    },
    onMessage(listener) {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    close() {
      listeners.clear()
      if (!channel) return
      try {
        channel.removeEventListener('message', onRaw)
        channel.close()
      } catch {
        // already closed
      }
      channel = null
    },
  }
}
