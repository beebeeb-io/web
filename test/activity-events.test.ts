import { describe, expect, test } from 'bun:test'

import { FILE_ACTIVITY_EVENT_TYPES } from '../src/lib/account-activity-names'
import { ACTIVITY_EVENT_TYPES, ALARMING_EVENTS, actionMeta } from '../src/lib/activity-events'

describe('activity events', () => {
  test('every event on the page has a label of its own', () => {
    // An event without a label falls back to its own name, with spaces.
    const unnamed = [...ACTIVITY_EVENT_TYPES].filter(type => {
      const { label } = actionMeta(type)
      return label === type || label === type.replace(/[._]/g, ' ')
    })
    expect(unnamed).toEqual([])
  })

  test('every highlighted event is on the page', () => {
    expect([...ALARMING_EVENTS].filter(type => !ACTIVITY_EVENT_TYPES.has(type))).toEqual([])
  })

  test('a bulk event has the label of its single one', () => {
    for (const type of ['file.trash', 'file.permanent_delete']) {
      const bulk = `${type}.bulk`
      expect(ACTIVITY_EVENT_TYPES.has(bulk)).toBe(true)
      expect(FILE_ACTIVITY_EVENT_TYPES.has(bulk)).toBe(false)
      expect(actionMeta(bulk)).toEqual(actionMeta(type))
    }
  })
})
