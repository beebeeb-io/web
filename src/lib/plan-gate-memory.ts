// The account whose plan gate was open on this browser last time, so that the page opens before the answers.
const KEY = 'bb_plan_ok_for'

export function gateWasOpenFor(): string | null {
  try {
    return localStorage.getItem(KEY)
  } catch {
    return null // no storage in this browser
  }
}

export function rememberGate(userId: string | null): void {
  try {
    if (userId === null) localStorage.removeItem(KEY)
    else localStorage.setItem(KEY, userId)
  } catch {
    // nowhere to keep it: the gate waits for the answers as before
  }
}
