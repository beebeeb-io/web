// Where the keys move a media player, in seconds, or null when a key does nothing.

export function seekTo(key: string, now: number, duration: number): number | null {
  if (!Number.isFinite(duration) || duration <= 0) return null
  let next: number
  switch (key) {
    case 'ArrowRight':
    case 'ArrowUp':
      next = now + 5
      break
    case 'ArrowLeft':
    case 'ArrowDown':
      next = now - 5
      break
    case 'PageUp':
      next = now + duration / 10
      break
    case 'PageDown':
      next = now - duration / 10
      break
    case 'Home':
      next = 0
      break
    case 'End':
      next = duration
      break
    default:
      return null
  }
  return Math.min(duration, Math.max(0, next))
}
