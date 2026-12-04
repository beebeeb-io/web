// The fixed ?return= map for /sign-in. A name, never a URL: anything not listed is ignored.

export type ReturnName = 'station' | 'drive' | 'pass'

export interface ReturnTarget {
  name: ReturnName
  /** The app's name as a person reads it. */
  label: string
  url: string
}

const TARGETS: Record<ReturnName, ReturnTarget> = {
  station: { name: 'station', label: 'Stations', url: 'https://station.beebeeb.io/' },
  drive: { name: 'drive', label: 'Drive', url: 'https://app.beebeeb.io/' },
  pass: { name: 'pass', label: 'Pass', url: 'https://pass.beebeeb.io/' },
}

export function readReturn(value: string | null): ReturnTarget | null {
  if (value === null) return null
  return Object.prototype.hasOwnProperty.call(TARGETS, value) ? TARGETS[value as ReturnName] : null
}
