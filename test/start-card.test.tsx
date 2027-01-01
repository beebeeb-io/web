// The Get started card: who sees it, the shared-folder line, the ticks, and the
// done upload card with the send line (F4/F4b/F5).
import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { readFileSync } from 'node:fs'
import ts from 'typescript-api'
import { createElement, Fragment, useEffect, useMemo, useRef, useState } from 'react'
import {
  START_CARD_DOWNLOAD_URL,
  START_CARD_OPEN,
  START_CARD_ROWS,
  START_CARD_TITLE,
  NEVER_SEEN_DAYS_MS,
  sendLineVisible,
  sharedFolderInvite,
  startCardVisible,
} from '../src/components/onboarding/start-card'
import { DoneUploadCard } from '../src/components/upload-progress-card'
import { iconPath } from '../packages/shared/src/design/icons'
import type { UploadItem } from '../src/components/upload-progress'
import type { ShareInvite } from '../src/lib/api'

// StartCard uses useNavigate and the api module; compile the component body on
// its own and hand it those names, the way first-files.test.tsx does.
const source = readFileSync(new URL('../src/components/onboarding/start-card.tsx', import.meta.url), 'utf8')
const ast = ts.createSourceFile('start-card.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
const body = ast.statements
  .filter((n) => {
    if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) return false
    if (ts.isVariableStatement(n)) {
      const name = n.declarationList.declarations[0]?.name.getText(ast) ?? ''
      if (name.startsWith('START_CARD_')) return false
    }
    return true
  })
  .map((n) => n.getText(ast).replace(/^export /, ''))
  .join('\n')
const compiled = ts.transpileModule(body, {
  compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 },
}).outputText
const factory = new Function(
  'React', 'createElement', 'Fragment', 'useEffect', 'useMemo', 'useRef', 'useState', 'useNavigate',
  'Icon', 'BBButton', 'getIncomingInvites', 'listClientDevices', 'sameAccount', 'START_CARD_TITLE',
  'START_CARD_ROWS', 'START_CARD_OPEN', 'START_CARD_DOWNLOAD_URL',
  `${compiled}\nreturn { StartCard }`,
)
const Icon = ({ name, size }: { name: string; size?: number }) => createElement('svg', { 'data-icon': name, width: size })
const React = { createElement, Fragment, useEffect, useMemo, useRef, useState }
const { StartCard } = factory(
  React, createElement, Fragment, useEffect, useMemo, useRef, useState, () => () => {},
  Icon, (props: Record<string, unknown>) => createElement('button', props), () => Promise.resolve([]), () => Promise.resolve({ devices: [] }), () => () => true,
  START_CARD_TITLE, START_CARD_ROWS, START_CARD_OPEN, START_CARD_DOWNLOAD_URL,
) as { StartCard: (props: Record<string, unknown>) => ReturnType<typeof createElement> }

function card(overrides: Record<string, unknown> = {}): string {
  return renderToStaticMarkup(
    createElement(StartCard, {
      firstFilesOpen: false,
      seen: undefined,
      createdAt: new Date().toISOString(),
      completed: new Set<string>(),
      onUpload: () => {},
      onShare: () => {},
      onClose: () => {},
      markTourStepDone: () => {},
      ...overrides,
    }),
  )
}

describe('startCardVisible', () => {
  const young = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString()
  const old = new Date(Date.now() - NEVER_SEEN_DAYS_MS - 24 * 60 * 60 * 1000).toISOString()

  test('who closed the old board (seen:true) never sees the card', () => {
    expect(startCardVisible({ seen: true }, young, false)).toBe(false)
    expect(startCardVisible({ seen: true, completed: [] }, young, false)).toBe(false)
  })

  test('reopened from Settings (seen:false) shows the card, also on an older account', () => {
    expect(startCardVisible({ seen: false }, old, false)).toBe(true)
    expect(startCardVisible({ seen: false }, undefined, false)).toBe(true)
  })

  test('never saw a guide: only under 30 days, and never while the first-files card stands', () => {
    expect(startCardVisible(null, young, false)).toBe(true)
    expect(startCardVisible(undefined, young, false)).toBe(true)
    expect(startCardVisible(null, old, false)).toBe(false)
    expect(startCardVisible({}, old, false)).toBe(false)
    expect(startCardVisible({ completed: ['upload'] }, old, false)).toBe(false)
    expect(startCardVisible(null, undefined, false)).toBe(false)
    expect(startCardVisible(null, young, true)).toBe(false)
    expect(startCardVisible({ seen: false }, old, true)).toBe(false)
  })
})

describe('shared folder line (F4b)', () => {
  const invite = (over: Partial<ShareInvite>) =>
    ({
      id: 'inv1',
      file_id: 'folder-1',
      sender_email: 'anna@example.com',
      recipient_email: 'me@example.com',
      status: 'approved',
      is_folder_share: true,
      created_at: new Date().toISOString(),
      ...over,
    }) as ShareInvite

  test('takes a folder share that is approved and names its sender', () => {
    expect(sharedFolderInvite([invite({})])?.sender_email).toBe('anna@example.com')
  })

  test('ignores file shares, pending folders, and folders without a sender', () => {
    expect(sharedFolderInvite([invite({ is_folder_share: false })])).toBeNull()
    expect(sharedFolderInvite([invite({ status: 'invited' })])).toBeNull()
    expect(sharedFolderInvite([invite({ sender_email: undefined as unknown as string })])).toBeNull()
    expect(sharedFolderInvite([])).toBeNull()
  })
})

describe('sendLineVisible (F5)', () => {
  test('up while share is not done and exactly one file was uploaded', () => {
    expect(sendLineVisible(new Set(), 1)).toBe(true)
    expect(sendLineVisible(new Set(['upload']), 1)).toBe(true)
  })

  test('gone once a link is made, or when no file or more than one was uploaded', () => {
    expect(sendLineVisible(new Set(['share']), 1)).toBe(false)
    expect(sendLineVisible(new Set(['upload', 'share']), 1)).toBe(false)
    expect(sendLineVisible(new Set(), 0)).toBe(false)
    expect(sendLineVisible(new Set(), 2)).toBe(false)
  })
})

describe('StartCard markup (F4)', () => {
  test('header and the three rows, word for word, device row links to download', () => {
    const out = card()
    expect(out).toContain('data-testid="start-card"')
    expect(out).toContain(START_CARD_TITLE)
    expect(out).toContain('Put your first file here')
    expect(out).toContain('Send somebody a link')
    expect(out).toContain('Get Beebeeb on your phone or computer')
    expect(out).toContain(`href="${START_CARD_DOWNLOAD_URL}"`)
    expect(out).toContain('aria-label="Close"')
  })

  test('a done row carries a tick and is not a button', () => {
    const out = card({ completed: new Set(['upload', 'device']) })
    expect(out).toMatch(/data-testid="start-row-upload" data-done="true"/)
    expect(out).toMatch(/data-testid="start-row-share" data-done="false"/)
    expect(out).toMatch(/data-testid="start-row-device" data-done="true"/)
    expect(out).not.toContain(`href="${START_CARD_DOWNLOAD_URL}"`)
    expect(out).toContain('data-icon="check"')
  })

  test('hidden when seen:true or while the first-files card stands', () => {
    expect(card({ seen: true })).toBe('')
    expect(card({ firstFilesOpen: true })).toBe('')
  })
})

describe('DoneUploadCard markup (F5)', () => {
  const upload: UploadItem = {
    id: 'u1',
    name: 'first.pdf',
    size: 1000,
    progress: 100,
    stage: 'Done',
    storageCountry: 'Germany',
  }

  test('name, done, stored place, the full bar and the send button', () => {
    const out = renderToStaticMarkup(createElement(DoneUploadCard, { upload, onSend: () => {}, onClose: () => {} }))
    expect(out).toContain('data-testid="upload-done-card"')
    expect(out).toContain('first.pdf')
    expect(out).toContain('>done<')
    expect(out).toContain('Stored in Germany')
    expect(out).toContain('Send it to somebody')
    expect(out).toContain('aria-label="Close"')
    expect(out).toContain(iconPath('lock'))
    expect(out).toContain(iconPath('link'))
    expect(out).toContain('w-full')
    // Not the in-progress card, so e2e waiting for upload-card to leave still ends.
    expect(out).not.toContain('upload-card')
  })

  test('falls back to the region when no country is known', () => {
    const out = renderToStaticMarkup(
      createElement(DoneUploadCard, { upload: { ...upload, storageCountry: undefined, storageRegion: 'europe' }, onSend: () => {}, onClose: () => {} }),
    )
    expect(out).toContain('Stored in Europe')
  })
})
