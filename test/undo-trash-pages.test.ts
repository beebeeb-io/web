/** Moving to the Trash in Drive, Recent and Starred: the Undo knows the folders above, and the message belongs to the account that asked. */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import ts from 'typescript-api'
import { capturePlaces, isInBackups, placesInTree, putRowsAt, type UndoTrashPorts } from '../src/pages/drive/undo-trash'

/** A function out of a page or hook, with everything it uses handed to it. */
function lifted(path: string, name: string, bindings: Record<string, unknown>): (arg: any) => Promise<void> {
  const ast = ts.createSourceFile(path, readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let found: any
  const look = (node: any): void => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node
    else ts.forEachChild(node, look)
  }
  look(ast)
  if (!found) throw new Error(`${name} not found in ${path}`)
  const code = ts.transpileModule(found.getText(ast), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  return new Function(...Object.keys(bindings), `${code}; return ${name}`)(...Object.values(bindings))
}

const FILE = { id: 'file', parent_id: 'folder', is_folder: false }

async function run(path: string, name: string, arg: unknown, stays: boolean) {
  const nodes = new Map<string, { parent_id: string | null; is_trashed: boolean }>([
    ['folder', { parent_id: null, is_trashed: false }],
    ['file', { parent_id: 'folder', is_trashed: false }],
  ])
  const toasts: unknown[] = []
  const ports: UndoTrashPorts[] = []
  let allowed = true
  /** The request: from here on the folder is in the Trash, and the account may be another one. */
  const answer = async () => {
    nodes.clear()
    allowed = stays
    return { done: ['file'], moved: ['file'], failed: [] }
  }
  const noop = () => {}
  await lifted(path, name, {
    sync: { mark: () => 0, getNode: (id: string) => nodes.get(id), applyOwn: noop },
    files: [FILE],
    rowsById: new Map([['file', FILE]]),
    decryptedNames: {},
    externalDecryptedNames: {},
    ROW_LEAVES_MS: 0,
    UNDO_SELECTION_MAX: 500,
    ApiError: class extends Error {},
    takeOut: () => noop,
    setFiles: noop,
    setTrashingIds: noop,
    deleteFile: answer,
    trashItems: answer,
    localStorageQueue: () => null,
    dropDeferredForItems: noop,
    unindexFile: noop,
    unindexFiles: noop,
    unpinFolders: noop,
    fetchFiles: noop,
    anySharedFolder: async () => false,
    nameOf: () => 'File',
    displayName: () => 'File',
    trashDescription: () => 'File',
    trashToast: () => ({ title: 'Moved to Trash' }),
    withSharedNotice: (line: string) => line,
    getResidentUserId: () => 'me',
    isUnlockedFor: () => true,
    captureUndoIdentity: () => {
      expect(nodes.size).toBe(2)
      return {}
    },
    undoGuard: () => () => allowed,
    capturePlaces,
    putRowsAt,
    isInBackups,
    placesInTree,
    createUndoTrash: (_ids: string[], given: UndoTrashPorts) => { ports.push(given); return noop },
    showToast: (toast: unknown) => toasts.push(toast),
  })(arg)
  return { toasts, ports }
}

describe('moved to the Trash', () => {
  const places: [string, string, unknown][] = [
    ['src/pages/drive/use-drive-commands.ts', 'performSingleTrash', FILE],
    ['src/pages/drive/use-drive-actions.ts', 'performBulkTrash', ['file']],
    ['src/pages/recent.tsx', 'handleBulkTrash', ['file']],
    ['src/pages/starred.tsx', 'handleBulkTrash', ['file']],
  ]
  for (const [path, name, arg] of places) {
    test(`${path}: the Undo knows that the folder above is in the Trash by now`, async () => {
      const { toasts, ports } = await run(path, name, arg, true)
      expect(toasts).toHaveLength(1)
      expect(ports[0].parentOf?.('file')).toBe('folder')
      expect(ports[0].inTrash?.('folder')).toBe(true)
    })

    test(`${path}: no message once the account or the vault is another one`, async () => {
      expect((await run(path, name, arg, false)).toasts).toEqual([])
    })
  }
})
