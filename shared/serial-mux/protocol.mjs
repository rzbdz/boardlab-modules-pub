const MAX_MSG_SIZE = 16 * 1024 * 1024

export function encodeMessage(message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8')
  const header = Buffer.alloc(4)
  header.writeUInt32BE(body.length)
  return Buffer.concat([header, body])
}

export class FrameDecoder {
  buffer = Buffer.alloc(0)
  pending = []
  pendingBytes = 0

  push(chunk) {
    if (this.buffer.length >= 4) {
      const need = 4 + this.buffer.readUInt32BE(0)
      if (this.buffer.length + this.pendingBytes + chunk.length < need) {
        this.pending.push(chunk)
        this.pendingBytes += chunk.length
        return []
      }
    }
    this.buffer = this.pending.length || this.buffer.length ? Buffer.concat([this.buffer, ...this.pending, chunk]) : chunk
    this.pending = []
    this.pendingBytes = 0
    const messages = []
    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32BE(0)
      if (length > MAX_MSG_SIZE) throw new Error(`serial-mux 消息过大：${length}`)
      if (this.buffer.length < 4 + length) break
      messages.push(JSON.parse(this.buffer.subarray(4, 4 + length).toString('utf8')))
      this.buffer = this.buffer.subarray(4 + length)
    }
    return messages
  }
}
