// Registers app keyboard shortcuts and exposes platform-aware modifier labels.
import { useEffect, useCallback } from 'react'

/** Detect macOS for modifier key display */
export const isMac =
  typeof navigator !== 'undefined' && /Mac|iPod|iPhone|iPad/.test(navigator.userAgent)

/** The platform-appropriate modifier key */
export const modKey = isMac ? 'metaKey' : 'ctrlKey'

/** Display label for the platform modifier */
export const modLabel = isMac ? '⌘' : 'Ctrl'

interface ShortcutActions {
  onCommandPalette?: () => void
  onUpload?: () => void
  onNewFolder?: () => void
  onSearch?: () => void
  onShortcuts?: () => void
  onSelectAll?: () => void
  onTrashSelected?: () => void
  onDownloadSelected?: () => void
  onStarSelected?: () => void
  onOpenSelected?: () => void
  onEscape?: () => void
}

/**
 * Global keyboard shortcut handler.
 * Skips shortcuts when the active element is an input, textarea, or contenteditable.
 */
export function useKeyboardShortcuts(actions: ShortcutActions) {
  const handler = useCallback(
    (e: KeyboardEvent) => {
      const target = e.target as HTMLElement
      const isInput =
        target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT' ||
        target.isContentEditable

      // Escape always works (closes modals)
      if (e.key === 'Escape') {
        actions.onEscape?.()
        return
      }

      // ⌘K / Ctrl+K always opens the command palette, even from inputs.
      // Gate strictly on the modifier so plain "k" typing is unaffected.
      const mod = e[modKey]
      if (mod && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        actions.onCommandPalette?.()
        return
      }

      // Skip the rest while typing, and while the checkout dialog lies over the page: its buttons are no inputs.
      if (isInput || document.querySelector('[data-testid="checkout-dialog"]')) return
      if (mod && e.key.toLowerCase() === 'u') {
        e.preventDefault()
        actions.onUpload?.()
        return
      }
      if (mod && e.key.toLowerCase() === 'n') {
        e.preventDefault()
        actions.onNewFolder?.()
        return
      }
      if (mod && e.key.toLowerCase() === 'a') {
        if (actions.onSelectAll) {
          e.preventDefault()
          actions.onSelectAll()
          return
        }
      }
      if (mod && e.key.toLowerCase() === 'f') {
        e.preventDefault()
        actions.onSearch?.()
        return
      }
      // Bare `/` focuses search (Gmail/Linear convention).
      // `?` (Shift+/ on US layouts) opens the cheatsheet.
      // Cmd+/ also opens the cheatsheet as a backstop for layouts where ?
      // requires AltGr or similar.
      if (e.key === '?' || (mod && e.key === '/')) {
        e.preventDefault()
        actions.onShortcuts?.()
        return
      }
      if (e.key === '/' && !mod && !e.altKey) {
        e.preventDefault()
        actions.onSearch?.()
        return
      }
      if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault()
        actions.onTrashSelected?.()
        return
      }
      if (mod && e.key.toLowerCase() === 'd') {
        e.preventDefault()
        actions.onDownloadSelected?.()
        return
      }
      if (mod && e.key.toLowerCase() === 's') {
        e.preventDefault()
        actions.onStarSelected?.()
        return
      }
      // Bare-key power-user shortcuts. Only fire when no modifier is held so
      // we don't clobber browser shortcuts or text input.
      if (!mod && !e.altKey && !e.shiftKey) {
        if (e.key.toLowerCase() === 'n') {
          e.preventDefault()
          actions.onNewFolder?.()
          return
        }
        if (e.key.toLowerCase() === 'u') {
          e.preventDefault()
          actions.onUpload?.()
          return
        }
        if (e.key === 'Enter') {
          // Don't preventDefault — let buttons/links activate normally if focused.
          // The handler should be a no-op when nothing is selected.
          actions.onOpenSelected?.()
          return
        }
      }
    },
    [actions],
  )

  useEffect(() => {
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }, [handler])
}
