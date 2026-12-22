# beebeeb-wasm exports — core @ 27a2e4c

Built from core `ake/integ` at 27a2e4c (`wasm-pack build beebeeb-wasm --target web`, wasm-pack 0.14.0), replacing the
vendored build of core @ dd8798e.

- `beebeeb_wasm_bg.wasm` sha256: `8a3e4881512344fc654db15949330824a79df66980bef98247f0cf485701f1dc`
- files: `beebeeb_wasm.js`, `beebeeb_wasm.d.ts`, `beebeeb_wasm_bg.wasm`, `beebeeb_wasm_bg.wasm.d.ts` (package.json kept).
- vectors: `test/vectors/core-vectors.v18.json` (core's test-vectors/vectors.json, unchanged at 27a2e4c).

## Export diff vs the previous vendored build (dd8798e)

Names in `beebeeb_wasm.d.ts`: 216 before, 221 now.

- Changed signatures of existing exports: none. Removed: none.
- Added (5): KeyEntryFlow, catalogRequest, defaultCatalog, offersMerge, parseCatalog; and the method `WasmSignupCeremony.keyEntryDraft`.
