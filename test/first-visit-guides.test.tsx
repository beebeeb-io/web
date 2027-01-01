// One guide at a time on the drive's first visit: the Get started card is the guide,
// and the overlays that stay (the upgrade nudge and shortcuts) never bring back a tour.
import { describe, expect, test } from 'bun:test'
import { createElement, Fragment } from 'react'
import { readFileSync } from 'node:fs'
import ts from 'typescript-api'

const source = readFileSync(new URL('../src/pages/drive/drive-guide-overlays.tsx', import.meta.url), 'utf8')
const ast = ts.createSourceFile('drive-guide-overlays.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
const body = ast.statements
  .filter((n) => !ts.isImportDeclaration(n))
  .map((n) => n.getText(ast).replace(/^export /, ''))
  .join('\n')
const compiled = ts.transpileModule(body, {
  compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 },
}).outputText

const bindings = {
  React: { createElement, Fragment },
  ShortcutsCheatsheet: 'shortcuts',
  UpgradeNudgeModal: 'upgrade',
}
const { DriveGuideOverlays } = new Function(
  ...Object.keys(bindings),
  `${compiled}; return { DriveGuideOverlays }`,
)(...Object.values(bindings)) as {
  DriveGuideOverlays: (props: Record<string, unknown>) => unknown
}

function all(node: any): any[] {
  if (node == null || typeof node === 'string' || typeof node === 'number') return []
  if (Array.isArray(node)) return node.flatMap(all)
  if (typeof node === 'object') {
    const out = [node]
    if (node.props && 'children' in node.props) out.push(...all(node.props.children))
    return out
  }
  return []
}

function draw(props: { showUpgradeNudge: boolean; previewOpen: boolean; showShortcuts: boolean }) {
  const tree = DriveGuideOverlays({
    ...props,
    storageUsage: props.showUpgradeNudge ? { used_bytes: 1, plan_limit_bytes: 2, plan_name: 'plus' } : null,
    subscription: null,
    onCloseUpgrade: () => {},
    onToggleShortcuts: () => {},
    onCloseShortcuts: () => {},
  })
  const nodes = all(tree)
  return {
    upgrade: nodes.filter((n) => n.type === 'upgrade').length,
    shortcuts: nodes.filter((n) => n.type === 'shortcuts' && n.props?.open).length,
    fab: nodes.filter((n) => n.type === 'button' && n.props?.['aria-label'] === 'Keyboard shortcuts').length,
  }
}

describe('the drive overlays after the first-visit card', () => {
  test('no welcome board or spotlight overlay is drawn any more', () => {
    expect(source).not.toMatch(/tour|spotlight/i)
  })

  test('the upgrade nudge opens only when asked and there is a usage to show', () => {
    expect(draw({ showUpgradeNudge: true, previewOpen: false, showShortcuts: false }).upgrade).toBe(1)
    expect(draw({ showUpgradeNudge: false, previewOpen: false, showShortcuts: false }).upgrade).toBe(0)
  })

  test('the shortcuts button stays hidden while a preview is open, and the sheet follows its flag', () => {
    expect(draw({ showUpgradeNudge: false, previewOpen: false, showShortcuts: false }).fab).toBe(1)
    expect(draw({ showUpgradeNudge: false, previewOpen: true, showShortcuts: false }).fab).toBe(0)
    expect(draw({ showUpgradeNudge: false, previewOpen: false, showShortcuts: true }).shortcuts).toBe(1)
    expect(draw({ showUpgradeNudge: false, previewOpen: false, showShortcuts: false }).shortcuts).toBe(0)
  })
})
