import { expect, test } from 'bun:test'
import { mockModuleScoped } from './helpers/scoped-module-mock'

await mockModuleScoped('../src/lib/crypto', import.meta.dir, {
  decryptFileMetadata: async (key: Uint8Array) => ({ name: key[0] === 1 ? 'Trip.pdf' : 'Encrypted file', mimeType: null }),
})
const { readRowName } = await import('../src/lib/row-name')

const row = { id: 'a', name_encrypted: '{sealed}' } as never

test('a name opens with the key of the row, whoever added it', async () => {
  expect(await readRowName(row, async () => new Uint8Array([1]))).toBe('Trip.pdf')
  expect(await readRowName(row, async () => new Uint8Array([2]))).toBeNull()
})

test('a requested file brings its own name', async () => {
  expect(await readRowName(row, async () => ({ name: 'Tax.pdf' }) as never)).toBe('Tax.pdf')
})

test('a plain name needs no key', async () => {
  const plain = { id: 'a', name_encrypted: 'Old folder' } as never
  expect(await readRowName(plain, async () => { throw new Error('no key') })).toBe('Old folder')
})
