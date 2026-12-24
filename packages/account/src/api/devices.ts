// The calls of the devices page. Every call goes through `account.json`; the types of answers stand beside them.
// `GET /api/v1/account/devices` gives the sessions (one row per verified hardware id, else per session); `GET /api/v1/devices`
// gives the installs, of which the ones whose session ended by itself still need one sign-out each.
import { ApiError } from '@beebeeb/shared'
import type { AccountClient } from '../types'
import { listSessions } from './account'

/** One row of `GET /api/v1/account/devices`: a device as the sessions see it. */
export interface AccountDevice {
  id: string
  name: string | null
  kind: string | null
  country_code: string | null
  last_active_at: string | null
  products: string[]
  is_current: boolean
  sessions_count: number
}

/** One row of `GET /api/v1/devices`: an installed app on a device. */
export interface DeviceInstall {
  device_id: string
  product: string
  platform: string | null
  name: string | null
  app_version: string | null
  added_at: string | null
  last_seen_on: string | null
  push: boolean
  this_device: boolean
  signed_in: boolean
}

/** `DELETE /api/v1/account/devices/{id}`: how many sessions ended, and whether the caller was among them. */
export interface RevokeAnswer {
  revoked: number
  signed_out_current: boolean
}

export type DeviceAccessKind = 'device' | 'ended-app'

/** One way to sign a device out: ending its sessions, or ending an install whose session ended by itself. */
export interface DeviceAccess {
  readonly kind: DeviceAccessKind
  readonly id: string
  readonly product: string | null
}

/** A row of the screen: all rows that carry one device name are shown together. */
export interface DeviceRow {
  readonly key: string
  readonly name: string
  readonly kind: string | null
  readonly countryCode: string | null
  readonly lastActiveAt: string | null
  readonly products: readonly string[]
  readonly isThisDevice: boolean
  readonly sessions: number
  readonly access: readonly DeviceAccess[]
}

export async function listAccountDevices(account: AccountClient): Promise<AccountDevice[]> {
  const data = await account.json<{ devices?: AccountDevice[] }>('/api/v1/account/devices')
  return data.devices ?? []
}

/** Installs from `/api/v1/devices`. A server before that route (404) leaves nothing to end here; any other failure stands. */
export async function listInstalls(account: AccountClient): Promise<DeviceInstall[]> {
  try {
    const data = await account.json<{ devices?: DeviceInstall[] }>('/api/v1/devices')
    return data.devices ?? []
  } catch (e) {
    if (e instanceof ApiError && (e.status === 404 || e.status === 405)) return []
    throw e
  }
}

/** Sessions, with the old sessions list as fallback for a server before `/account/devices`. */
async function accountDevicesOrSessions(account: AccountClient): Promise<AccountDevice[]> {
  try {
    return await listAccountDevices(account)
  } catch (e) {
    if (e instanceof ApiError && (e.status === 404 || e.status === 405)) {
      const sessions = await listSessions(account)
      return sessions.map((s) => ({
        id: `s-${s.id}`,
        name: s.device_name,
        kind: s.device_kind,
        country_code: s.country_code,
        last_active_at: s.last_active_at,
        products: [],
        is_current: s.is_current,
        sessions_count: 1,
      }))
    }
    throw e
  }
}

export async function listDeviceRows(account: AccountClient): Promise<DeviceRow[]> {
  const [devices, installs] = await Promise.all([accountDevicesOrSessions(account), listInstalls(account)])
  return mergeDevices(devices, installs)
}

/** Names in the words of the person: no control or format characters, 60 letters at most. */
export function cleanDeviceName(raw: string | null | undefined): string {
  return (raw ?? '').replace(/\p{C}/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 60)
}

interface Group {
  key: string
  name: string
  kind: string | null
  countryCode: string | null
  lastActiveAt: string | null
  lastSeenMs: number
  products: Set<string>
  isThisDevice: boolean
  sessions: number
  access: DeviceAccess[]
}

function timeOf(iso: string | null): number {
  if (!iso) return 0
  const t = new Date(iso).getTime()
  return Number.isFinite(t) ? t : 0
}

/** Rows of one device together: a live device takes its ended installs with it; the browser that asks stands alone, and is first. */
export function mergeDevices(devices: readonly AccountDevice[], installs: readonly DeviceInstall[]): DeviceRow[] {
  const groups = new Map<string, Group>()
  const add = (name: string, id: string): Group => {
    const key = name ? `name:${name.toLowerCase()}` : `id:${id}`
    let group = groups.get(key)
    if (!group) {
      group = {
        key,
        name: name || 'Unnamed device',
        kind: null,
        countryCode: null,
        lastActiveAt: null,
        lastSeenMs: 0,
        products: new Set(),
        isThisDevice: false,
        sessions: 0,
        access: [],
      }
      groups.set(key, group)
    }
    return group
  }
  const touch = (group: Group, iso: string | null) => {
    const t = timeOf(iso)
    if (t > group.lastSeenMs) {
      group.lastSeenMs = t
      group.lastActiveAt = iso
    }
  }

  for (const d of devices) {
    const name = cleanDeviceName(d.name)
    const group = d.is_current ? add('', d.id) : add(name, d.id)
    if (d.is_current) group.name = name || 'Unnamed device'
    group.access.push({ kind: 'device', id: d.id, product: null })
    if (!group.kind && d.kind) group.kind = d.kind
    if (!group.countryCode && d.country_code) group.countryCode = d.country_code
    touch(group, d.last_active_at)
    for (const product of d.products ?? []) group.products.add(product)
    if (d.is_current) group.isThisDevice = true
    group.sessions += d.sessions_count > 0 ? d.sessions_count : 1
  }

  for (const i of installs) {
    if (i.signed_in || i.this_device) continue
    const name = cleanDeviceName(i.name)
    const group = add(name, i.device_id)
    group.access.push({ kind: 'ended-app', id: i.device_id, product: i.product })
    if (!group.kind && i.platform) group.kind = i.platform
    touch(group, i.last_seen_on)
    if (i.product) group.products.add(i.product)
  }

  return Array.from(groups.values())
    .map((g) => ({
      key: g.key,
      name: g.name,
      kind: g.kind,
      countryCode: g.countryCode,
      lastActiveAt: g.lastActiveAt,
      products: Array.from(g.products),
      isThisDevice: g.isThisDevice,
      sessions: g.sessions,
      access: g.access,
    }))
    .sort((a, b) => Number(b.isThisDevice) - Number(a.isThisDevice) || timeOf(b.lastActiveAt) - timeOf(a.lastActiveAt) || a.name.localeCompare(b.name))
}

/** `DELETE /api/v1/account/devices/{id}`: ends every session of the row; `includeCurrent` also ends this browser's own. */
export async function revokeDevice(account: AccountClient, id: string, includeCurrent = false): Promise<RevokeAnswer> {
  const path = `/api/v1/account/devices/${encodeURIComponent(id)}${includeCurrent ? '?include_current=true' : ''}`
  const answer = await account.json<{ revoked?: number; signed_out_current?: boolean }>(path, { method: 'DELETE' })
  return { revoked: answer?.revoked ?? 1, signed_out_current: answer?.signed_out_current === true }
}

/** `DELETE /api/v1/devices/{deviceId}`: ends an install whose session ended by itself. Needs the password step-up token. */
export async function signOutInstall(account: AccountClient, deviceId: string, confirmToken: string): Promise<void> {
  await account.json<void>(`/api/v1/devices/${encodeURIComponent(deviceId)}`, {
    method: 'DELETE',
    headers: { 'X-Confirm-Token': confirmToken },
  })
}

/** Already gone is as good as signed out. */
export function isAlreadyGone(e: unknown): boolean {
  return e instanceof ApiError && e.status === 404
}
