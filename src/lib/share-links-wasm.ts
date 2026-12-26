// One initialisation for core's share-link grammar (`beebeeb-wasm`).
//
// The builder and the key decoder are synchronous — the share dialog renders a
// full link and the share view decodes a pasted key inside render — so the wasm
// module has to be in memory before they run. `main.tsx` awaits this once
// before the first render; importing any share-link module also kicks it off.

export { startPageWasm as ensureShareLinkWasm } from './page-wasm'
