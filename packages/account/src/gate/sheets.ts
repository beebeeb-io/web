// The questions that wait for an answer: `confirm` and `askOldMasterKey` of the client put one in, the mounted gate shows it.
import type { ConfirmQuestion, OldMasterKeyQuestion } from '../types'

export type Sheet =
  | { kind: 'confirm'; question: ConfirmQuestion; done: (token: string | null) => void }
  | { kind: 'old-master-key'; question: OldMasterKeyQuestion; done: (worked: boolean) => void }

/** One at a time, in the order they were asked. */
export interface Sheets {
  readonly current: Sheet | null
  subscribe(listener: () => void): () => void
  /** Rejects when no gate is mounted. */
  confirm(question: ConfirmQuestion): Promise<string | null>
  askOldMasterKey(question: OldMasterKeyQuestion): Promise<boolean>
  /** The gate calls it when it mounts, and the function it gives when it goes: open questions end with null or false then. */
  mounted(): () => void
  /** The account they were asked for is gone: open questions end with null or false. */
  end(): void
}

export function createSheets(): Sheets {
  let mounts = 0
  let queue: Sheet[] = []
  const listeners = new Set<() => void>()
  const changed = () => listeners.forEach((l) => l())
  const add = (sheet: Sheet) => {
    if (mounts === 0) throw new Error('AccountGate is not mounted')
    queue = [...queue, sheet]
    changed()
  }
  const remove = (sheet: Sheet) => {
    queue = queue.filter((s) => s !== sheet)
    changed()
  }
  const end = () => {
    for (const sheet of queue) {
      if (sheet.kind === 'confirm') sheet.done(null)
      else sheet.done(false)
    }
  }
  return {
    end,
    get current() {
      return queue[0] ?? null
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    confirm: async (question) =>
      new Promise((resolve, reject) => {
        const sheet: Sheet = { kind: 'confirm', question, done: (token) => (remove(sheet), resolve(token)) }
        try {
          add(sheet)
        } catch (e) {
          reject(e as Error)
        }
      }),
    askOldMasterKey: async (question) =>
      new Promise((resolve, reject) => {
        const sheet: Sheet = { kind: 'old-master-key', question, done: (worked) => (remove(sheet), resolve(worked)) }
        try {
          add(sheet)
        } catch (e) {
          reject(e as Error)
        }
      }),
    mounted() {
      mounts += 1
      return () => {
        mounts -= 1
        if (mounts === 0) end()
      }
    },
  }
}
