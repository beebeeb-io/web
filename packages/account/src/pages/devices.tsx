// The devices page: every device and browser signed in to the account, from `/account/devices` and `/devices` together.
// Rows that carry the same device name stand together, and a row is signed out with one call per way it holds access.
// Everything that happens stands on the page itself.
import { useState } from 'react'
import type { ReactNode } from 'react'
import { Icon } from '@beebeeb/shared'
import type { IconName } from '@beebeeb/shared'
import type { PageProps } from './account-page'
import type { ConfirmQuestion } from '../types'
import { ANNOUNCED_APPS, appNames } from '../product'
import { Note, NotReady, PageHead, Row, WorkButton, errorText, useLoaded } from './parts'
import { isAlreadyGone, listDeviceRows, revokeDevice, signOutInstall } from '../api/devices'
import type { DeviceRow } from '../api/devices'

type Notice = { readonly kind: 'info' | 'error'; readonly text: string } | null

function kindIcon(kind: string | null): IconName {
  switch ((kind ?? '').toLowerCase()) {
    case 'cli':
      return 'file-code'
    case 'desktop':
      return 'settings'
    case 'api':
      return 'link'
    case 'ios':
    case 'android':
      return 'shield'
    case 'web':
      return 'globe'
    default:
      return 'cloud'
  }
}

/** Active time in a few words: "Active just now", "Active 12 min ago", "Active 3 h ago", or the day. */
function activeText(iso: string | null): string {
  if (!iso) return ''
  const t = new Date(iso).getTime()
  if (!Number.isFinite(t)) return ''
  const minutes = Math.floor((Date.now() - t) / 60_000)
  if (minutes < 1) return 'Active just now'
  if (minutes < 60) return `Active ${minutes} min ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `Active ${hours} h ago`
  const days = Math.floor(hours / 24)
  if (days < 7) return `Active ${days} ${days === 1 ? 'day' : 'days'} ago`
  return new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
}

/** Apps in the words of the product: only the announced apps are named here; other ids are left out. */
function appsText(products: readonly string[]): string {
  const names: string[] = []
  for (const id of products) {
    const match = ANNOUNCED_APPS.find((a) => a.toLowerCase() === id.toLowerCase())
    if (match && !names.includes(match)) names.push(match)
  }
  return names.length > 0 ? appNames(names) : ''
}

function appName(product: string | null): string {
  if (!product) return 'an app'
  return ANNOUNCED_APPS.find((a) => a.toLowerCase() === product.toLowerCase()) ?? 'this app'
}

function rowLine(row: DeviceRow): string {
  const parts = [appsText(row.products), activeText(row.lastActiveAt), row.countryCode ? row.countryCode.toUpperCase() : '']
  return parts.filter(Boolean).join(' · ')
}

export function DevicesPage({ account, onPage }: PageProps) {
  const { state, again } = useLoaded(() => listDeviceRows(account))
  const [busy, setBusy] = useState<string | null>(null)
  const [notice, setNotice] = useState<Notice>(null)

  async function signOutRow(row: DeviceRow) {
    setNotice(null)
    const installs = row.access.filter((a) => a.kind === 'ended-app')
    const sessions = row.access.filter((a) => a.kind === 'device')
    if (installs.length === 0 && (row.isThisDevice || sessions.length === 0)) return
    const question: ConfirmQuestion = {
      title: `Sign out ${row.name}?`,
      text: row.isThisDevice
        ? 'The apps that still hold access on this device will be signed out. This browser stays signed in.'
        : 'Every session of this device will end. You can sign in again on it later.',
      action: 'Sign out',
      danger: true,
    }
    setBusy(row.key)
    try {
      let token: string | null = await account.confirm(question)
      if (token === null) return
      let partial = false
      let currentEnded = false
      if (!row.isThisDevice) {
        for (const access of sessions) {
          try {
            const answer = await revokeDevice(account, access.id, false)
            if (answer.signed_out_current) currentEnded = true
          } catch (e) {
            if (!isAlreadyGone(e)) throw e
          }
        }
      }
      for (const access of installs) {
        if (!token) {
          token = await account.confirm({ title: `Sign out ${appName(access.product)} on ${row.name}?`, action: 'Sign out', danger: true })
          if (token === null) {
            partial = true
            break
          }
        }
        try {
          await signOutInstall(account, access.id, token)
          token = null
        } catch (e) {
          if (!isAlreadyGone(e)) {
            token = null
            throw e
          }
        }
      }
      if (currentEnded) await account.refresh()
      await again()
      if (partial) setNotice({ kind: 'error', text: 'Some of this device could not be signed out. Try again.' })
    } catch (e) {
      await again()
      setNotice({ kind: 'error', text: errorText(e) })
    } finally {
      setBusy(null)
    }
  }

  async function signOutEverywhere(rows: readonly DeviceRow[]) {
    setNotice(null)
    const pending = rows.filter((r) => !r.isThisDevice && r.access.length > 0)
    if (pending.length === 0) return
    setBusy('everywhere')
    try {
      let token: string | null = await account.confirm({
        title: 'Sign out everywhere?',
        text: 'Every other device and browser will be signed out. This one stays signed in.',
        action: 'Sign out everywhere',
        danger: true,
      })
      if (token === null) return
      const fresh = await listDeviceRows(account)
      const others = fresh.filter((r) => !r.isThisDevice && r.access.length > 0)
      let failed = false
      for (const row of others) {
        for (const access of row.access) {
          if (access.kind === 'device') {
            try {
              await revokeDevice(account, access.id, false)
            } catch (e) {
              if (!isAlreadyGone(e)) failed = true
            }
          }
        }
      }
      ended: for (const row of others) {
        for (const access of row.access) {
          if (access.kind !== 'ended-app') continue
          if (!token) {
            token = await account.confirm({ title: `Sign out ${appName(access.product)} on ${row.name}?`, action: 'Sign out', danger: true })
            if (token === null) {
              failed = true
              break ended
            }
          }
          try {
            await signOutInstall(account, access.id, token)
            token = null
          } catch (e) {
            if (!isAlreadyGone(e)) {
              token = null
              failed = true
            }
          }
        }
      }
      await again()
      if (failed) setNotice({ kind: 'error', text: 'Some devices could not be signed out. Try again.' })
      else setNotice({ kind: 'info', text: 'Every other device is signed out.' })
    } catch (e) {
      await again()
      setNotice({ kind: 'error', text: errorText(e) })
    } finally {
      setBusy(null)
    }
  }

  const rows = state.kind === 'ready' ? state.value : null
  const hasOthers = rows !== null && rows.some((r) => !r.isThisDevice && r.access.length > 0)

  return (
    <>
      <PageHead
        title="Devices"
        text="Every device and browser signed in to your account. Sign out any you don't recognise, then change your password."
        back="sign-in-and-security"
        onPage={onPage}
      />
      {notice && (
        <div className="px-4 md:px-7 pt-4">
          <Note kind={notice.kind}>{notice.text}</Note>
        </div>
      )}
      <NotReady state={state} again={again} rows={4} />
      {rows !== null && rows.length === 0 && (
        <div className="px-4 md:px-7 py-4">
          <Note>No device is signed in to your account right now.</Note>
        </div>
      )}
      {rows !== null &&
        rows.map((row) => {
          const installs = row.access.filter((a) => a.kind === 'ended-app').length
          const canSignOut = row.isThisDevice ? installs > 0 : row.access.length > 0
          const line = rowLine(row)
          const status: ReactNode = (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <Icon name={kindIcon(row.kind)} size={16} className="text-ink-3 shrink-0" />
              <span className="flex-1 min-w-0 text-[12.5px] text-ink-2">{line || 'Active'}</span>
              {row.isThisDevice && (
                <span className="shrink-0 text-[11px] font-medium text-ink-3 border border-line rounded-full px-2 py-0.5">This browser</span>
              )}
              {canSignOut && (
                <WorkButton
                  busy={busy === row.key || busy === 'everywhere'}
                  busyText="Signing out…"
                  variant="ghost"
                  size="sm"
                  disabled={busy !== null}
                  onClick={() => void signOutRow(row)}
                >
                  Sign out
                </WorkButton>
              )}
            </div>
          )
          return (
            <Row key={row.key} label={row.name}>
              {status}
            </Row>
          )
        })}
      {rows !== null && hasOthers && (
        <div className="px-4 md:px-7 py-4 flex flex-col items-start gap-2">
          <WorkButton
            busy={busy === 'everywhere'}
            busyText="Signing out…"
            variant="default"
            disabled={busy !== null}
            onClick={() => rows && void signOutEverywhere(rows)}
          >
            Sign out everywhere
          </WorkButton>
          <span className="text-[11.5px] text-ink-3">Signs out every other device and browser; this one stays signed in.</span>
        </div>
      )}
    </>
  )
}
