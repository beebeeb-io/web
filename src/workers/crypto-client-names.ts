/**
 * The names of the account's devices and sessions, and the folders they sync. They arrive sealed; core's client-metadata key
 * opens them. The key is made here for one call and freed at its end: it never reaches the page.
 *
 * The worker spreads `clientNameWorkerOps(ensureWasm)` into its Comlink surface.
 */
import type * as WasmTypes from 'beebeeb-wasm'

/** Core's field numbers: 1 is a device's name, 2 a session's, 4 the folder in Drive a session syncs with. */
export interface SealedClientName {
  /** The record's own `client_key`. */
  recordKey: string
  /** For a session its device's `client_key`; null for a device. */
  deviceKey: string | null
  field: 1 | 2 | 4
  envelope: string
}

export interface ClientNameWorkerOps {
  /** One name for each row, in the same order; null for a row that does not open. */
  openClientNames(masterKey: Uint8Array, rows: SealedClientName[]): Promise<(string | null)[]>
}

export function clientNameWorkerOps(ensureWasm: () => Promise<typeof WasmTypes>): ClientNameWorkerOps {
  return {
    async openClientNames(masterKey, rows) {
      const wasm = await ensureWasm()
      const key = new wasm.ClientMetaKey(masterKey)
      try {
        const opened = key.openMany(rows) as { ok: boolean; value?: string }[]
        return rows.map((_, i) => (opened[i]?.ok ? opened[i].value : null) ?? null)
      } finally {
        key.free()
      }
    },
  }
}
