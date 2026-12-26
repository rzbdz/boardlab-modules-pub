import { describe, expect, it } from 'vitest'
import { normalizeBoard, normalizeList } from './normalize.mjs'
describe('boardctrl mainline normalization', () => {
  it('keeps generic identity and connectivity only', () => {
    expect(normalizeBoard({ id: 'USBTest-Master-k1-s1', soc: 'k1', status: 'online', secret: 'omit' })).toMatchObject({ name: 'USBTest-Master-k1-s1', soc: 'k1', online: true, source: 'remote' })
    expect(normalizeBoard({})).toBeNull()
  })
  it('accepts boardctrl result envelopes', () => { expect(normalizeList({ result: [{ id: 'a', status: 'missing' }] })[0].online).toBe(false) })
})
