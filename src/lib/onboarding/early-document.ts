// The onboarding document is asked before the page code is there, and can wait a little for it.
import { request } from '@beebeeb/shared'

/** How long an early answer can wait to be taken. */
const KEEP_MS = 20_000

interface Held {
  askedAt: number
  answer: Promise<unknown>
}

let kept: Held | null = null

/**
 * Asks the onboarding document now, beside the first render. Called when the path is `/signup`
 * and the document flow is on. A fresh question is not sent again.
 */
export function askDocumentEarly(): void {
  if (kept && Date.now() - kept.askedAt <= KEEP_MS) return
  const answer = request<unknown>('/api/v1/onboarding')
  answer.catch(() => { /* the answer still rejects for whoever takes it */ })
  kept = { askedAt: Date.now(), answer }
}

/** The early answer once, if it is not older than 20 s; null when nothing was asked or it waited too long. */
export function takeEarlyDocument(): Promise<unknown> | null {
  const held = kept
  kept = null
  if (!held || Date.now() - held.askedAt > KEEP_MS) return null
  return held.answer
}
