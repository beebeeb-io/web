import { describe, expect, test } from 'bun:test'
import { createListingLine } from '../src/pages/drive/folder-listing'

function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

describe('folder listing line', () => {
  test('another folder stops the list that runs', async () => {
    const line = createListingLine()
    const first = deferred<boolean>()
    const seen: string[] = []
    const runA = line.run('a', async (signal) => {
      seen.push('a')
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => resolve(), { once: true })
        void first.promise.then((ok) => { if (ok) resolve() })
      })
    })
    const runB = line.run('b', async (_signal, current) => {
      seen.push('b')
      expect(current()).toBe(true)
    })
    await runB
    expect(seen).toEqual(['a', 'b'])
    first.resolve(true)
    await runA
  })

  test('three wishes for the same folder give two questions', async () => {
    const line = createListingLine()
    const gate = deferred()
    let asked = 0
    const ask = async (_signal: AbortSignal, current: () => boolean) => {
      asked += 1
      if (asked === 1) await gate.promise
      expect(current()).toBe(true)
    }
    const first = line.run('a', ask)
    const second = line.run('a', ask)
    const third = line.run('a', ask)
    expect(asked).toBe(1)
    gate.resolve()
    await Promise.all([first, second, third])
    expect(asked).toBe(2)
    expect(line.busy()).toBe(false)
  })

  test('a change in between draws nothing and asks again', async () => {
    const line = createListingLine()
    let drawn = 0
    let asked = 0
    await line.run('a', async (_signal, current) => {
      asked += 1
      if (asked === 2) { drawn += 1; return }
      line.changed()
      if (current()) drawn += 1
    })
    expect(drawn).toBe(1)
    expect(asked).toBe(2)
  })

  test('an error does not loop', async () => {
    const line = createListingLine()
    let asked = 0
    await line.run('a', async (_signal, current) => {
      asked += 1
      try {
        throw new Error('fail')
      } catch {
        expect(current()).toBe(true)
      }
    })
    expect(asked).toBe(1)
    expect(line.busy()).toBe(false)
  })

  test('a list that is silent for 30 s gives way', async () => {
    let now = 0
    const line = createListingLine(() => now)
    const hang = deferred()
    const started: string[] = []
    const first = line.run('a', async () => {
      started.push('a')
      await hang.promise
    })
    now = 30_000
    await line.run('a', async () => { started.push('a2') })
    expect(started).toEqual(['a', 'a2'])
    hang.resolve()
    await first
  })
})
