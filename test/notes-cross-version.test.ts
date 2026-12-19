/**
 * cvc/20: notes across web builds. W1 (12-19): after web moved to core 57e8116,
 * is a note sealed by the NEW build readable by a tab still running the OLD
 * build (production web, wasm of drop-confirm-3-web-wasm-mkn), and the reverse?
 *
 * Loads two real wasm builds side by side: the vendored one in this tree (new)
 * and the one of web main 850d146c (before cvc/02), committed under
 * test/fixtures/wasm-850d146c (OLD_WEB_REF=<ref> reads another ref out of git). No mocks: raw core crypto, both directions, every pin a note
 * can be sealed with, plus notes stored before the subkey existed.
 */
import { describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const OLD_REF = process.env.OLD_WEB_REF ?? '850d146c'
const PKG = 'packages/beebeeb-wasm'

async function load(js: string, wasmBytes: Uint8Array) {
  const m = await import(js)
  m.initSync({ module: wasmBytes })
  return m
}

const scratch = mkdtempSync(join(tmpdir(), 'bb-notes-xver-'))
// The old build is committed as a fixture (a CI checkout is shallow, so git history cannot be read).
// OLD_WEB_REF still works locally to compare against another ref.
const FIXTURE = join(process.cwd(), 'test/fixtures/wasm-850d146c')
const show = (f: string) =>
  process.env.OLD_WEB_REF
    ? execFileSync('git', ['show', `${OLD_REF}:${PKG}/${f}`], { maxBuffer: 64 << 20 })
    : readFileSync(join(FIXTURE, f))
writeFileSync(join(scratch, 'old.js'), show('beebeeb_wasm.js'))
const oldWasm = await load(join(scratch, 'old.js'), show('beebeeb_wasm_bg.wasm'))
const newWasm = await load(
  join(process.cwd(), PKG, 'beebeeb_wasm.js'),
  readFileSync(join(process.cwd(), PKG, 'beebeeb_wasm_bg.wasm')),
)

const KEY = new Uint8Array(32).map((_, i) => (i * 7 + 3) & 0xff)
const PINS = [0, 2] // 0 = unrecorded (new write rule), 2 = v2-pinned file

describe('note written by the NEW build is read by the OLD build', () => {
  for (const pin of PINS) {
    test(`encrypt_note_for pin ${pin}`, () => {
      const stored = newWasm.encrypt_note_for(KEY, `new→old pin ${pin}`, pin)
      expect(oldWasm.decrypt_note(KEY, stored)).toBe(`new→old pin ${pin}`)
    })
  }
  test('encrypt_note (no pin)', () => {
    expect(oldWasm.decrypt_note(KEY, newWasm.encrypt_note(KEY, 'plain'))).toBe('plain')
  })
})

describe('note written by the OLD build is read by the NEW build', () => {
  for (const pin of PINS) {
    test(`encrypt_note_for pin ${pin}`, () => {
      const stored = oldWasm.encrypt_note_for(KEY, `old→new pin ${pin}`, pin)
      expect(newWasm.decrypt_note(KEY, stored)).toBe(`old→new pin ${pin}`)
    })
  }
  test('raw-key note (the shape web wrote before 1943)', () => {
    const b = oldWasm.encrypt_metadata(KEY, 'legacy') as { nonce: Uint8Array; ciphertext: Uint8Array }
    const stored = JSON.stringify({ cipher_suite: 'V1Aes256Gcm', nonce: Array.from(b.nonce), ciphertext: Array.from(b.ciphertext) })
    expect(newWasm.decrypt_note(KEY, stored)).toBe('legacy')
    expect(oldWasm.decrypt_note(KEY, stored)).toBe('legacy')
  })
})
