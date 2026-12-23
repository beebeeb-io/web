/** The conflict dialog says what it can and cannot show of the other version. */
import { expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ConflictDialog } from '../src/components/editor/conflict-dialog'

const render = (props: { latestText: string | null; latestUnreadable?: boolean }) =>
  renderToStaticMarkup(createElement(ConflictDialog, {
    latestVersionNumber: 3, openedVersionNumber: 2, localText: 'mine', onAction: () => undefined, onCancel: () => undefined, ...props,
  }))

test('a version that is still being opened is loading, not too large', () => {
  expect(render({ latestText: null })).toContain('Loading the other version')
  expect(render({ latestText: null })).not.toContain('too large')
})

test('a version that cannot be opened is not waited for', () => {
  const html = render({ latestText: null, latestUnreadable: true })
  expect(html).toContain('be shown here')
  expect(html).not.toContain('Loading')
})
