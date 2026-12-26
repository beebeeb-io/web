/**
 * The names of the devices and sessions the server lists, and the folders they sync. It sends them sealed; they are opened in
 * the crypto worker, and only while Drive is open. What was opened stays in memory with the other
 * answers of this sign-in (`account-known`): a lock and a sign-out empty it.
 */
import { useEffect, useMemo, useState } from 'react'
import type { SealedClientName } from '../workers/crypto-client-names'
import { known, knownEpoch, remember } from './account-known'
import type { ClientDevice, ClientSession } from './api'
import { withProxy } from './crypto/service'
import { useKeys } from './key-context'

const OPENED_KEY = 'client-names'

type DeviceName = Pick<ClientDevice, 'hostname' | 'client_key' | 'hostname_encrypted'>
type SessionName = Pick<ClientSession, 'name' | 'client_key' | 'name_encrypted' | 'device_client_key'>
type SessionFolder = Pick<ClientSession, 'remote_path' | 'client_key' | 'remote_path_encrypted' | 'device_client_key'>

function sealedDevice(d: DeviceName): SealedClientName | null {
  if (!d.client_key || !d.hostname_encrypted) return null
  return { recordKey: d.client_key, deviceKey: null, field: 1, envelope: d.hostname_encrypted }
}

function sealedSession(s: SessionName): SealedClientName | null {
  if (!s.client_key || !s.name_encrypted || !s.device_client_key) return null
  return { recordKey: s.client_key, deviceKey: s.device_client_key, field: 2, envelope: s.name_encrypted }
}

function sealedFolder(s: SessionFolder): SealedClientName | null {
  if (!s.client_key || !s.remote_path_encrypted || !s.device_client_key) return null
  return { recordKey: s.client_key, deviceKey: s.device_client_key, field: 4, envelope: s.remote_path_encrypted }
}

/** Another sealed text, or the same one on another record, is another name. */
const idOf = (row: SealedClientName) => JSON.stringify([row.field, row.deviceKey, row.recordKey, row.envelope])

type Opened = ReadonlyMap<string, string>

async function openNames(rows: SealedClientName[], getMasterKey: () => Uint8Array): Promise<void> {
  const epoch = knownEpoch()
  const masterKey = getMasterKey()
  try {
    const names = await withProxy((p) => p.openClientNames(masterKey, rows))
    const opened = new Map(known<Opened>(OPENED_KEY))
    names.forEach((name, i) => {
      if (name) opened.set(idOf(rows[i]), name)
    })
    // Does nothing when Drive was locked or signed out in the meantime.
    remember<Opened>(epoch, OPENED_KEY, opened)
  } finally {
    masterKey.fill(0)
  }
}

export interface ClientNames {
  /** The device's name; what the server sent in the open (nothing, as a rule) until it is opened or when it does not open. */
  device: (device: DeviceName) => string
  session: (session: SessionName) => string
  /** The folder in Drive the session syncs with. */
  folder: (session: SessionFolder) => string
}

/** The names of these rows. A row whose sealed name did not change is opened once. */
export function useClientNames(devices: readonly DeviceName[], sessions: readonly (SessionName & SessionFolder)[]): ClientNames {
  const { isUnlocked, getMasterKey } = useKeys()
  // The live updates of a session come every few seconds with the same sealed names in them.
  const sealed = JSON.stringify([...devices.map(sealedDevice), ...sessions.map(sealedSession), ...sessions.map(sealedFolder)].filter((r) => r !== null))
  const [round, setRound] = useState(0)
  // Emptied while the rows stay (another tab signed in): the names are opened again.
  const emptied = known<Opened>(OPENED_KEY) === undefined

  useEffect(() => {
    if (!isUnlocked) return
    const opened = known<Opened>(OPENED_KEY)
    const rows = (JSON.parse(sealed) as SealedClientName[]).filter((row) => !opened?.has(idOf(row)))
    if (rows.length === 0) return
    let shown = true
    openNames(rows, getMasterKey)
      .then(() => { if (shown) setRound((n) => n + 1) })
      .catch(() => { /* the rows stay as they are without a name */ })
    return () => { shown = false }
  }, [sealed, isUnlocked, getMasterKey, emptied])

  return useMemo(() => {
    const nameOf = (row: SealedClientName | null) =>
      (isUnlocked && row && known<Opened>(OPENED_KEY)?.get(idOf(row))) || ''
    return {
      device: (d) => nameOf(sealedDevice(d)) || d.hostname,
      session: (s) => nameOf(sealedSession(s)) || s.name,
      folder: (s) => nameOf(sealedFolder(s)) || s.remote_path,
    }
    // `round`: more names were opened.
  }, [isUnlocked, round])
}
