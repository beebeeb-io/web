import { describe, expect, test } from 'bun:test'
import { ApiError, setAuthIdentity } from '@beebeeb/shared'
import {
  answerLost,
  arrivedReply,
  arrivedTicket,
  draftOf,
  keepDraft,
} from '../src/lib/support-known'
import type { SupportTicket, SupportTicketMessage } from '../src/lib/api-support'

const ticket = (id: string, subject: string) => ({ id, subject }) as SupportTicket
const reply = (id: string, body: string, direction: 'inbound' | 'outbound' = 'inbound') =>
  ({ id, body, direction }) as SupportTicketMessage

describe('support drafts stay with the account that typed them', () => {
  test('a draft stays in memory and is forgotten when emptied', () => {
    setAuthIdentity('account-a')
    keepDraft('subject', 'A broken file')
    expect(draftOf('subject')).toBe('A broken file')
    keepDraft('subject', '')
    expect(draftOf('subject')).toBe('')
  })
  test('another account starts empty', () => {
    setAuthIdentity('account-a')
    keepDraft('body', 'Some details')
    setAuthIdentity('account-b')
    expect(draftOf('body')).toBe('')
    setAuthIdentity(null)
  })
})

describe('support tickets and replies that arrived', () => {
  test('a new ticket with the same subject is found; an old or different one is not', () => {
    const before = new Set(['t1'])
    const list = [ticket('t1', 'Old'), ticket('t2', 'New'), ticket('t3', 'Other')]
    expect(arrivedTicket(before, list, 'New')).toBe(true)
    expect(arrivedTicket(before, list, 'Old')).toBe(false)
    expect(arrivedTicket(before, list, 'Missing')).toBe(false)
    expect(arrivedTicket(before, [], 'New')).toBe(false)
  })
  test('a new inbound reply with the same body is found; an outbound or old one is not', () => {
    const before = new Set(['m1'])
    const list = [reply('m1', 'Hello'), reply('m2', 'My reply'), reply('m3', 'Admin', 'outbound')]
    expect(arrivedReply(before, list, 'My reply')).toBe(true)
    expect(arrivedReply(before, list, 'Hello')).toBe(false)
    expect(arrivedReply(before, list, 'Admin')).toBe(false)
    expect(arrivedReply(before, [], 'My reply')).toBe(false)
  })
})

describe('answerLost says when a message may have arrived', () => {
  test('no answer, status 0 and 5xx are lost answers', () => {
    expect(answerLost(new ApiError('no connection', 0))).toBe(true)
    expect(answerLost(new ApiError('bad gateway', 502))).toBe(true)
    expect(answerLost(new Error('offline'))).toBe(true)
  })
  test('a refused message (400) is not lost', () => {
    expect(answerLost(new ApiError('bad request', 400))).toBe(false)
  })
})
