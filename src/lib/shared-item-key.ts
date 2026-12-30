// The key of one item in a folder that somebody else shared.
import { openFolderChild } from './folder-share-crypto'
import type { OpenSharedFolder } from './shared-folder-name'

/** Said when the owner's app has not sent the key of this item yet. */
export class SharedItemNotReadyError extends Error {
  constructor() {
    super("This file can't be opened yet. It opens once its owner has been online.")
    this.name = 'SharedItemNotReadyError'
  }
}

/** The caller zeroizes what it gets. */
export async function sharedItemKey(folder: OpenSharedFolder, item: { id: string; is_folder: boolean }): Promise<Uint8Array> {
  const wrap = folder.wraps[item.id]
  if (!wrap) throw new SharedItemNotReadyError()
  return openFolderChild(folder.format, folder.folderKey, { rootId: folder.rootId, itemId: item.id, isFolder: item.is_folder }, wrap)
}
