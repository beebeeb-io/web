#!/usr/bin/env node
/** Writes a .br and a .gz copy beside every built script, style and wasm so nginx can hand out the ready file. */

import { brotliCompressSync, brotliDecompressSync, constants, gzipSync, gunzipSync } from 'node:zlib'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const EXTENSIONS = ['.js', '.css', '.wasm']

/**
 * Compress every `.js`, `.css` and `.wasm` directly in `<dir>/assets` to `<name>.br` and `<name>.gz`,
 * then read each copy back and compare it with the original.
 */
export function precompress(dir) {
  const assetsDir = join(dir, 'assets')
  const names = readdirSync(assetsDir).filter((name) => EXTENSIONS.some((ext) => name.endsWith(ext)))
  if (!names.some((name) => name.endsWith('.js')) || !names.some((name) => name.endsWith('.wasm'))) {
    throw new Error(`no scripts in ${assetsDir}`)
  }

  let plain = 0
  let br = 0
  let gz = 0
  for (const name of names) {
    const file = join(assetsDir, name)
    const bytes = readFileSync(file)
    const brBytes = brotliCompressSync(bytes, {
      params: {
        [constants.BROTLI_PARAM_QUALITY]: 11,
        [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length,
      },
    })
    const gzBytes = gzipSync(bytes, { level: 9 })
    writeFileSync(`${file}.br`, brBytes)
    writeFileSync(`${file}.gz`, gzBytes)
    if (!brotliDecompressSync(readFileSync(`${file}.br`)).equals(bytes)) {
      throw new Error(`${name}.br does not read back to the same bytes`)
    }
    if (!gunzipSync(readFileSync(`${file}.gz`)).equals(bytes)) {
      throw new Error(`${name}.gz does not read back to the same bytes`)
    }
    plain += bytes.length
    br += brBytes.length
    gz += gzBytes.length
  }
  return { files: names.length, plain, br, gz }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  try {
    const dir = process.argv[2] ? resolve(process.cwd(), process.argv[2]) : resolve('dist')
    const { files, plain, br, gz } = precompress(dir)
    console.log(`[precompress] ${files} files, ${plain} to ${br} bytes (br), ${gz} bytes (gz)`)
  } catch (err) {
    console.error(`[precompress] ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  }
}
