import { describe, expect, it } from 'vitest'
import { applyPorts, findObserved, isIgnored, isShared, matchPort, slotName, supportsSharing, uniqueIdentity } from './policy.mjs'

const port = (id, extra = {}) => ({ id, device: id, alias: null, baud: 115200, state: 'closed', uid: null, detail: null, note: null, shared: true, ...extra })
const at = 1767002400000

describe('nyaterm port policy', () => {
  it('names a port safely and tells a unique adapter id from a model one', () => {
    expect(slotName('/dev/ttyUSB0')).toBe('ttyUSB0')
    expect(slotName('COM17')).toBe('COM17')
    expect(slotName('\\\\.\\COM17')).toBe('COM17')
    expect(slotName('')).toBe('port')
    expect(uniqueIdentity('0403:6001:ABC123')).toBe(true)
    expect(uniqueIdentity('0403:6001')).toBe(false)
    expect(uniqueIdentity('port:ttyUSB0')).toBe(false)
    expect(uniqueIdentity(null)).toBe(false)
  })

  it('treats a port without a shared field as shared, and detects a bridge that lists sharing', () => {
    const old = { id: '/dev/ttyUSB0', device: '/dev/ttyUSB0', alias: null, baud: 115200, state: 'closed', uid: null, detail: null, note: null }
    expect(isShared(old)).toBe(true)
    expect(isShared(port('/dev/ttyUSB0', { shared: true }))).toBe(true)
    expect(isShared(port('/dev/ttyUSB0', { shared: false }))).toBe(false)
    expect(supportsSharing([old])).toBe(false)
    expect(supportsSharing([port('/dev/ttyUSB0', { shared: false })])).toBe(true)
    expect(supportsSharing([])).toBe(false)
  })

  it('matches a port by id, alias, then a unique adapter id', () => {
    const ports = [port('/dev/ttyUSB0', { alias: 'bench', uid: '0403:6001:A' }), port('/dev/ttyUSB1', { uid: '0403:6001:B' })]
    expect(matchPort(ports, { id: '/dev/ttyUSB1' })?.id).toBe('/dev/ttyUSB1')
    expect(matchPort(ports, { id: 'bench' })?.id).toBe('/dev/ttyUSB0')
    expect(matchPort(ports, { id: '/dev/ttyUSB9', uid: '0403:6001:B' })?.id).toBe('/dev/ttyUSB1')
    expect(matchPort(ports, { id: '/dev/ttyUSB9', uid: '0403:6001' })).toBeUndefined()
    expect(matchPort(ports, { id: '/dev/ttyUSB9' })).toBeUndefined()
    expect(findObserved([{ id: '/dev/ttyUSB0', uid: '0403:6001:A' }], { uid: '0403:6001:A' })?.id).toBe('/dev/ttyUSB0')
    expect(findObserved([{ id: '/dev/ttyUSB0' }], { id: '/dev/ttyUSB0' })?.id).toBe('/dev/ttyUSB0')
    expect(findObserved([], { id: 'x' })).toBeUndefined()
  })

  it('hides a port by id or by its unique adapter id', () => {
    const ignored = [{ id: '/dev/ttyUSB0', uid: '0403:6001:A' }]
    expect(isIgnored(ignored, { id: '/dev/ttyUSB0' })).toBe(true)
    expect(isIgnored(ignored, { id: '/dev/ttyUSB9', uid: '0403:6001:A' })).toBe(true)
    expect(isIgnored(ignored, { id: '/dev/ttyUSB9', uid: '0403:6001:B' })).toBe(false)
    expect(isIgnored([], { id: '/dev/ttyUSB0' })).toBe(false)
  })

  it('keeps every shared port, drops an unshared one and keeps an unplugged one offline', () => {
    const first = applyPorts([], [port('/dev/ttyUSB0', { state: 'open' }), port('/dev/ttyUSB1')], at)
    expect(first.present.map(item => item.port.id)).toEqual(['/dev/ttyUSB0', '/dev/ttyUSB1'])
    expect(first.observed.every(item => item.since === at)).toBe(true)
    expect(first.gone).toEqual([])

    // Closed in nyaterm: listed as unshared, leaves the boards and the observed state.
    const closed = applyPorts(first.observed, [port('/dev/ttyUSB0', { state: 'open' }), port('/dev/ttyUSB1', { shared: false })], '2026-12-29T10:01:00.000Z')
    expect(closed.present.map(item => item.port.id)).toEqual(['/dev/ttyUSB0'])
    expect(closed.unshared.map(item => item.id)).toEqual(['/dev/ttyUSB1'])
    expect(closed.observed.map(item => item.id)).toEqual(['/dev/ttyUSB0'])
    expect(closed.gone).toEqual([])

    // Unplugged: leaves the listing but stays observed, as an offline board.
    const gone = applyPorts(closed.observed, [], '2026-12-29T10:02:00.000Z')
    expect(gone.present).toEqual([])
    expect(gone.gone.map(item => item.id)).toEqual(['/dev/ttyUSB0'])
    expect(gone.observed.map(item => item.id)).toEqual(['/dev/ttyUSB0'])
    expect(gone.gone[0].since).toBe(at)
    // A port that was closed on purpose does not stay as an offline board.
    expect(gone.observed.some(item => item.id === '/dev/ttyUSB1')).toBe(false)
  })

  it('follows a renamed port by its unique adapter id and keeps since', () => {
    const before = [{ id: '/dev/ttyUSB0', uid: '0403:6001:A', alias: 'bench', since: at }]
    const next = applyPorts(before, [port('/dev/ttyUSB2', { uid: '0403:6001:A', alias: 'bench', detail: 'FTDI' })], '2026-12-29T10:05:00.000Z')
    expect(next.present).toHaveLength(1)
    expect(next.present[0].port.id).toBe('/dev/ttyUSB2')
    expect(next.present[0].record).toMatchObject({ id: '/dev/ttyUSB2', uid: '0403:6001:A', alias: 'bench', detail: 'FTDI', since: at })
    expect(next.gone).toEqual([])
    expect(next.observed).toEqual([next.present[0].record])
  })

  it('does not follow a rename on a model-only id, and deduplicates records', () => {
    const before = [{ id: '/dev/ttyUSB0', uid: '0403:6001', since: at }, { id: '/dev/ttyUSB0', since: at }]
    const next = applyPorts(before, [port('/dev/ttyUSB1', { uid: '0403:6001' })], '2026-12-29T10:05:00.000Z')
    expect(next.present.map(item => item.port.id)).toEqual(['/dev/ttyUSB1'])
    expect(next.gone.map(item => item.id)).toEqual(['/dev/ttyUSB0'])
    expect(next.observed).toHaveLength(2)
  })
})
