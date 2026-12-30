/**
 * makeSharedFolderReady: an older shared folder is converted once before the
 * owner's app publishes a key in it. A refusal is remembered for the page load,
 * any other error is not. makeSentFoldersReady: the same for every folder the
 * account shared, once per account.
 *
 * Every test has its own folder id: refusals live as long as the module.
 */
import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { getAuthStamp, setAuthIdentity } from '@beebeeb/shared'
import { FolderKeysUnavailableError } from '../src/lib/custody-memory'
import { FolderUpgradeRefusedError } from '../src/lib/folder-upgrade'
import { preserveGlobals, setGlobal } from './helpers/scoped-global'
import { mockModuleScoped } from './helpers/scoped-module-mock'

// Other files of the same run leave a window without events behind.
preserveGlobals('window', 'localStorage')

const MASTER = new Uint8Array(32).fill(7)
const folder = (n: number) => `99999999-9999-4999-8999-${String(n).padStart(12, '0')}`

let format: 'l7' | 'legacy_invite' = 'legacy_invite'
/** This tab still holds the answer from before another tab converted the folder. */
let outdated = false
let conversions: string[] = []
let forgotten: string[] = []
let runConversion: () => Promise<Uint8Array>
let enabled = true
let invites: { file_id: string; is_folder_share: boolean; status: string; created_at: string }[] = []
let listed = 0
/** Keys already stored per invite id, as `getFolderKeys` returns them. */
let storedKeys: Record<string, { file_id: string; encrypted_file_key: string }[]> = {}
let addedKeys: { inviteId: string; keys: { file_id: string; encrypted_file_key: string }[]; keyId: string; format?: string }[] = []
let rootNameRows: string[] = []
/** The browser storage the sent-name list lives in. */
const store = new Map<string, string>()

const invite = (file_id: string, status = 'approved', is_folder_share = true) => ({
  file_id, status, is_folder_share, created_at: '2026-12-01T00:00:00Z',
})

await mockModuleScoped('../src/lib/api', import.meta.dir, {
  getSentInvites: async () => {
    listed += 1
    return invites
  },
  getFolderKeys: async (inviteId: string) => storedKeys[inviteId] ?? [],
  addFolderKeys: async (
    inviteId: string,
    keys: { file_id: string; encrypted_file_key: string }[],
    keyId: string,
    format?: string,
  ) => {
    addedKeys.push({ inviteId, keys, keyId, format })
  },
})
await mockModuleScoped('../src/lib/folder-share-crypto', import.meta.dir, {
  activeFolderInvites: (list: typeof invites, id: string) =>
    list.filter((i) => i.is_folder_share && i.file_id === id && ['invited', 'claimed', 'approved'].includes(i.status)),
  custodyFolderKey: async () => ({ folderKey: new Uint8Array(32).fill(0x11), encryptedOwnerFolderKeyB64: 'owner' }),
  folderKeyId: async () => 'folder-key-id',
  sealChildKey: async (_folderKey: Uint8Array, child: { itemId: string; isFolder: boolean }) => {
    if (child.itemId && child.isFolder) rootNameRows.push(child.itemId)
    return 'sealed-root-name'
  },
  wireWrapFormat: () => 'l7',
})
await mockModuleScoped('../src/lib/crypto', import.meta.dir, {
  deriveFileKey: async () => new Uint8Array(32).fill(0x22),
})
await mockModuleScoped('../src/lib/use-feature-flag', import.meta.dir, {
  sharedFoldersEnabled: async () => enabled,
})

await mockModuleScoped('../src/lib/owner-adoption', import.meta.dir, {
  folderWrapFormat: async () => {
    if (outdated && format === 'l7') throw new FolderKeysUnavailableError()
    return format
  },
  forgetSharedFolderCustody: (id: string) => {
    forgotten.push(id)
    outdated = false
  },
})
await mockModuleScoped('../src/lib/folder-custody-upgrade', import.meta.dir, {
  createCustodyUpgrade: () => (id: string) => {
    conversions.push(id)
    return runConversion()
  },
})

const { makeSentFoldersReady, makeSharedFolderReady, resetSentFoldersReadyForTests } = await import('../src/lib/shared-folder-ready')
const { hasSeenCustody, resetCustodyMemoryForTests } = await import('../src/lib/custody-memory')

beforeEach(() => {
  setGlobal('window', undefined)
  storedKeys = {}
  addedKeys = []
  rootNameRows = []
  store.clear()
  setGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value) },
    removeItem: (key: string) => { store.delete(key) },
  })
  resetCustodyMemoryForTests()
  format = 'legacy_invite'
  outdated = false
  conversions = []
  forgotten = []
  runConversion = async () => new Uint8Array(32).fill(0x5a)
  enabled = true
  invites = []
  listed = 0
  resetSentFoldersReadyForTests()
  setAuthIdentity('user-a')
})

const identityBefore = getAuthStamp().userId
afterAll(() => setAuthIdentity(identityBefore))

describe('makeSharedFolderReady', () => {
  test('a folder that has its custody record is ready: nothing is converted', async () => {
    format = 'l7'
    expect(await makeSharedFolderReady(folder(1), folder(1), MASTER)).toBe('l7')
    expect(conversions).toEqual([])
  })

  test('an older folder is converted, its key wiped, and the new record remembered', async () => {
    const key = new Uint8Array(32).fill(0x5a)
    runConversion = async () => key
    expect(await makeSharedFolderReady(folder(2), folder(20), MASTER)).toBe('l7')
    expect(conversions).toEqual([folder(2)])
    expect(forgotten).toEqual([folder(2)])
    expect(hasSeenCustody(folder(2))).toBe(true)
    expect(Array.from(key)).toEqual(new Array(32).fill(0))
  })

  test('two calls at once give one conversion', async () => {
    let finish: (key: Uint8Array) => void = () => {}
    const started = new Promise<void>((resolve) => {
      runConversion = () => {
        resolve()
        return new Promise<Uint8Array>((done) => { finish = done })
      }
    })
    const first = makeSharedFolderReady(folder(3), folder(3), MASTER)
    const second = makeSharedFolderReady(folder(3), folder(30), MASTER)
    await started
    await Promise.resolve()
    finish(new Uint8Array(32).fill(0x5a))
    expect(await Promise.all([first, second])).toEqual(['l7', 'l7'])
    expect(conversions).toEqual([folder(3)])
  })

  test('a refusal is asked once', async () => {
    runConversion = async () => {
      throw new FolderUpgradeRefusedError('key_unverified', 'refused')
    }
    expect(await makeSharedFolderReady(folder(4), folder(4), MASTER)).toBe('cannot_convert')
    expect(await makeSharedFolderReady(folder(4), folder(4), MASTER)).toBe('cannot_convert')
    expect(conversions).toEqual([folder(4)])
    expect(forgotten).toEqual([])
    expect(hasSeenCustody(folder(4))).toBe(false)
  })

  test('any other error is thrown on and not remembered: the next call converts', async () => {
    runConversion = async () => {
      throw new TypeError('Failed to fetch')
    }
    await expect(makeSharedFolderReady(folder(5), folder(5), MASTER)).rejects.toThrow('Failed to fetch')
    expect(hasSeenCustody(folder(5))).toBe(false)
    runConversion = async () => new Uint8Array(32).fill(0x5a)
    expect(await makeSharedFolderReady(folder(5), folder(5), MASTER)).toBe('l7')
    expect(conversions).toEqual([folder(5), folder(5)])
  })

  test('a folder another tab converted is asked again and is ready', async () => {
    format = 'l7'
    outdated = true
    expect(await makeSharedFolderReady(folder(6), folder(6), MASTER)).toBe('l7')
    expect(conversions).toEqual([])
    expect(forgotten).toEqual([folder(6)])
  })

  test('a folder another tab converts during the check is ready too', async () => {
    runConversion = async () => {
      format = 'l7'
      outdated = true
      throw new FolderKeysUnavailableError()
    }
    expect(await makeSharedFolderReady(folder(7), folder(7), MASTER)).toBe('l7')
    expect(conversions).toEqual([folder(7)])
  })

  test('keys that are unavailable without a record stay an error', async () => {
    runConversion = async () => {
      throw new FolderKeysUnavailableError()
    }
    await expect(makeSharedFolderReady(folder(8), folder(8), MASTER)).rejects.toThrow('unavailable')
    expect(hasSeenCustody(folder(8))).toBe(false)
  })
})

describe('makeSentFoldersReady', () => {
  const key = () => MASTER.slice()

  test('nothing is asked while shared folders are off, and it runs once they are on', async () => {
    invites = [invite(folder(100))]
    enabled = false
    expect(await makeSentFoldersReady(() => MASTER.slice())).toBe(0)
    expect(listed).toBe(0)
    enabled = true
    expect(await makeSentFoldersReady(key)).toBe(1)
  })

  test('each folder with an active invite once; denied invites and single files are left alone', async () => {
    invites = [
      invite(folder(101), 'invited'),
      invite(folder(101), 'approved'),
      invite(folder(102), 'claimed'),
      invite(folder(103), 'denied'),
      invite(folder(104), 'approved', false),
    ]
    expect(await makeSentFoldersReady(key)).toBe(2)
    expect(conversions).toEqual([folder(101), folder(102)])
  })

  test('a folder that had its record is not counted', async () => {
    format = 'l7'
    invites = [invite(folder(105))]
    expect(await makeSentFoldersReady(() => MASTER.slice())).toBe(0)
    expect(conversions).toEqual([])
  })

  test('once per account: a refusal is an answer too', async () => {
    invites = [invite(folder(106))]
    runConversion = async () => {
      throw new FolderUpgradeRefusedError('key_unverified', 'refused')
    }
    expect(await makeSentFoldersReady(() => MASTER.slice())).toBe(0)
    expect(await makeSentFoldersReady(() => MASTER.slice())).toBe(0)
    expect(listed).toBe(1)
    setAuthIdentity('user-b')
    await makeSentFoldersReady(key)
    expect(listed).toBe(2)
  })

  test('an error on one folder logs its status only, the next is tried, and the run is done again', async () => {
    invites = [invite(folder(107)), invite(folder(108))]
    runConversion = async () => {
      if (conversions.length === 1) throw Object.assign(new Error(`no ${folder(107)}`), { status: 503 })
      return new Uint8Array(32).fill(0x5a)
    }
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(await makeSentFoldersReady(key)).toBe(1)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0]?.[1]).toEqual({ status: 503 })
      expect(JSON.stringify(warn.mock.calls)).not.toContain(folder(107))
    } finally {
      warn.mockRestore()
    }
    await makeSentFoldersReady(key)
    expect(listed).toBe(2)
  })

  test('a folder that is not found counts as answered: the run is not done again', async () => {
    invites = [invite(folder(112))]
    runConversion = async () => {
      throw Object.assign(new Error('Not found.'), { status: 404 })
    }
    expect(await makeSentFoldersReady(() => MASTER.slice())).toBe(0)
    expect(await makeSentFoldersReady(() => MASTER.slice())).toBe(0)
    expect(listed).toBe(1)
  })

  test('a locked vault stops the run, and the next unlock runs it again', async () => {
    invites = [invite(folder(109)), invite(folder(110))]
    let asked = 0
    const locksAfterOne = () => {
      asked += 1
      if (asked > 1) throw new Error('Vault is locked')
      return key()
    }
    expect(await makeSentFoldersReady(locksAfterOne)).toBe(1)
    expect(conversions).toEqual([folder(109)])
    await makeSentFoldersReady(key)
    expect(conversions).toContain(folder(110))
  })

  test('a call while one runs gets the same promise', async () => {
    invites = [invite(folder(111))]
    const first = makeSentFoldersReady(key)
    expect(makeSentFoldersReady(key)).toBe(first)
    expect(await first).toBe(1)
    expect(listed).toBe(1)
  })
})


describe('the root name row of an older invite', () => {
  const inviteWithId = (n: number, id: string, status = 'approved', is_folder_share = true) => ({
    id, ...invite(folder(n), status, is_folder_share),
  })

  test('an invite without its own-folder row gets one, and not again', async () => {
    format = 'l7'
    invites = [inviteWithId(201, 'invite-a', 'approved')] as typeof invites
    expect(await makeSentFoldersReady(() => MASTER.slice())).toBe(0)
    expect(addedKeys).toHaveLength(1)
    expect(addedKeys[0].inviteId).toBe('invite-a')
    expect(addedKeys[0].keys).toEqual([{ file_id: folder(201), encrypted_file_key: 'sealed-root-name' }])
    expect(addedKeys[0].keyId).toBe('folder-key-id')
    expect(addedKeys[0].format).toBe('l7')
    expect(rootNameRows).toEqual([folder(201)])
    resetSentFoldersReadyForTests()
    expect(await makeSentFoldersReady(() => MASTER.slice())).toBe(0)
    expect(addedKeys).toHaveLength(1)
  })

  test('an invite that already has the row gets none', async () => {
    format = 'l7'
    invites = [inviteWithId(202, 'invite-b')] as typeof invites
    storedKeys['invite-b'] = [{ file_id: folder(202), encrypted_file_key: 'already-there' }]
    expect(await makeSentFoldersReady(() => MASTER.slice())).toBe(0)
    expect(addedKeys).toHaveLength(0)
    expect(rootNameRows).toEqual([])
  })
})
