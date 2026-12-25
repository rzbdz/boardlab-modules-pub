/**
 * Productized segmented memory dump, named snapshots, export (txt / zip) and compare (feedback #126 §9, #128/#129).
 *
 * A large dump over sysbus is slow and fragile: one stuck page (`Timed out after 5s waiting for sbbusy to go low`) can
 * hang OpenOCD unless it is split into small segments read one gdb connection at a time. This does:
 * - **segments** of `segmentBytes` (default 256) up to `maxBytes` (default 64 KiB, a hard cap);
 * - **stop on error**: a segment whose read fails with a real error (after benign `unsupported access size` noise is
 *   filtered out) or a timeout stops the whole dump; what was read so far is kept, with the error recorded;
 * - **no halting**: the dump reads memory only (`x/32wx`), and refuses to start when the target is not examined.
 *
 * Pure / testable: the actual gdb call is injected (`readSegment`), and the export/compare/zip helpers are pure string
 * and byte functions, so nothing here holds module state or touches ssh directly. Only `makeZip` needs `node:zlib`.
 */
import { logErrors, filterBenignLines } from './diagnose.ts'

export interface DumpSegment {
  /** Offset from the dump start address (bytes). */
  offset: number
  address: string
  /** Words read: `{ address, value }` where value is `0x…` as gdb printed it. */
  words: Array<{ address: string, value: string }>
  /** A closed segment carries the error it stopped on (a timeout / failed read); later segments are skipped. */
  error?: string
}

export interface DumpResult {
  ok: boolean
  debugger: string
  board: string | null
  start: number
  length: number
  segmentBytes: number
  width: number
  segments: DumpSegment[]
  /** Benign `unsupported access size` lines were filtered out of gdb's replies. */
  filteredBenign: number
  /** Where it stopped: the error line (first real error / timeout) or `null` when complete. */
  error: string | null
  stoppedAt: string | null
  bytesRead: number
  at: string
  /** Settings in effect (scenario / topology / monitors), for the export footer and compare metadata. */
  meta: Record<string, unknown>
}

export const DEFAULT_SEGMENT_BYTES = 256
export const MAX_DUMP_BYTES = 64 * 1024
export const DEFAULT_DUMP_WIDTH = 4

const hex = (value: number) => `0x${(value >>> 0).toString(16)}`

/** `0x1000` / `4096` → number; null when not a non-negative integer address or length. */
export function parseAddress(text: string | number): number | null {
  if (typeof text === 'number') return Number.isInteger(text) && text >= 0 ? text : null
  const trimmed = text.trim()
  if (/^0x[0-9a-f]+$/i.test(trimmed)) return Number.parseInt(trimmed.slice(2), 16)
  if (/^\d+$/.test(trimmed)) return Number(trimmed)
  return null
}

/**
 * The gdb command for one segment: `x/<words>wx <address>` reads 32-bit words as hex, no probe retries. `width` is
 * fixed to 4 bytes unless configured; the address is hex.
 */
export function segmentCommand(address: number, bytes: number, width = DEFAULT_DUMP_WIDTH): string {
  const words = Math.max(1, Math.floor(bytes / width))
  const size = width === 1 ? 'bx' : width === 2 ? 'hx' : width === 8 ? 'gx' : 'wx'
  return `x/${words}${size} ${hex(address)}`
}

/** Parse gdb's `x/Nwx` answer into `{ address, value }` pairs, dropping benign `unsupported access size` lines. */
export function parseWords(reply: string, startAddress: number, bytes: number, width = DEFAULT_DUMP_WIDTH): { words: Array<{ address: number, value: string }>, error?: string, benign: number } {
  const lines = reply.split('\n').map(line => line.trim()).filter(Boolean)
  const benign = lines.filter(line => /unsupported access size/i.test(line)).length
  const clean = filterBenignLines(reply)
  const words: Array<{ address: number, value: string }> = []
  let cursor = startAddress
  const wordCount = Math.max(1, Math.floor(bytes / width))
  for (const line of clean.split('\n')) {
    const trimmed = line.trim()
    // gdb prints `0x100: 0x00000001 0x00000002 …` for `x/Nwx` (or one address per line on some builds): the first
    // value belongs to the printed address and the rest follow at the word width.
    const pair = /^(0x[0-9a-f]+)\s*:\s*(.+)$/i.exec(trimmed)
    if (pair) {
      let address = parseAddress(pair[1]!)
      for (const token of pair[2]!.trim().split(/\s+/)) {
        if (address === null || !/^0x[0-9a-f]+$/i.test(token)) break
        if (address >= startAddress && address < startAddress + wordCount * width && words.every(word => word.address !== address)) {
          words.push({ address, value: token.toLowerCase() })
        }
        address += width
      }
      continue
    }
    // A bare value line after the command echo (some gdb builds print `0x00000000` only): accept in order.
    const bare = /^\$\d+\s*=\s*(0x[0-9a-f]+)$/i.exec(trimmed)
    if (bare && words.length < wordCount) {
      words.push({ address: cursor, value: bare[1]!.toLowerCase() })
      cursor += width
    }
  }
  // A reply with a real error (timeout / failed read / E0E) stops the dump at once.
  const errors = logErrors(clean)
  if (errors.length) return { words, error: errors[0], benign }
  if (!words.length && clean.trim()) return { words, error: clean.trim().split('\n').at(-1)?.slice(0, 200), benign }
  return { words: words.slice(0, wordCount), benign }
}

export interface DumpOptions {
  start: number
  length: number
  segmentBytes?: number
  width?: number
  /** Hard cap; the length asked is clamped to it and `clamped` says so. */
  maxBytes?: number
  /** One gdb segment read: `(gdbCommand) => gdb's output`. A thrown error stops the dump. */
  readSegment: (command: string) => Promise<string>
  debugger?: string
  board?: string | null
  meta?: Record<string, unknown>
}

export interface DumpOutcome extends DumpResult {
  /** Whether the length asked was clamped to `maxBytes`. */
  clamped?: boolean
}

/**
 * Run the segmented dump. Each segment is one `readSegment` call; the first real error (or thrown failure) stops the
 * loop and its message becomes `error`; segments that were not read are simply absent (`stoppedAt` says where).
 */
export async function segmentedDump(options: DumpOptions): Promise<DumpOutcome> {
  const width = options.width && options.width > 0 ? Math.floor(options.width) : DEFAULT_DUMP_WIDTH
  if (![1, 2, 4, 8].includes(width)) throw new Error(`width 只能是 1/2/4/8，收到 ${width}`)
  const maxBytes = Math.max(1, Math.min(options.maxBytes ?? MAX_DUMP_BYTES, MAX_DUMP_BYTES))
  const asked = Math.max(0, Math.floor(options.length))
  if (!Number.isInteger(options.start) || options.start < 0) throw new Error(`起始地址无效：${String(options.start)}`)
  const length = Math.min(asked, maxBytes)
  const clamped = asked > length
  const segmentBytes = Math.max(width, Math.floor(options.segmentBytes ?? DEFAULT_SEGMENT_BYTES))
  // Align segment size to the word width so every segment covers whole words.
  const step = Math.max(width, Math.floor(segmentBytes / width) * width)
  const segments: DumpSegment[] = []
  let error: string | null = null
  let stoppedAt: number | null = null
  let bytesRead = 0
  let filteredBenign = 0
  const at = new Date().toISOString()
  for (let offset = 0; offset < length; offset += step) {
    const bytes = Math.min(step, length - offset)
    const address = options.start + offset
    const command = segmentCommand(address, bytes, width)
    let reply: string
    try {
      reply = await options.readSegment(command)
    } catch (caught) {
      error = `读取 ${hex(address)}（${bytes} 字节）失败：${(caught as Error).message}`
      stoppedAt = address
      segments.push({ offset, address: hex(address), words: [], error })
      break
    }
    const parsed = parseWords(reply, address, bytes, width)
    filteredBenign += parsed.benign
    if (parsed.error) {
      error = `${hex(address)} 段读失败：${parsed.error}`
      stoppedAt = address
      segments.push({ offset, address: hex(address), words: parsed.words.map(word => ({ address: hex(word.address), value: word.value })), error })
      bytesRead += parsed.words.length * width
      break
    }
    segments.push({ offset, address: hex(address), words: parsed.words.map(word => ({ address: hex(word.address), value: word.value })) })
    bytesRead += parsed.words.length * width
  }
  return {
    ok: error === null, debugger: options.debugger ?? '', board: options.board ?? null,
    start: options.start, length, segmentBytes: step, width, segments, filteredBenign,
    error, stoppedAt: stoppedAt === null ? null : hex(stoppedAt), bytesRead, at,
    meta: options.meta ?? {}, ...(clamped ? { clamped: true } : {}),
  }
}

/** A flat `address value` table of every word read (segments concatenated, errors skipped). */
export function dumpWords(result: Pick<DumpResult, 'segments'>): Array<{ address: string, value: string }> {
  return result.segments.flatMap(segment => segment.words)
}

/** The dump as a plain text table with a metadata header: for the page, the CLI `--out`, and diffing. */
export function dumpToText(result: DumpResult): string {
  const lines = [
    `# boardlab jtag dump ${result.debugger}${result.board ? ` @ ${result.board}` : ''}`,
    `# at ${result.at}  start ${hex(result.start)}  length ${result.length}  segment ${result.segmentBytes}  width ${result.width}`,
    ...(result.error ? [`# stopped: ${result.error}`] : []),
    ...Object.entries(result.meta).filter(([, value]) => value !== null && value !== undefined && value !== '').map(([key, value]) => `# ${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`),
    '#',
    '# address          value',
  ]
  for (const segment of result.segments) {
    for (const word of segment.words) lines.push(`${word.address.padEnd(18)} ${word.value}`)
    if (segment.error) lines.push(`# ${segment.address}: ${segment.error}`)
  }
  return lines.join('\n') + '\n'
}

/** Parse a dump back from its text (header `# start 0x…`, `address value` lines) — for compare of two exports. */
export function dumpFromText(text: string): Array<{ address: string, value: string }> {
  const words: Array<{ address: string, value: string }> = []
  const seen = new Set<string>()
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const found = /^(0x[0-9a-f]+)\s+0x[0-9a-f]+$/i.exec(trimmed)
    if (!found) continue
    const address = found[1]!.toLowerCase()
    if (seen.has(address)) continue
    seen.add(address)
    words.push({ address, value: trimmed.split(/\s+/)[1]!.toLowerCase() })
  }
  return words.sort((a, b) => Number.parseInt(a.address, 16) - Number.parseInt(b.address, 16))
}

export interface DumpDiff {
  a: string
  b: string
  /** Words only in one side (address, a's value, b's value). */
  changed: Array<{ address: string, a: string | null, b: string | null }>
  same: number
  onlyA: number
  onlyB: number
}

/** Compare two dumps (or any address→value tables, e.g. register snapshots): changed addresses with both values. */
export function diffWords(a: Array<{ address: string, value: string }>, b: Array<{ address: string, value: string }>): DumpDiff {
  const mapA = new Map(a.map(item => [item.address.toLowerCase(), item.value.toLowerCase()]))
  const mapB = new Map(b.map(item => [item.address.toLowerCase(), item.value.toLowerCase()]))
  const addresses = [...new Set([...mapA.keys(), ...mapB.keys()])].sort((x, y) => Number.parseInt(x, 16) - Number.parseInt(y, 16))
  const changed: DumpDiff['changed'] = []
  let same = 0
  let onlyA = 0
  let onlyB = 0
  for (const address of addresses) {
    const va = mapA.get(address), vb = mapB.get(address)
    if (va === undefined) { onlyB++; changed.push({ address, a: null, b: vb! }); continue }
    if (vb === undefined) { onlyA++; changed.push({ address, a: va, b: null }); continue }
    if (va === vb) same++
    else changed.push({ address, a: va, b: vb })
  }
  return { a: '', b: '', changed, same, onlyA, onlyB }
}

/** Compare two named snapshots of a debugger: register snapshots compare labels; dumps compare addresses. */
export function compareSnapshots(a: { name: string, kind: 'registers' | 'dump', data: Record<string, unknown> }, b: { name: string, kind: 'registers' | 'dump', data: Record<string, unknown> }): DumpDiff & { kind: 'registers' | 'dump' | 'mixed' } {
  const toWords = (kind: 'registers' | 'dump', data: Record<string, unknown>) => {
    if (kind === 'registers') {
      return Object.entries(data).filter(([, value]) => typeof value === 'string').map(([label, value]) => ({ address: label, value: value as string }))
    }
    const segments = Array.isArray(data.segments) ? data.segments as DumpSegment[] : []
    return dumpWords({ segments })
  }
  const kind = a.kind === b.kind ? a.kind : 'mixed' as const
  const diff = diffWords(toWords(a.kind, a.data), toWords(b.kind, b.data))
  // Registers are labels, not addresses: sort them by label instead of by numeric address.
  if (a.kind === 'registers' || b.kind === 'registers') diff.changed.sort((x, y) => x.address.localeCompare(y.address))
  return { ...diff, a: a.name, b: b.name, kind }
}

// ---- ZIP export (store only, no compression: CRC32 + local headers + central directory) ----

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

/** CRC-32 of bytes (IEEE 802.3, as ZIP requires). */
export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

const encodeUtf8 = (text: string) => new TextEncoder().encode(text)
const u16 = (value: number) => [value & 0xff, (value >>> 8) & 0xff]
const u32 = (value: number) => [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff]

/** Build a ZIP archive (stored, uncompressed) from named text entries: a minimal export for dumps and logs. */
export function makeZip(entries: Array<{ name: string, text: string }>): Uint8Array {
  const locals: number[] = []
  const centrals: number[] = []
  let offset = 0
  for (const entry of entries) {
    const name = encodeUtf8(entry.name)
    const data = encodeUtf8(entry.text)
    const crc = crc32(data)
    const local = [
      ...u32(0x04034b50), ...u16(20), ...u16(0), ...u16(0), ...u16(0), ...u16(0),
      ...u32(crc), ...u32(data.length), ...u32(data.length), ...u16(name.length), ...u16(0),
      ...name, ...data,
    ]
    locals.push(...local)
    const central = [
      ...u32(0x02014b50), ...u16(20), ...u16(20), ...u16(0), ...u16(0), ...u16(0), ...u16(0),
      ...u32(crc), ...u32(data.length), ...u32(data.length), ...u16(name.length), ...u16(0), ...u16(0),
      ...u16(0), ...u16(0), ...u32(0), ...u32(offset), ...name,
    ]
    centrals.push(...central)
    offset += local.length
  }
  const end = [
    ...u32(0x06054b50), ...u16(0), ...u16(0), ...u16(entries.length), ...u16(entries.length),
    ...u32(centrals.length), ...u32(offset), ...u16(0),
  ]
  return Uint8Array.from([...locals, ...centrals, ...end])
}

/** The entries of one exported zip: dump text, summary JSON and the name/metadata. */
export function dumpZipEntries(snap: { name: string, debugger: string, board?: string | null, createdAt?: string, meta?: Record<string, unknown>, data: Record<string, unknown> }): Array<{ name: string, text: string }> {
  const segments = Array.isArray(snap.data.segments) ? snap.data.segments as DumpSegment[] : []
  const result: DumpResult = {
    ok: snap.data.error === null || snap.data.error === undefined,
    debugger: snap.debugger, board: snap.board ?? null,
    start: typeof snap.data.start === 'number' ? snap.data.start : 0,
    length: typeof snap.data.length === 'number' ? snap.data.length : 0,
    segmentBytes: typeof snap.data.segmentBytes === 'number' ? snap.data.segmentBytes : DEFAULT_SEGMENT_BYTES,
    width: typeof snap.data.width === 'number' ? snap.data.width : DEFAULT_DUMP_WIDTH,
    segments, filteredBenign: typeof snap.data.filteredBenign === 'number' ? snap.data.filteredBenign : 0,
    error: typeof snap.data.error === 'string' ? snap.data.error : null,
    stoppedAt: typeof snap.data.stoppedAt === 'string' ? snap.data.stoppedAt : null,
    bytesRead: typeof snap.data.bytesRead === 'number' ? snap.data.bytesRead : 0,
    at: typeof snap.data.at === 'string' ? snap.data.at : (snap.createdAt ?? ''),
    meta: snap.meta ?? {},
  }
  const summary = {
    name: snap.name, debugger: snap.debugger, board: snap.board ?? null, createdAt: snap.createdAt ?? '',
    start: hex(result.start), length: result.length, bytesRead: result.bytesRead, segments: result.segments.length,
    words: dumpWords(result).length, filteredBenign: result.filteredBenign, error: result.error, meta: result.meta,
  }
  return [
    { name: `${snap.name}.txt`, text: dumpToText(result) },
    { name: `${snap.name}.json`, text: JSON.stringify(summary, null, 2) + '\n' },
  ]
}

/** A snapshot as a plain text table (`--format text` / `.txt`): registers are `label value`, dumps are dumpToText. */
export function snapshotText(snap: { name: string, debugger: string, kind: 'registers' | 'dump', createdAt?: string, meta?: Record<string, unknown>, data: Record<string, unknown> }): string {
  if (snap.kind === 'dump') return dumpToText({
    ok: snap.data.error === null || snap.data.error === undefined,
    debugger: snap.debugger, board: null,
    start: typeof snap.data.start === 'number' ? snap.data.start : 0,
    length: typeof snap.data.length === 'number' ? snap.data.length : 0,
    segmentBytes: typeof snap.data.segmentBytes === 'number' ? snap.data.segmentBytes : DEFAULT_SEGMENT_BYTES,
    width: typeof snap.data.width === 'number' ? snap.data.width : DEFAULT_DUMP_WIDTH,
    segments: Array.isArray(snap.data.segments) ? snap.data.segments as DumpSegment[] : [],
    filteredBenign: 0, error: typeof snap.data.error === 'string' ? snap.data.error : null, stoppedAt: null,
    bytesRead: typeof snap.data.bytesRead === 'number' ? snap.data.bytesRead : 0,
    at: snap.createdAt ?? '', meta: snap.meta ?? {},
  })
  const lines = [`# boardlab jtag registers ${snap.debugger}  ${snap.name}  at ${snap.createdAt ?? ''}`]
  for (const [label, value] of Object.entries(snap.data)) if (typeof value === 'string') lines.push(`${label.padEnd(16)} ${value}`)
  return lines.join('\n') + '\n'
}
