// While a password change is settling, an answer for the previous session does not end the new one.
let held = 0
let ended = false

/** Holds the end of the session back. The returned function lets go, once, and says whether an end came meanwhile. */
export function holdSessionEnd(): () => boolean {
  held += 1
  let open = true
  return () => {
    if (!open) return false
    open = false
    held -= 1
    if (held > 0) return false
    const came = ended
    ended = false
    return came
  }
}

/** True while it is held back; the end is then remembered. */
export function sessionEndHeld(): boolean {
  if (held === 0) return false
  ended = true
  return true
}
