import { describe, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { precompress } from '../scripts/precompress-assets.mjs'

describe('precompress-assets', () => {
  function withDir(files: Record<string, Buffer>, fn: (dir: string) => void) {
    const dir = mkdtempSync(path.join(tmpdir(), 'bb-precompress-'))
    mkdirSync(path.join(dir, 'assets'))
    for (const [name, bytes] of Object.entries(files)) writeFileSync(path.join(dir, 'assets', name), bytes)
    try {
      fn(dir)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  const sample = {
    'app-abc123.js': Buffer.from('console.log("hello")'.repeat(40)),
    'style-def456.css': Buffer.from('body { color: red }'.repeat(40)),
    'beebeeb_wasm_bg-ghi789.wasm': Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, ...Array(200).fill(7)]),
    'logo.png': Buffer.from([0x89, 0x50, 0x4e, 0x47]),
  }

  test('writes .br and .gz beside every script, style and wasm, and none beside the png', () => {
    withDir(sample, (dir) => {
      const result = precompress(dir)
      expect(result.files).toBe(3)
      expect(result.br).toBeGreaterThan(0)
      expect(result.gz).toBeGreaterThan(0)
      const names = readdirSync(path.join(dir, 'assets'))
      for (const base of ['app-abc123.js', 'style-def456.css', 'beebeeb_wasm_bg-ghi789.wasm']) {
        expect(names).toContain(`${base}.br`)
        expect(names).toContain(`${base}.gz`)
        const bytes = sample[base as keyof typeof sample]
        expect(brotliDecompressSync(readFileSync(path.join(dir, 'assets', `${base}.br`))).equals(bytes)).toBe(true)
        expect(gunzipSync(readFileSync(path.join(dir, 'assets', `${base}.gz`))).equals(bytes)).toBe(true)
      }
      expect(names).not.toContain('logo.png.br')
      expect(names).not.toContain('logo.png.gz')
    })
  })

  test('throws when there is no wasm', () => {
    const { 'beebeeb_wasm_bg-ghi789.wasm': _wasm, ...rest } = sample
    withDir(rest, (dir) => {
      expect(() => precompress(dir)).toThrow()
    })
  })
})
