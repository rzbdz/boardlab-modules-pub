import { describe, expect, it } from 'vitest'
import { normalizeBoard, normalizeList } from './normalize.mjs'

describe('boardctrl mainline normalization', () => {
  it('maps a boardctrl summary and verified status to the generic Board shape', () => {
    const board = normalizeBoard({ id: 'USBTest-Master-k1-s1', host: 'usbtest-master', board: 'k1-x MUSE-Card', soc: 'k1', description: 'USBTest-Master', usb: '2-1.2', console: 's1', control: 'human' }, { slot_online: true, stage: 'fastboot' })
    expect(board).toMatchObject({ name: 'USBTest-Master-k1-s1', source: 'remote', mode: 'fastboot', product: 'k1-x MUSE-Card', soc: 'k1', remote: { moduleId: 'boardctrl', remoteBoard: 'USBTest-Master-k1-s1' } })
    expect(board.chips[0]).toMatchObject({ board: board.name, die: 'die0', serialPath: 'USBTest-Master:s1', alias: 's1', downloadUsbPath: '2-1.2', online: true })
    expect(board.remote).toMatchObject({ canReset: false, canFastboot: false, permissions: { control: false } })
    expect(board).toHaveProperty('lease', null)
    expect(board).toHaveProperty('waiters')
    expect(board).toHaveProperty('lab', null)
  })

  it('normalizes real boardctrl list envelopes and ignores malformed entries', () => {
    expect(normalizeList({ ok: true, result: [{ id: 'a', host: 'host', console: 's1' }, {}] })).toHaveLength(1)
    expect(normalizeBoard({})).toBeNull()
  })

  it('maps only an existing boardctrl lease to held', () => {
    const board = normalizeBoard({ id: 'a', console: 's1' }, { lease: { holder: 'alice', token: 'opaque' } })
    expect(board.lease).toMatchObject({ board: 'a', holder: 'alice', status: 'held' })
  })

  it('does not infer a live console or physical controls from a configured alias', () => {
    const board = normalizeBoard({ id: 'a', console: 's1', usb: '2-1.2', control: 'human' })
    expect(board.chips[0].online).toBe(false)
    expect(board.remote).toMatchObject({ canReset: false, canFastboot: false, permissions: { control: false } })
  })
})
