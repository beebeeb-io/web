/**
 * Static checks that both nginx configs hand out the precompressed .br/.gz siblings
 * of hashed /assets/ scripts, styles and wasm with one Content-Encoding and gzip off,
 * and that the Dockerfile that belongs to each runs the precompress step before version.json.
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import path from 'path'

function locationBlocks(src: string): { header: string; body: string; start: number }[] {
  const out: { header: string; body: string; start: number }[] = []
  const re = /^\s*location\s+([^{]+)\{/gm
  let m: RegExpExecArray | null
  while ((m = re.exec(src))) {
    let depth = 1
    let i = re.lastIndex
    while (depth > 0 && i < src.length) {
      if (src[i] === '{') depth++
      else if (src[i] === '}') depth--
      i++
    }
    out.push({ header: m[1].trim(), body: src.slice(re.lastIndex, i - 1), start: m.index ?? 0 })
  }
  return out
}

/** Directives only — comments stripped, so a comment cannot satisfy the check. */
function directives(body: string): string {
  return body
    .split('\n')
    .map((l) => l.replace(/#.*$/, ''))
    .join('\n')
}

function mapBlock(src: string, name: string): string {
  const re = new RegExp(`map\\s+\\$http_accept_encoding\\s+\\$${name}\\s*\\{([^}]*)\\}`, 'm')
  const m = src.match(re)
  expect(m).not.toBeNull()
  return m![1]
}

const configs = [
  { conf: 'nginx.conf', docker: 'Dockerfile' },
  { conf: 'nginx.account.conf', docker: 'Dockerfile.account' },
]

for (const { conf, docker } of configs) {
  describe(`${conf}: precompressed hashed assets`, () => {
    const src = readFileSync(path.join(__dirname, '..', conf), 'utf8')
    const blocks = locationBlocks(src)
    const assetBlocks = blocks.filter((b) => /^~\*\s+\^\/assets\//.test(b.header))
    const general = blocks.find((b) => /\\\.\(js\|css\|wasm/.test(b.header))!

    test('exactly three /assets/ locations, one per extension, each before the general one', () => {
      expect(assetBlocks.length).toBe(3)
      expect(general).toBeDefined()
      for (const b of assetBlocks) expect(b.start).toBeLessThan(general.start)
    })

    test('each has gzip off, Vary, $asset_encoding, precompressed try_files and the right default_type', () => {
      const expected: Record<string, string> = {
        '\\.js$': 'application/javascript',
        '\\.css$': 'text/css',
        '\\.wasm$': 'application/wasm',
      }
      for (const [suffix, type] of Object.entries(expected)) {
        const b = assetBlocks.find((x) => x.header.includes(suffix))
        expect(b).toBeDefined()
        const d = directives(b!.body)
        expect(/^\s*gzip\s+off\s*;/m.test(d)).toBe(true)
        expect(/^\s*add_header\s+Vary\s+"Accept-Encoding"\s+always\s*;/m.test(d)).toBe(true)
        expect(/^\s*add_header\s+Content-Encoding\s+\$asset_encoding\s+always\s*;/m.test(d)).toBe(true)
        expect(/^\s*try_files\s+\$uri\$asset_suffix\s+=404\s*;/m.test(d)).toBe(true)
        expect(new RegExp(`^\\s*default_type\\s+${type.replace('/', '\\/')}\\s*;`, 'm').test(d)).toBe(true)
      }
    })

    test('every add_header of the general location is in each /assets/ location', () => {
      const generalHeaders = directives(general.body)
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.startsWith('add_header '))
      expect(generalHeaders.length).toBeGreaterThan(0)
      for (const b of assetBlocks) {
        const d = directives(b.body)
        for (const h of generalHeaders) {
          expect([b.header, h, d.includes(h)]).toEqual([b.header, h, true])
        }
      }
    })

    test('br stands before gzip in both maps', () => {
      for (const name of ['asset_suffix', 'asset_encoding']) {
        const body = mapBlock(src, name)
        const br = body.indexOf('~*\\bbr\\b')
        const gz = body.indexOf('~*\\bgzip\\b')
        expect(br).toBeGreaterThanOrEqual(0)
        expect(gz).toBeGreaterThan(br)
      }
      expect(/\$asset_suffix\s*\{[^}]*"~\*\\bbr\\b"\s+"\.br"[^}]*"~\*\\bgzip\\b"\s+"\.gz"/.test(src)).toBe(true)
      expect(/\$asset_encoding\s*\{[^}]*"~\*\\bbr\\b"\s+"br"[^}]*"~\*\\bgzip\\b"\s+"gzip"/.test(src)).toBe(true)
    })

    test(`${docker} runs scripts/precompress-assets.mjs before version.json is written`, () => {
      // One RUN can go on over several lines.
      const dk = readFileSync(path.join(__dirname, '..', docker), 'utf8').replace(/\\\n/g, ' ')
      const line = dk.split('\n').find((l) => l.includes('scripts/precompress-assets.mjs'))
      expect(line).toBeDefined()
      expect(line!.indexOf('scripts/precompress-assets.mjs')).toBeLessThan(line!.indexOf('version.json'))
      expect(line).toContain('gen-wasm-sri.mjs')
    })
  })
}
