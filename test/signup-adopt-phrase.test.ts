import { beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { mockModuleScoped } from './helpers/scoped-module-mock'

// po-16: sign-up adopts the offline Pass vault's master key. No React rendering in this harness
// (no jsdom), so the step's logic lives in pure helpers and the unmount rule is checked on the source.

const calls: { handle: number; op: string; args: unknown[] }[] = []
let reply: { ok: true; value: null } | { ok: false; code: string; message: string } = { ok: true, value: null }

/** What reached a worker, in order: `shared:` through withProxy, `own:` through the sign-up's own one. */
const log: string[] = []
let failNew = false
let failDispose = false

const fakeProxy = (via: 'shared' | 'own') => ({
  ceremonyCall: async (handle: number, op: string, args: unknown[]) => {
    log.push(`${via}:ceremonyCall`)
    calls.push({ handle, op, args })
    return reply
  },
  ceremonyNew: async () => {
    log.push(`${via}:ceremonyNew`)
    if (failNew) throw new Error('no ceremony')
    return 11
  },
  ceremonyDispose: async (handle: number) => {
    log.push(`${via}:ceremonyDispose:${handle}`)
    if (failDispose) throw new Error('no dispose')
  },
  breachCheckNew: async () => {
    log.push(`${via}:breachCheckNew`)
    return { handle: 21, prefix: 'ABCDE' }
  },
  breachCheckEvaluate: async (handle: number) => {
    log.push(`${via}:breachCheckEvaluate:${handle}`)
    return { ok: true, value: { kind: 'clean', count: 0, allows_proceeding: true, check_failed: false } }
  },
  breachCheckDispose: async (handle: number) => {
    log.push(`${via}:breachCheckDispose:${handle}`)
  },
})

await mockModuleScoped('../src/lib/crypto/service', import.meta.dir, {
  withProxy: async (fn: (p: unknown) => unknown) => fn(fakeProxy('shared')),
  startOwnWorker: async () => {
    log.push('start')
    return {
      run: async (fn: (p: unknown) => unknown) => fn(fakeProxy('own')),
      stop: () => {
        log.push('stop')
      },
    }
  },
})

const { CeremonyProxy, CeremonyError, createSignupCeremony } = await import('../src/lib/crypto/ceremony')
const { adoptPhraseMessage, adoptTypedPhrase, spreadPastedPhrase } = await import(
  '../src/components/onboarding/signup-flow'
)

const NOT_VALID = 'That is not a valid master key. Check the 12 words and their order.'

describe('adoptPhrase routes to the worker', () => {
  test('CeremonyProxy.adoptPhrase sends the phrase as an adoptPhrase ceremony call', async () => {
    calls.length = 0
    reply = { ok: true, value: null }
    await new CeremonyProxy(7).adoptPhrase('a b c')
    expect(calls).toEqual([{ handle: 7, op: 'adoptPhrase', args: ['a b c'] }])
  })

  test('the worker handles the message type', () => {
    const src = readFileSync(new URL('../src/workers/crypto.worker.ts', import.meta.url), 'utf8')
    expect(src).toContain("adoptPhrase: { args: [phrase: string]; result: null }")
    expect(src).toContain("case 'adoptPhrase': c.adoptPhrase(a[0] as string); return null")
  })
})

describe('a sign-up keeps to one worker of its own', () => {
  const config = {
    minLength: 12,
    emailVerificationRequired: true,
    verifyWordCount: 3,
    breachCheckRequired: true,
    breachFailOpen: true,
  }
  beforeEach(() => {
    log.length = 0
    failNew = false
    failDispose = false
    reply = { ok: true, value: null }
  })

  test('createSignupCeremony makes the ceremony there and later calls go there too', async () => {
    const ceremony = await createSignupCeremony(config)
    await ceremony.emailVerified()
    expect(log).toEqual(['start', 'own:ceremonyNew', 'own:ceremonyCall'])
  })

  test('dispose frees the ceremony and then stops the worker, once', async () => {
    const ceremony = await createSignupCeremony(config)
    log.length = 0
    await ceremony.dispose()
    await ceremony.dispose()
    expect(log).toEqual(['own:ceremonyDispose:11', 'stop'])
  })

  test('the worker also stops when freeing the ceremony fails', async () => {
    const ceremony = await createSignupCeremony(config)
    log.length = 0
    failDispose = true
    await ceremony.dispose()
    expect(log).toEqual(['own:ceremonyDispose:11', 'stop'])
  })

  test('a ceremony that cannot be made stops the worker and throws on', async () => {
    failNew = true
    await expect(createSignupCeremony(config)).rejects.toThrow('no ceremony')
    expect(log).toEqual(['start', 'own:ceremonyNew', 'stop'])
  })

  test('the breach check lives in the same worker', async () => {
    const ceremony = await createSignupCeremony(config)
    log.length = 0
    const breach = await ceremony.breachCheck('a long password')
    expect(breach.prefix).toBe('ABCDE')
    await breach.evaluate('ABCDE', '', true)
    await breach.dispose()
    expect(log).toEqual(['own:breachCheckNew', 'own:breachCheckEvaluate:21', 'own:breachCheckDispose:21'])
  })
})

describe('error code to message', () => {
  test('core crypto code maps to the invalid-phrase line', () => {
    expect(adoptPhraseMessage('crypto')).toBe(NOT_VALID)
  })

  test('a rejected adopt returns the message; success returns null', async () => {
    const words = Array.from({ length: 12 }, (_, i) => `w${i}`)
    reply = { ok: false, code: 'crypto', message: 'bad' }
    expect(await adoptTypedPhrase(new CeremonyProxy(1), words)).toBe(NOT_VALID)
    reply = { ok: false, code: 'invalid_state', message: 'x' }
    expect(await adoptTypedPhrase(new CeremonyProxy(1), words)).not.toBe(NOT_VALID)
    reply = { ok: true, value: null }
    calls.length = 0
    expect(await adoptTypedPhrase(new CeremonyProxy(1), words.map((w) => ` ${w.toUpperCase()} `))).toBeNull()
    expect(calls[0].args[0]).toBe(words.join(' '))
    expect(CeremonyError).toBeDefined()
  })
})

describe('paste spreads over the fields', () => {
  test('12 pasted words fill 12 fields, lowercased', () => {
    const out = spreadPastedPhrase('  One TWO three four five six seven eight nine ten eleven twelve\n', 12)
    expect(out).toEqual('one two three four five six seven eight nine ten eleven twelve'.split(' '))
  })
  test('a single word is a normal keystroke, not a paste', () => {
    expect(spreadPastedPhrase('abandon', 12)).toBeNull()
  })
})

describe('the tick goes to core, with no typed confirmation', () => {
  test('CeremonyProxy.acknowledgePhraseSaved sends the op with no args', async () => {
    calls.length = 0
    reply = { ok: true, value: null }
    await new CeremonyProxy(3).acknowledgePhraseSaved()
    expect(calls).toEqual([{ handle: 3, op: 'acknowledgePhraseSaved', args: [] }])
  })
  test('the worker op table has it, and the confirm ops are gone from the screen', () => {
    const worker = readFileSync(new URL('../src/workers/crypto.worker.ts', import.meta.url), 'utf8')
    expect(worker).toContain("case 'acknowledgePhraseSaved': c.acknowledgePhraseSaved(); return null")
    const src = readFileSync(new URL('../src/components/onboarding/signup-flow.tsx', import.meta.url), 'utf8')
    const step = src.slice(src.indexOf('function SaveRecoveryPhraseStep('))
    expect(step).not.toContain('confirmPhrase')
    expect(step).not.toContain('challengePositions')
  })
})

describe('words are cleared when the step is left', () => {
  test('the unmount cleanup empties both the shown and the typed words', () => {
    const src = readFileSync(new URL('../src/components/onboarding/signup-flow.tsx', import.meta.url), 'utf8')
    const step = src.slice(src.indexOf('function SaveRecoveryPhraseStep('))
    expect(step).toMatch(/return \(\) => \{\s*setWords\(\[\]\)\s*setAdoptWords\(\[\]\)\s*\}/)
  })
})
