import { describe, expect, it } from 'vitest'
import { encodeMessage, FrameDecoder } from './protocol.mjs'

describe('serial-mux framing', () => {
  it('decodes fragmented and concatenated frames', () => {
    const decoder = new FrameDecoder()
    const first = encodeMessage({ type: 'hello', text: '串口' })
    const second = encodeMessage({ type: 'history', lines: ['boot'] })
    expect(decoder.push(first.subarray(0, 3))).toEqual([])
    expect(decoder.push(Buffer.concat([first.subarray(3), second]))).toEqual([
      { type: 'hello', text: '串口' },
      { type: 'history', lines: ['boot'] },
    ])
  })

  it('rejects a frame beyond the protocol limit', () => {
    const header = Buffer.alloc(4)
    header.writeUInt32BE(16 * 1024 * 1024 + 1)
    expect(() => new FrameDecoder().push(header)).toThrow(/消息过大/)
  })
})
