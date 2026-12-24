// The standing of the account that is signed in: frozen, unpaid, or on its way to be deleted.
import type { AccountStanding } from '../types'
import { readUnpaid, type Bare } from './who'

export function createStanding(bare: Bare, userId: () => string | null, changed: () => void) {
  let now: AccountStanding = { frozen: false, deletedAfter: null }
  let read: AccountStanding = now
  let unpaidOf: string | null = null
  const set = (id: string) => {
    const next = { frozen: read.frozen || unpaidOf === id, deletedAfter: read.deletedAfter }
    if (next.frozen !== now.frozen || next.deletedAfter !== now.deletedAfter) { now = next; changed() }
  }
  return {
    get now() { return now },
    get deletedAfter() { return read.deletedAfter },
    get unpaid() { return unpaidOf !== null },
    take(id: string, next: AccountStanding) { read = next; set(id) },
    /** Asks whether the plan is unpaid. Never waited for: that answer can take long. */
    look(id: string) {
      void readUnpaid(bare, id).then((unpaid) => {
        if (unpaid === null || userId() !== id) return
        unpaidOf = unpaid ? id : null
        set(id)
      })
    },
  }
}
