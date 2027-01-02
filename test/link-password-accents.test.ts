/** A link password with accents: the bytes in the header, and the form that opens the link. */
import { describe, expect, test } from 'bun:test'
import { ApiError } from '@beebeeb/shared'
import { openLockedShare, passphraseHeaders } from '../src/lib/link-passphrase'

const COMPOSED = 'M\u00fcnchen caf\u00e9'
const DECOMPOSED = COMPOSED.normalize('NFD')

describe('link password with accents', () => {
  test('the header carries the UTF-8 bytes', () => {
    const value = new Headers(passphraseHeaders(COMPOSED)).get('X-Share-Passphrase') ?? ''
    const bytes = Uint8Array.from(value, (c) => c.charCodeAt(0))
    expect(new TextDecoder().decode(bytes)).toBe(COMPOSED)
    expect(passphraseHeaders('plain words')).toEqual({ 'X-Share-Passphrase': 'plain words' })
    expect(passphraseHeaders(undefined)).toEqual({})
  })

  test('the typed form goes first, then the composed one, and the one that opened it is kept', async () => {
    const opens = (made: string) => {
      const tried: string[] = []
      return {
        tried,
        verify: async (p: string) => {
          tried.push(p)
          if (p !== made) throw new ApiError('Unauthorized', 401)
          return 'open'
        },
      }
    }
    const old = opens(DECOMPOSED)
    expect(await openLockedShare(DECOMPOSED, old.verify)).toEqual({ data: 'open', passphrase: DECOMPOSED })
    expect(old.tried).toHaveLength(1)

    const now = opens(COMPOSED)
    expect(await openLockedShare(DECOMPOSED, now.verify)).toEqual({ data: 'open', passphrase: COMPOSED })
  })

  test('a password without another form is asked once', async () => {
    let asked = 0
    const refuse = async () => { asked += 1; throw new ApiError('Unauthorized', 401) }
    await expect(openLockedShare('plain words', refuse)).rejects.toThrow('Unauthorized')
    expect(asked).toBe(1)
  })
})
