export function encodeMessage(message: unknown): Buffer

export class FrameDecoder {
  push(chunk: Buffer): Array<Record<string, unknown>>
}
