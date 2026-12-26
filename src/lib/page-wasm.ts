// Starts core's module on the page, once, as soon as something that needs it is imported.
//
// wasm-bindgen's `init()` looks for a running instance only before it starts to fetch: two calls at the same moment
// each fetch, compile and start the module. So every caller on the page waits for the one start here.
import init from 'beebeeb-wasm'

let started: Promise<void> | null = null
let ready = false

/** Resolves once core can be called. Rejects when it can't be loaded; the next call then tries again. */
export function startPageWasm(): Promise<void> {
  started ??= init().then(
    () => {
      ready = true
    },
    (error: unknown) => {
      started = null
      throw error
    },
  )
  return started
}

export function isPageWasmReady(): boolean {
  return ready
}

void startPageWasm().catch(() => {
  /* whoever needs it asks again */
})
