/**
 * Brings a shared folder to the `l7` format before the owner's app publishes a
 * key in it. A folder that has its custody record is ready. One that was shared
 * before those records existed is converted here (folder-custody-upgrade.ts):
 * the same folder key, proven by core, with every row sealed again, so everyone
 * who has access keeps it and nobody gets access.
 *
 * It only ever converts. It never makes a folder key: a folder that nobody
 * shared stays as it is.
 */
import { getAuthStamp } from '@beebeeb/shared'
import { addFolderKeys, getFolderKeys, getSentInvites } from './api'
import { deriveFileKey, zeroize } from './crypto'
import { FolderKeysUnavailableError, markCustodySeen } from './custody-memory'
import { createCustodyUpgrade } from './folder-custody-upgrade'
import {
  activeFolderInvites,
  custodyFolderKey,
  folderKeyId,
  sealChildKey,
  wireWrapFormat,
  type FolderWrapFormat,
} from './folder-share-crypto'
import { FolderUpgradeRefusedError } from './folder-upgrade'
import { folderWrapFormat, forgetSharedFolderCustody } from './owner-adoption'
import { sharedFoldersEnabled } from './use-feature-flag'

/**
 * - `l7`: keys can be published in the folder.
 * - `cannot_convert`: the folder keeps its older format; nothing was changed.
 */
export type SharedFolderReady = 'l7' | 'cannot_convert'

/** Folders whose conversion was refused, per account, for this page load: asking again gives the same answer. */
const refused = new Set<string>()

/** The conversions that run now, per account and folder. */
const running = new Map<string, Promise<SharedFolderReady>>()

/**
 * Makes the shared folder `rootId` ready for keys of what is added in
 * `fromFolderId` (the root itself, or a folder under it). For the owner only.
 * Two callers at once share one conversion. Throws on any failure that is not a
 * refusal (no connection, 5xx, a folder whose keys are unavailable), so the
 * caller can try again later.
 */
export async function makeSharedFolderReady(
  rootId: string,
  fromFolderId: string,
  masterKey: Uint8Array,
): Promise<SharedFolderReady> {
  if ((await formatNow(rootId, fromFolderId)) === 'l7') return 'l7'
  const place = `${getAuthStamp().userId ?? ''}/${rootId}`
  if (refused.has(place)) return 'cannot_convert'
  const current = running.get(place)
  if (current) return current
  const conversion = convert(rootId, place, masterKey).finally(() => running.delete(place))
  running.set(place, conversion)
  return conversion
}

/**
 * The folder's format. Another tab, or a conversion that just ended here, can
 * have made the record after this tab last asked: the kept answer is then
 * dropped and the server asked once more. Never `legacy_invite` for a folder
 * this device has seen with a record.
 */
async function formatNow(rootId: string, fromFolderId: string): Promise<FolderWrapFormat> {
  try {
    return await folderWrapFormat(rootId, fromFolderId)
  } catch (error) {
    if (!(error instanceof FolderKeysUnavailableError)) throw error
    forgetSharedFolderCustody(rootId)
    return folderWrapFormat(rootId, fromFolderId)
  }
}

async function convert(rootId: string, place: string, masterKey: Uint8Array): Promise<SharedFolderReady> {
  try {
    zeroize(await createCustodyUpgrade()(rootId, masterKey))
  } catch (error) {
    if (error instanceof FolderUpgradeRefusedError) {
      refused.add(place)
      return 'cannot_convert'
    }
    // Another tab converted it between the check and this conversion: ready too.
    if (!(error instanceof FolderKeysUnavailableError)) throw error
    if ((await formatNow(rootId, rootId)) !== 'l7') throw error
  }
  forgetSharedFolderCustody(rootId)
  markCustodySeen(rootId)
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('beebeeb:shared-folders-ready'))
  return 'l7'
}

/** The root name row an invite made before the folder became `l7` did not carry. */
async function sendRootNameRow(
  inviteId: string,
  folderId: string,
  masterKey: Uint8Array,
): Promise<void> {
  const keys = await getFolderKeys(inviteId)
  if (keys.some((key) => key.file_id === folderId)) return
  const custody = await custodyFolderKey(masterKey, folderId)
  if (!custody) return
  const { folderKey } = custody
  const rootNameKey = await deriveFileKey(masterKey, folderId)
  try {
    const row = {
      file_id: folderId,
      encrypted_file_key: await sealChildKey(
        folderKey,
        { rootId: folderId, itemId: folderId, isFolder: true },
        rootNameKey,
      ),
    }
    await addFolderKeys(inviteId, [row], await folderKeyId(folderKey), wireWrapFormat('l7'))
  } finally {
    zeroize(rootNameKey)
    zeroize(folderKey)
  }
}

/** Invite ids whose folder name was already sent from this browser, per account. */
function sentNameInvites(userId: string): string[] {
  if (typeof localStorage === 'undefined') return []
  try {
    const raw = localStorage.getItem(`bb_folder_names_sent_${userId}`)
    const parsed: unknown = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : []
  } catch {
    return []
  }
}

function markNameInviteSent(userId: string, inviteId: string, sent: string[]): void {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(`bb_folder_names_sent_${userId}`, JSON.stringify([...sent, inviteId]))
  } catch {
    // Storage can be full or off; the next run simply tries again.
  }
}

/** The last account for which every folder it shared gave an answer in this tab. */
let allReadyFor: string | null = null

/** The run over all shared folders that is busy now, and whose it is. */
let sentRun: { userId: string | null; result: Promise<number> } | null = null

/**
 * Makes every folder this account shared by invitation ready, one after
 * another, once per account per tab. A folder that fails is skipped and the
 * whole run is done again the next time the vault opens; one in the trash, or
 * whose keys are not available here, counts as answered. It stops when
 * `masterKey` throws (the vault is locked) or another account signed in.
 * Resolves to how many folders got their custody record in this run; throws
 * when the list of invites can't be read.
 */
export function makeSentFoldersReady(masterKey: () => Uint8Array): Promise<number> {
  const { userId } = getAuthStamp()
  if (sentRun && sentRun.userId === userId) return sentRun.result
  const run = {
    userId,
    result: readySentFolders(userId, masterKey).finally(() => {
      if (sentRun === run) sentRun = null
    }),
  }
  sentRun = run
  return run.result
}

async function readySentFolders(userId: string | null, masterKey: () => Uint8Array): Promise<number> {
  if (userId !== null && allReadyFor === userId) return 0
  if (!(await sharedFoldersEnabled())) return 0
  const invites = await getSentInvites()
  const folderIds = [...new Set(invites.map((invite) => invite.file_id))]
    .filter((id) => activeFolderInvites(invites, id).length > 0)

  let converted = 0
  let failed = false
  for (const id of folderIds) {
    if (getAuthStamp().userId !== userId) return converted
    let key: Uint8Array
    try {
      key = masterKey()
    } catch {
      return converted // Locked: the next unlock runs it again.
    }
    try {
      const before = await formatNow(id, id)
      const now = await makeSharedFolderReady(id, id, key)
      if (before !== 'l7' && now === 'l7') converted += 1
      if (now === 'l7' && userId !== null) {
        // An invite made before the folder was `l7` has no row for its name:
        // give each such invite one, so the member sees the folder's name.
        const sent = sentNameInvites(userId)
        for (const invite of activeFolderInvites(invites, id)) {
          if (sent.includes(invite.id)) continue
          try {
            await sendRootNameRow(invite.id, id, key)
            sent.push(invite.id)
            markNameInviteSent(userId, invite.id, sent.slice(0, -1))
          } catch (error) {
            const status = (error as { status?: unknown } | null | undefined)?.status
            console.warn('[shared-folder-ready] a shared folder was not made ready', { status })
          }
        }
      }
    } catch (error) {
      const status = (error as { status?: unknown } | null | undefined)?.status
      // In the trash, or its keys are not available on this device: asking again on every page gives the same answer.
      if (status !== 404 && !(error instanceof FolderKeysUnavailableError)) {
        failed = true
        console.warn('[shared-folder-ready] a shared folder was not made ready', { status })
      }
    } finally {
      zeroize(key)
    }
  }
  if (!failed && getAuthStamp().userId === userId) allReadyFor = userId
  return converted
}

/** Test hook: forget for which account the run is done. */
export function resetSentFoldersReadyForTests(): void {
  allReadyFor = null
  sentRun = null
}
