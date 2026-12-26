// Names and shapes shared by both sign-in ways (the account page and Drive's own sign-in).

/** "Firefox on macOS", from the browser's own words: the name this browser has in the devices list. */
export function describeBrowser(ua: string = typeof navigator === 'undefined' ? '' : navigator.userAgent): string {
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser'
  const os = /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Mac OS X/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : ''
  return os ? `${browser} on ${os}` : browser
}

/** "K7QM4WTD9HXP" to "K7QM-4WTD-9HXP". */
export function groupCode(code: string): string {
  return (code.replace(/[^A-Za-z0-9]/g, '').toUpperCase().match(/.{1,4}/g) ?? []).join('-')
}
