/**
 * What the support pages keep in memory only: the list of tickets, what somebody was typing, and
 * how to tell whether a message whose answer was lost arrived after all. Nothing here is written
 * to a store, a log or an address.
 */
import { ApiError, getAuthStamp } from '@beebeeb/shared'
import {
  listSupportTickets,
  type SupportTicket,
  type SupportTicketMessage,
} from './api-support'

export const TICKETS_KEY = 'support-tickets'
export const ticketKey = (id: string) => `support-ticket:${id}`

/** The message may have arrived. */
export const UNSURE =
  "We can't see yet whether your message was sent. Press Send again in a moment: we look first, so it won't arrive twice."

export async function readTickets(): Promise<SupportTicket[]> {
  return (await listSupportTickets()).tickets
}

/** What somebody was typing, for the account that typed it. Another account starts empty. */
const drafts = new Map<string, string>()
let draftsOf: string | null | undefined = undefined

function currentDrafts(): Map<string, string> {
  const { userId } = getAuthStamp()
  if (userId !== draftsOf) {
    drafts.clear()
    draftsOf = userId
  }
  return drafts
}

export function draftOf(field: string): string {
  return currentDrafts().get(field) ?? ''
}

export function keepDraft(field: string, text: string): void {
  const mine = currentDrafts()
  if (text === '') mine.delete(field)
  else mine.set(field, text)
}

/** No answer, or one that says nothing: the message may have arrived. */
export function answerLost(err: unknown): boolean {
  if (!(err instanceof ApiError)) return true
  return err.status === 0 || err.status >= 500
}

export function arrivedTicket(before: ReadonlySet<string>, now: SupportTicket[], subject: string): boolean {
  return now.some((t) => !before.has(t.id) && t.subject === subject)
}

export function arrivedReply(before: ReadonlySet<string>, now: SupportTicketMessage[], text: string): boolean {
  return now.some((m) => m.direction === 'inbound' && !before.has(m.id) && m.body === text)
}
