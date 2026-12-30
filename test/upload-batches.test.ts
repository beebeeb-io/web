// Many files of one selection are one card and one message.
import { describe, expect, test } from 'bun:test'
import { settleUpload, UploadBatches } from '../src/pages/drive/upload-batches'
import type { UploadItem } from '../src/components/upload-progress'

function item(id: string, over: Partial<UploadItem> = {}): UploadItem {
  return { id, name: `${id}.jpg`, size: 1000, progress: 0, stage: 'Uploading', ...over }
}

describe('UploadBatches', () => {
  test('three uploads give one list at the last one', () => {
    const b = new UploadBatches()
    b.begin(['a', 'b', 'c'])
    expect(b.settle('a', 'a.jpg')).toBeNull()
    expect(b.settle('b', 'b.jpg')).toBeNull()
    expect(b.settle('c', 'c.jpg')).toEqual(['a.jpg', 'b.jpg', 'c.jpg'])
  })

  test('one that fails is not in the list', () => {
    const b = new UploadBatches()
    b.begin(['a', 'b', 'c'])
    expect(b.settle('a', 'a.jpg')).toBeNull()
    expect(b.settle('b', null)).toBeNull()
    expect(b.settle('c', 'c.jpg')).toEqual(['a.jpg', 'c.jpg'])
  })

  test('two selections do not mix', () => {
    const b = new UploadBatches()
    b.begin(['a', 'b'])
    b.begin(['c', 'd'])
    expect(b.settle('a', 'a.jpg')).toBeNull()
    expect(b.settle('c', 'c.jpg')).toBeNull()
    expect(b.settle('b', 'b.jpg')).toEqual(['a.jpg', 'b.jpg'])
    expect(b.settle('d', 'd.jpg')).toEqual(['c.jpg', 'd.jpg'])
  })

  test('an upload with no batch settles to null', () => {
    const b = new UploadBatches()
    expect(b.settle('x', 'x.jpg')).toBeNull()
  })
})

describe('settleUpload', () => {
  const group = { id: 'g1', files: 3 }

  test('a file that arrived stays Done until its group is over', () => {
    const items = [item('a', { group }), item('b', { group }), item('c', { group })]
    const afterA = settleUpload(items, 'a', 'arrived')
    expect(afterA.map((u) => [u.id, u.stage])).toEqual([
      ['a', 'Done'],
      ['b', 'Uploading'],
      ['c', 'Uploading'],
    ])
    const afterB = settleUpload(afterA, 'b', 'arrived')
    expect(afterB.map((u) => [u.id, u.stage])).toEqual([
      ['a', 'Done'],
      ['b', 'Done'],
      ['c', 'Uploading'],
    ])
    expect(settleUpload(afterB, 'c', 'arrived')).toEqual([])
  })

  test('a file without a group leaves at once', () => {
    const items = [item('a'), item('b')]
    expect(settleUpload(items, 'a', 'arrived').map((u) => u.id)).toEqual(['b'])
  })

  test('a cancelled one leaves by itself and takes Done leftovers when it was the last', () => {
    const items = [item('a', { group, stage: 'Done' }), item('b', { group })]
    expect(settleUpload(items, 'b', 'gone')).toEqual([])
    const more = [item('a', { group, stage: 'Done' }), item('b', { group }), item('c', { group })]
    expect(settleUpload(more, 'c', 'gone').map((u) => u.id)).toEqual(['a', 'b'])
  })
})
