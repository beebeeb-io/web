import { describe, expect, test } from 'bun:test'
import { Draft, readText, writeText, type TextForm } from '../src/components/editor/draft'

const bytes = (s: string) => new TextEncoder().encode(s)

describe('Draft', () => {
  test('text typed after a save took its text keeps dirty true', () => {
    const d = new Draft('one\ntwo\n')
    const sent = d.text
    d.text = 'one\ntwo\nthree\n'
    d.saved = sent
    expect(d.dirty).toBe(true)
  })

  test('typing back to the saved text makes it clean again', () => {
    const d = new Draft('one\n')
    d.saved = d.text
    d.text = 'one\ntwo\n'
    expect(d.dirty).toBe(true)
    d.text = 'one\n'
    expect(d.dirty).toBe(false)
  })
})

describe('readText and writeText', () => {
  const roundTrip = (raw: Uint8Array, form: TextForm) => {
    const { text, form: read } = readText(raw)
    expect(read).toEqual(form)
    expect(bytes(writeText(text, read))).toEqual(raw)
    return text
  }

  test('LF lines go through byte for byte', () => {
    const raw = bytes('first\nsecond\n')
    expect(roundTrip(raw, { bom: false, newline: '\n' })).toBe('first\nsecond\n')
  })

  test('CRLF lines go through byte for byte', () => {
    const raw = bytes('first\r\nsecond\r\n')
    expect(roundTrip(raw, { bom: false, newline: '\r\n' })).toBe('first\nsecond\n')
  })

  test('CR lines go through byte for byte', () => {
    const raw = bytes('first\rsecond\r')
    expect(roundTrip(raw, { bom: false, newline: '\r' })).toBe('first\nsecond\n')
  })

  test('a byte order mark stays, and the text has none', () => {
    const raw = bytes('\uFEFFfirst\r\nsecond\r\n')
    const text = roundTrip(raw, { bom: true, newline: '\r\n' })
    expect(text).toBe('first\nsecond\n')
  })

  test('mixed lines get the one there was most of', () => {
    const crlfMost = readText(bytes('a\r\nb\r\nc\nd\n'))
    expect(crlfMost.form.newline).toBe('\r\n')
    expect(crlfMost.text).toBe('a\nb\nc\nd\n')

    const lfMost = readText(bytes('a\r\nb\nc\nd\n'))
    expect(lfMost.form.newline).toBe('\n')

    const crMost = readText(bytes('a\rb\rc\rd\n'))
    expect(crMost.form.newline).toBe('\r')

    // A tie between CRLF and LF keeps CRLF.
    expect(readText(bytes('a\r\nb\n')).form.newline).toBe('\r\n')
    // A tie between CR and LF keeps LF.
    expect(readText(bytes('a\rb\n')).form.newline).toBe('\n')
  })

  test('an empty file stays empty', () => {
    const raw = new Uint8Array(0)
    const { text, form } = readText(raw)
    expect(text).toBe('')
    expect(form).toEqual({ bom: false, newline: '\n' })
    expect(writeText(text, form)).toBe('')
    expect(bytes(writeText(text, form))).toEqual(raw)
  })
})
