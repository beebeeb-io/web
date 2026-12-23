/**
 * Which uploads are running, in this tab or in another one. Each upload holds a
 * Web Lock under its file id. The browser frees it when the tab closes or
 * crashes, so an upload the resume store still has and nobody holds is paused.
 * Without Web Locks only the uploads of this tab are known.
 */
const PREFIX = 'beebeeb-upload:'

/** File id -> how many times it is held in this tab. */
const here = new Map<string, number>()

const locks = (): LockManager | undefined => (typeof navigator === 'undefined' ? undefined : navigator.locks)

/** Marks the upload of `fileId` as running until the returned function is called. */
export function holdUpload(fileId: string): () => void {
  here.set(fileId, (here.get(fileId) ?? 0) + 1)
  let free!: () => void
  const settled = new Promise<void>((resolve) => { free = resolve })
  // Shared: two uploads of one file are for the server to refuse, not to queue here.
  locks()?.request(PREFIX + fileId, { mode: 'shared' }, () => settled).catch(() => {})
  let held = true
  return () => {
    if (!held) return
    held = false
    const left = here.get(fileId)! - 1
    if (left > 0) here.set(fileId, left)
    else here.delete(fileId)
    free()
  }
}

/** The file ids of every upload that is running now. */
export async function runningUploads(): Promise<Set<string>> {
  const ids = new Set(here.keys())
  const held = await locks()?.query().then((state) => state.held, () => undefined)
  for (const { name } of held ?? []) {
    if (name?.startsWith(PREFIX)) ids.add(name.slice(PREFIX.length))
  }
  return ids
}
