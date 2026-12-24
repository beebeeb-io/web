// This browser in the register of installed apps: one random id per browser and app, kept in localStorage.
import { ApiError } from '@beebeeb/shared'
import type { Install } from '../types'
import type { Http, Inside, Installs } from './inner'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

interface InstallAnswer {
  device_id?: unknown
  name?: unknown
}

const newInstallId = (): string => {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID().toLowerCase()
  } catch {
    // Fall back to sixteen random bytes.
  }
  const bytes = new Uint8Array(16)
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') crypto.getRandomValues(bytes)
  else for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256)
  bytes[6] = (bytes[5] & 0x0f) | 0x40
  bytes[8] = (bytes[9] & 0x3f) | 0x80
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** "Firefox on macOS", from the browser's own words. A name for the device list, nothing more. */
const describeBrowser = (): string => {
  const ua = typeof navigator !== 'undefined' && typeof navigator.userAgent === 'string' ? navigator.userAgent : ''
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /Firefox\//.test(ua)
      ? 'Firefox'
      : /Chrome\//.test(ua)
        ? 'Chrome'
        : /Safari\//.test(ua)
          ? 'Safari'
          : 'Browser'
  const os = /Windows/.test(ua)
    ? 'Windows'
    : /Android/.test(ua)
      ? 'Android'
      : /iPhone|iPad/.test(ua)
        ? 'iOS'
        : /Mac OS X/.test(ua)
          ? 'macOS'
          : /Linux/.test(ua)
            ? 'Linux'
            : ''
  return (os ? `${browser} on ${os}` : browser).slice(0, 60)
}

export function createInstalls(inside: Inside, http: Http): Installs {
  const key = `bb-account-${inside.product.id}-install`
  let memoryId: string | null = null
  let inFlight: Promise<Install> | null = null

  const storage = (): Storage | null => {
    try {
      return typeof localStorage === 'undefined' ? null : localStorage
    } catch {
      return null
    }
  }

  const readId = (): string | null => {
    const store = storage()
    if (store) {
      try {
        const saved = store.getItem(key)
        if (saved && UUID.test(saved)) return saved.toLowerCase()
      } catch {
        // Storage refused; the tab keeps its id in memory.
      }
    }
    return memoryId
  }

  const remember = (id: string): void => {
    const store = storage()
    if (store) {
      try {
        store.setItem(key, id)
        memoryId = null
        return
      } catch {
        // Storage refused; the tab keeps its id in memory.
      }
    }
    memoryId = id
  }

  const forget = (): void => {
    inFlight = null
    memoryId = null
    const store = storage()
    if (!store) return
    try {
      store.removeItem(key)
    } catch {
      // Nothing to clear.
    }
  }

  const requestInstall = async (): Promise<Install> => {
    let installId = readId()
    if (installId === null) {
      installId = newInstallId()
      remember(installId)
    }
    const answer = await http.json<InstallAnswer>('/api/v1/devices/this', {
      method: 'PUT',
      body: {
        install_id: installId,
        product: inside.product.id,
        platform: 'web',
        app_version: inside.product.version,
        name: describeBrowser(),
        push: null,
      },
    })
    if (!answer || typeof answer.device_id !== 'string' || answer.device_id === '' || typeof answer.name !== 'string') {
      throw new ApiError('The server did not name this device.', 0)
    }
    return { deviceId: answer.device_id, name: answer.name }
  }

  const install = (): Promise<Install> => {
    if (inFlight) return inFlight
    const run = requestInstall()
    inFlight = run
    const clear = () => {
      if (inFlight === run) inFlight = null
    }
    void run.then(clear, clear)
    return run
  }

  return { install, forget }
}
