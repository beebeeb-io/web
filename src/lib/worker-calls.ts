// A background worker that starts when it is first needed. Its calls always end, also when it does not load or stops.
import * as Comlink from 'comlink'

export function workerCalls<T>(start: () => Worker) {
  let running: { api: Comlink.Remote<T>; broken: Promise<never> } | null = null
  return async function call<R>(use: (api: Comlink.Remote<T>) => Promise<R>): Promise<R> {
    if (!running) {
      const worker = start()
      const broken = new Promise<never>((_, reject) => {
        const stop = () => {
          running = null
          worker.terminate()
          reject(new Error('The background worker stopped.'))
        }
        worker.addEventListener('error', stop, { once: true })
        worker.addEventListener('messageerror', stop, { once: true })
      })
      broken.catch(() => {})
      running = { api: Comlink.wrap<T>(worker), broken }
    }
    const current = running
    return Promise.race([use(current.api), current.broken])
  }
}
