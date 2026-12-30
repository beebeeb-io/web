// The HEIC decoder in a background worker: started when first needed, replaced after it stops.
import type { HeicDecodeWorker } from '../workers/heic-decode.worker'
import { workerCalls } from './worker-calls'

const call = workerCalls<HeicDecodeWorker>(
  () => new Worker(new URL('../workers/heic-decode.worker.ts', import.meta.url), { type: 'module' }),
)

function pixelsToJpeg(imageData: ImageData): Promise<Blob | null> {
  const canvas = document.createElement('canvas')
  canvas.width = imageData.width
  canvas.height = imageData.height
  const ctx = canvas.getContext('2d')
  if (!ctx) return Promise.resolve(null)
  ctx.putImageData(imageData, 0, 0)
  return new Promise<Blob | null>((resolve) => {
    canvas.toBlob(resolve, 'image/jpeg', 0.92)
  })
}

/** The photo as a JPEG, or null when the page could not make a picture. */
export async function heicToJpeg(blob: Blob): Promise<Blob | null> {
  type HeicResult = { jpeg: Blob } | { pixels: ImageData }
  const result = await call(async (api): Promise<HeicResult> => (await api.decodeHeic(blob)) as HeicResult)
  if ('jpeg' in result) return result.jpeg
  return pixelsToJpeg(result.pixels)
}
