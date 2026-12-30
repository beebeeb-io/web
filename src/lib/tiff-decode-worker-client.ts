// The TIFF-decode worker: started when first needed, a call always ends, a stopped worker is replaced.
import type { TiffDecodeWorker } from '../workers/tiff-decode.worker'
import { workerCalls } from './worker-calls'

const call = workerCalls<TiffDecodeWorker>(
  () => new Worker(new URL('../workers/tiff-decode.worker.ts', import.meta.url), { type: 'module' }),
)

/**
 * Returns the decoded PNG blob, or `null` on failure — logging the worker's
 * own diagnostic reason to the console first (dedicated-worker
 * `console.error` calls are not visible outside the worker itself, so this
 * is the one place that failure reason becomes observable at all).
 */
export async function decodeTiffToPng(blob: Blob): Promise<Blob | null> {
  const result = await call((api) => api.decodeTiffToPng(blob))
  if (!result.blob) {
    console.error('[tiff-decode] failed:', result.error ?? '(no reason given)')
    return null
  }
  return result.blob
}
