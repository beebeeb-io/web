// The RAW-preview extraction worker: started when first needed, a call always ends, a stopped worker is replaced.
import type { RawPreviewWorker, RawWorkerResult } from '../workers/raw-preview.worker'
import { workerCalls } from './worker-calls'

const call = workerCalls<RawPreviewWorker>(
  () => new Worker(new URL('../workers/raw-preview.worker.ts', import.meta.url), { type: 'module' }),
)

export async function extractRawPreview(blob: Blob): Promise<RawWorkerResult> {
  return call((api) => api.extractRawPreview(blob))
}
