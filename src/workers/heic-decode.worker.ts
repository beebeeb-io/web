// The HEIC decoder runs in a background worker, so the page stays free while a photo opens.
import * as Comlink from 'comlink'

type Decode = (typeof import('@discourse/heic/decode'))['default']
let decoder: Promise<Decode> | null = null
const loadDecoder = (): Promise<Decode> => (decoder ??= Promise.all([
  import('@discourse/heic/decode'),
  import('@discourse/heic/codec/dec/heic_dec.wasm?url'),
]).then(([module, wasm]) => {
  void module.init({ locateFile: () => wasm.default })
  return module.default
}))

/** The photo as a JPEG, or as bare pixels where a worker can't make a picture. */
async function decodeHeic(blob: Blob): Promise<{ jpeg: Blob } | { pixels: ImageData }> {
  let pixels: ImageData
  try {
    pixels = await (await loadDecoder())(await blob.arrayBuffer())
  } catch (err) {
    decoder = null // the next photo asks for the decoder again
    throw err
  }
  if (typeof OffscreenCanvas === 'undefined') return { pixels }
  const canvas = new OffscreenCanvas(pixels.width, pixels.height)
  const ctx = canvas.getContext('2d')
  if (!ctx) return { pixels }
  ctx.putImageData(pixels, 0, 0)
  return { jpeg: await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.92 }) }
}

const api = { decodeHeic }
export type HeicDecodeWorker = typeof api
Comlink.expose(api)
