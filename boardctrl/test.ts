/**
 * How a boardctrl host event becomes lab news: what a `boardctrl watch` line tells boardd to re-list, and -- the point
 * of this file -- what it must NOT (a lease change, which boardd renews itself, would feed its own renewal back).
 */
import { describe, expect, it } from 'vitest'
import { newsOf } from './driver.ts'

describe('a host event, as lab news', () => {
  it('lists the boards again when a board is added, removed or renamed, or a slot came or went', () => {
    for (const topic of ['dut.added', 'dut.removed', 'dut.renamed', 'dut.slots', 'dut.rebuilt', 'dut.attention']) {
      expect(newsOf({ topic, data: { host: 'h1' } })).toEqual({ news: { kind: 'hosts', host: 'h1' } })
    }
  })

  it('does NOT re-list on boardd\'s own lease renewal: that is what boardd does at every sync, so reacting would loop', () => {
    // Reacting to this would sync -> renew -> emit dut.leased -> sync ... every couple of seconds. Keep it ignored.
    expect(newsOf({ topic: 'dut.leased', data: { host: 'h1', dut: 'b1', holder: 'boardlab:user:me' } })).toBeNull()
    expect(newsOf({ topic: 'dut.released', data: { host: 'h1', dut: 'b1', holder: 'boardlab:user:me' } })).toBeNull()
    // Not by us: someone leased or let go of the board directly on the host, and `heldBy` is what `lock` reads.
    expect(newsOf({ topic: 'dut.leased', data: { host: 'h1', dut: 'b1', holder: 'user:bob' } })).toEqual({ news: { kind: 'hosts', host: 'h1' } })
    expect(newsOf({ topic: 'dut.released', data: { host: 'h1', dut: 'b1', holder: 'user:bob' } })).toEqual({ news: { kind: 'hosts', host: 'h1' } })
  })

  it('re-lists after a board is refreshed or updated on the host: its name, model or SoC may have changed', () => {
    for (const topic of ['dut.refreshed', 'dut.updated']) expect(newsOf({ topic, data: { host: 'h1' } })).toEqual({ news: { kind: 'hosts', host: 'h1' } })
  })

  it('turns a port change into ports news and forgets the host\'s stale snapshot', () => {
    const ports = { kind: 'ports', host: 'h1', added: ['/dev/ttyUSB3', 'usb:1-2'], removed: [] }
    expect(newsOf({ topic: 'dut.ports', data: { host: 'h1', added: { tty: ['/dev/ttyUSB3'], usb: ['usb:1-2 DFU'] }, removed: {} } }))
      .toEqual({ news: ports, forget: 'h1' })
    expect(newsOf({ topic: 'registry.announced', data: { host: 'h1' } })).toEqual({ news: { kind: 'hosts', host: 'h1' } })
  })

  it('ignores everything else', () => {
    expect(newsOf({ topic: 'dut.booted', data: { host: 'h1' } })).toBeNull()
    expect(newsOf({ data: {} })).toBeNull()
  })
})
