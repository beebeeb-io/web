/** The last searches of one account, kept in this browser until that account signs out. */
const RECENT_KEY = 'bb_recent_searches'
const RECENT_LIMIT = 5

const keyOf = (userId: string): string => `${RECENT_KEY}.${userId}`

export function loadRecent(userId: string | null): string[] {
  try {
    // A list without an account in its key is not read; it goes.
    localStorage.removeItem(RECENT_KEY)
    const raw = userId ? localStorage.getItem(keyOf(userId)) : null
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string').slice(0, RECENT_LIMIT) : []
  } catch {
    return []
  }
}

export function saveRecent(userId: string | null, query: string): string[] {
  const trimmed = query.trim()
  const current = loadRecent(userId)
  if (!trimmed || !userId) return current
  const next = [trimmed, ...current.filter((q) => q.toLowerCase() !== trimmed.toLowerCase())].slice(0, RECENT_LIMIT)
  try {
    localStorage.setItem(keyOf(userId), JSON.stringify(next))
  } catch { /* quota / disabled: fine */ }
  return next
}

export function clearRecent(userId: string | null): string[] {
  try {
    if (userId) localStorage.removeItem(keyOf(userId))
  } catch { /* ignore */ }
  return []
}

/** At sign-out: every account's list in this browser goes. */
export function forgetRecentSearches(): void {
  try {
    const keys: string[] = []
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (key !== null && (key === RECENT_KEY || key.startsWith(`${RECENT_KEY}.`))) keys.push(key)
    }
    for (const key of keys) localStorage.removeItem(key)
  } catch { /* no storage in this browser */ }
}
