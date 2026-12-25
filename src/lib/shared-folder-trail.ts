// The path from a shared folder to a subfolder of it that was opened by a link or a pin.
import { getFile, type DriveFile } from './api'

/** A folder tree is never this deep; a longer chain is a loop or a bad answer. */
const MAX_DEPTH = 64

/** The folders between `rootId` and `folderId`, `folderId` included, the outermost first. */
export async function sharedFolderTrail(args: {
  rootId: string
  folderId: string
  nameOf: (folder: DriveFile) => Promise<string>
}): Promise<{ id: string; name: string }[]> {
  const trail: { id: string; name: string }[] = []
  let cursor: string | null = args.folderId
  while (cursor && cursor !== args.rootId) {
    if (trail.length === MAX_DEPTH) throw new Error('folder chain too deep')
    const row: DriveFile = await getFile(cursor)
    trail.unshift({ id: cursor, name: await args.nameOf(row).catch(() => 'Folder') })
    cursor = row.parent_id ?? null
  }
  return trail
}
