/**
 * F8 — the greys in dark. Computes the contrast from `packages/shared/src/tokens.css`
 * itself: `--color-ink-4` in dark must reach 4.5 to 1 on the page and on paper-2
 * (where the key sign of Ctrl+K sits), and the light colours stay as they were.
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

const css = readFileSync(new URL('../packages/shared/src/tokens.css', import.meta.url), 'utf8')

/** The oklch value of every `--color-<name>` in a block of the file. */
function colorsOf(block: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const match of block.matchAll(/--color-([a-z0-9-]+):\s*(oklch\([^)]*\))/g)) {
    out[match[1]] = match[2]
  }
  return out
}

function blockOf(source: string, selector: RegExp): string {
  const match = selector.exec(source)
  if (!match) throw new Error(`no ${selector} block in tokens.css`)
  const open = source.indexOf('{', match.index)
  let depth = 0
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth++
    else if (source[i] === '}') {
      depth--
      if (depth === 0) return source.slice(open + 1, i)
    }
  }
  throw new Error(`unclosed ${selector} block in tokens.css`)
}

const light = colorsOf(blockOf(css, /(?:^|\n)@theme\s*\{/))
const dark = colorsOf(blockOf(css, /(?:^|\n)\.dark\s*\{/))

type Oklch = [number, number, number]

function parseOklch(value: string | undefined): Oklch {
  const m = value?.match(/oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\)/)
  if (!m) throw new Error(`not an oklch colour: ${String(value)}`)
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

/** OKLCH to linear sRGB (Ottosson), clamped into the gamut, then relative luminance. */
function luminance([L, C, H]: Oklch): number {
  const a = C * Math.cos((H * Math.PI) / 180)
  const b = C * Math.sin((H * Math.PI) / 180)
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b
  const s_ = L - 0.0894841775 * a - 1.291485548 * b
  const l = l_ ** 3
  const m = m_ ** 3
  const s = s_ ** 3
  const clamp = (x: number) => Math.min(1, Math.max(0, x))
  const r = clamp(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s)
  const g = clamp(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s)
  const bb = clamp(-0.0041960863 * l - 0.7044186147 * m + 1.707614701 * s)
  return 0.2126 * r + 0.7152 * g + 0.0722 * bb
}

function contrast(block: Record<string, string>, fg: string, bg: string): number {
  const a = luminance(parseOklch(block[fg]))
  const b = luminance(parseOklch(block[bg]))
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

describe('F8: the greys in dark', () => {
  test('ink-4 in dark reaches 4.5 to 1 on the page and on paper-2', () => {
    expect(contrast(dark, 'ink-4', 'paper')).toBeGreaterThanOrEqual(4.5)
    expect(contrast(dark, 'ink-4', 'paper-2')).toBeGreaterThanOrEqual(4.5)
    // The value the drawing names, not another that happens to pass.
    expect(dark['ink-4']).toBe('oklch(0.60 0.008 78)')
  })

  test('the signs keep their 3 to 1 in dark', () => {
    expect(contrast(dark, 'ink-4', 'paper')).toBeGreaterThanOrEqual(3)
    expect(contrast(dark, 'ink-4', 'paper-2')).toBeGreaterThanOrEqual(3)
  })

  test('the light greys stay as they were', () => {
    expect(light['ink-4']).toBe('oklch(0.68 0.008 80)')
    expect(light['paper']).toBe('oklch(0.985 0.004 85)')
    expect(light['paper-2']).toBe('oklch(0.968 0.006 85)')
  })

  test('the other dark inks were not moved', () => {
    expect(dark['ink']).toBe('oklch(0.965 0.004 85)')
    expect(dark['ink-2']).toBe('oklch(0.76 0.006 80)')
    expect(dark['ink-3']).toBe('oklch(0.62 0.008 80)')
  })
})
