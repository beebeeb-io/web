import { afterEach, describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { PasskeyCopyNotice } from '../src/components/passkey-copy-notice'
import { canStoreKeyCopy } from '../src/lib/api'
import { PASSKEY_COPY_NOTICE } from '../src/lib/passkey-errors'

/** What the app says before a passkey is made, and how it knows whether a copy of the master key can be stored. */

const notice = (open: boolean) =>
  renderToStaticMarkup(createElement(PasskeyCopyNotice, { open, onContinue: () => {}, onCancel: () => {} }))

test('the notice has the sentence, Cancel and Continue; closed it says nothing', () => {
  const html = notice(true)
  expect(html).toContain(PASSKEY_COPY_NOTICE)
  expect(html).toContain('Cancel')
  expect(html).toContain('Continue')
  expect(notice(false)).toBe('')
})

describe('canStoreKeyCopy', () => {
  const fetchBefore = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = fetchBefore
  })
  const answer = (status: number, body: unknown) => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch
  }

  test('an answer means yes, 404 means not now', async () => {
    answer(200, { stored: false, password_counter: 1 })
    expect(await canStoreKeyCopy()).toBe(true)
    answer(404, { error: 'not found' })
    expect(await canStoreKeyCopy()).toBe(false)
  })
})
