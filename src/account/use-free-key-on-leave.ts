// Free the open account key when a management page (/password, /email, /passkeys) is left.
import { useEffect, useRef } from 'react'
import { dropAccountKey } from './key'

export function useFreeKeyOnLeave(): void {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    if (timer.current !== null) {
      clearTimeout(timer.current)
      timer.current = null
    }
    return () => {
      // StrictMode runs setup-cleanup-setup in development: only a real unmount frees the key.
      timer.current = setTimeout(() => {
        timer.current = null
        dropAccountKey()
      }, 0)
    }
  }, [])
}
