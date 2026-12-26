// The sealed names of devices and sessions, opened by the worker's own call over the committed core.
import { describe, expect, test } from 'bun:test'
import type * as WasmTypes from 'beebeeb-wasm'
import { clientNameWorkerOps, type SealedClientName } from '../src/workers/crypto-client-names'
import { loadWasm } from './helpers/wasm-crypto-mirror'

const wasm = loadWasm()
const MASTER = new Uint8Array(32).fill(7)
const DEVICE = '11111111-1111-4111-8111-111111111111'
const OTHER_DEVICE = '22222222-2222-4222-8222-222222222222'
const SESSION = '33333333-3333-4333-8333-333333333333'

function sealed(name: string, field: 1 | 2 | 4): SealedClientName {
  const key = new wasm.ClientMetaKey(MASTER)
  const recordKey = field === 1 ? DEVICE : SESSION
  const deviceKey = field === 1 ? null : DEVICE
  const envelope = key.seal(recordKey, deviceKey, field, name)
  key.free()
  return { recordKey, deviceKey, field, envelope }
}

describe('openClientNames', () => {
  const ops = clientNameWorkerOps(async () => wasm)

  test('opens a device and a session in one call, in the order asked', async () => {
    const rows = [sealed('work-laptop/Photos', 2), sealed('work-laptop', 1), sealed('/Photos', 4)]
    expect(await ops.openClientNames(MASTER, rows)).toEqual(['work-laptop/Photos', 'work-laptop', '/Photos'])
  })

  test('a row that does not open gives no name and leaves the others alone', async () => {
    const good = sealed('work-laptop', 1)
    const rows: SealedClientName[] = [
      { ...sealed('work-laptop/Photos', 2), deviceKey: OTHER_DEVICE },
      { ...good, envelope: 'bbcm1.AAAA' },
      good,
    ]
    expect(await ops.openClientNames(MASTER, rows)).toEqual([null, null, 'work-laptop'])
    expect(await ops.openClientNames(new Uint8Array(32).fill(8), [good])).toEqual([null])
  })

  test('the key is freed, also when the call fails', async () => {
    let freed = 0
    class Key {
      openMany() { throw new Error('no') }
      free() { freed += 1 }
    }
    const failing = clientNameWorkerOps(async () => ({ ClientMetaKey: Key }) as unknown as typeof WasmTypes)
    await expect(failing.openClientNames(MASTER, [])).rejects.toThrow('no')
    expect(freed).toBe(1)
  })
})
