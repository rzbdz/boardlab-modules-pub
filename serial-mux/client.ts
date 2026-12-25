/**
 * serial-mux, the serial console service: its protocol (length-prefixed JSON) over a daemon's Unix socket or any stream
 * that speaks it, and managing the daemons on this machine.
 */
import { execFile } from 'node:child_process'
import { connect, type Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { SerialConfig, SerialConfigResult } from 'boardlab'
import type { ConsoleHello, ConsoleSession } from 'boardlab-core/core/console.ts'

/** The protocol's own limit (serial-mux allows 16 MB): a console that printed a lot has a large history frame. */
const MAX_MSG_SIZE = 16 * 1024 * 1024
const DEFAULT_BAUD = 115200
/** Speeds a person most often needs for firmware consoles; a daemon that cannot use one reports it on verification. */
export const BAUD_PRESETS = [115200, 921600, 1500000, 3000000]

export interface MuxDaemon { alias: string, device: string | null, baud: number, pid: number, socket: string, usbPort: string | null }

export interface MuxBaudOptions {
  signal?: AbortSignal
  /** How long one protocol response may take (default 5000 ms). */
  timeoutMs?: number
  /** Attempts for the configuration message after a timeout or transient error (default 2). */
  attempts?: number
  /** How long to wait for the stream to close after abandoning it. */
  closeMs?: number
}

export function encodeMessage(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message), 'utf8')
  const header = Buffer.alloc(4)
  header.writeUInt32BE(body.length)
  return Buffer.concat([header, body])
}

/** Incremental decoder for the 4-byte big-endian framing. */
export class FrameDecoder {
  private buffer: Buffer = Buffer.alloc(0)
  /** Chunks of a frame still arriving, joined once it is whole (a large history comes in many pieces). */
  private pending: Buffer[] = []
  private pendingBytes = 0
  push(chunk: Buffer): Array<Record<string, unknown>> {
    if (this.buffer.length >= 4) {
      const need = 4 + this.buffer.readUInt32BE(0)
      if (this.buffer.length + this.pendingBytes + chunk.length < need) { this.pending.push(chunk); this.pendingBytes += chunk.length; return [] }
    }
    this.buffer = this.pending.length || this.buffer.length ? Buffer.concat([this.buffer, ...this.pending, chunk]) : chunk
    this.pending = []; this.pendingBytes = 0
    const messages: Array<Record<string, unknown>> = []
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

export class SerialMux {
  readonly home: string
  constructor(home = process.env.SERIAL_MUX_HOME ?? join(homedir(), '.serial-mux')) { this.home = home }

  socketPath(alias: string) { return join(this.home, 'sock', `${alias}.sock`) }

  /** Every saved daemon record, running or not. */
  records(): MuxDaemon[] {
    const dir = join(this.home, 'run')
    if (!existsSync(dir)) return []
    return readdirSync(dir).filter(name => name.endsWith('.json')).flatMap(name => {
      try {
        const record = JSON.parse(readFileSync(join(dir, name), 'utf8'))
        return [{ alias: record.alias, device: record.device ?? null, baud: Number(record.baud) || DEFAULT_BAUD, pid: record.pid, socket: record.socket, usbPort: record.usb_port ?? null }]
      } catch { return [] }
    })
  }

  /** Running daemons according to their run records. */
  daemons(): MuxDaemon[] {
    const dir = join(this.home, 'run')
    if (!existsSync(dir)) return []
    return readdirSync(dir).filter(name => name.endsWith('.json')).flatMap(name => {
      try {
        const record = JSON.parse(readFileSync(join(dir, name), 'utf8'))
        if (!existsSync(record.socket ?? '')) return []
        return [{ alias: record.alias, device: record.device ?? null, baud: Number(record.baud) || DEFAULT_BAUD, pid: record.pid, socket: record.socket, usbPort: record.usb_port ?? null }]
      } catch { return [] }
    })
  }

  /** A chip's serial configuration from the daemon or its saved record; reading changes nothing. */
  async config(alias: string, timeoutMs = 3000): Promise<SerialConfig> {
    const record = this.records().find(item => item.alias === alias)
    const unsupported = (reason: string, baud = record?.baud ?? DEFAULT_BAUD) => ({ supported: false, reason, baud, presets: BAUD_PRESETS })
    const path = this.socketPath(alias)
    if (!existsSync(path)) return unsupported(`serial-mux ${alias} 没有运行`)
    try {
      const config = await muxConfig(() => connect(path), alias, { timeoutMs })
      return config.supported ? { ...config, baud: config.baud || record?.baud || DEFAULT_BAUD } : unsupported(config.reason ?? `serial-mux ${alias} 不能配置波特率`, record?.baud ?? DEFAULT_BAUD)
    } catch (error) {
      return unsupported((error as Error).message)
    }
  }

  /**
   * Change a daemon's line speed in place: handshake, send set_baud, wait for the daemon's ack and verify it by a fresh
   * handshake. A failed change is rolled back to the previous speed when the daemon is still reachable. The daemon's
   * sessions and append-only logs are untouched: only its termios speed is reconfigured.
   */
  async setBaud(alias: string, baud: number, options: MuxBaudOptions = {}): Promise<SerialConfigResult> {
    const path = this.socketPath(alias)
    if (!existsSync(path)) throw new Error(`serial-mux ${alias} 没有运行`)
    return muxSetBaud(() => connect(path), alias, baud, options)
  }

  /** Non-interactive session: it never claims terminal-query ownership. `token` passes the daemon's input gate. */
  open(alias: string, options: { token?: string | null, timeoutMs?: number } = {}): Promise<ConsoleSession> {
    const path = this.socketPath(alias)
    if (!existsSync(path)) return Promise.reject(new Error(`serial-mux 没有运行 ${alias}`))
    return muxSession(connect(path), alias, options)
  }

  /**
   * Turn the daemon's input gate on with `token`, or off with null. A daemon whose handshake does not offer
   * `input-gate` would ignore the request and leave input open, so it is refused instead.
   */
  gate(alias: string, gate: { token: string, note: string } | null, timeoutMs = 5000): Promise<void> {
    const path = this.socketPath(alias)
    if (!existsSync(path)) return Promise.reject(new Error(`serial-mux 没有运行 ${alias}`))
    return new Promise((resolve, reject) => {
      const socket: Socket = connect(path)
      const decoder = new FrameDecoder()
      let done = false
      const finish = (error?: Error) => {
        if (done) return
        done = true
        clearTimeout(timer)
        socket.end()
        if (error) reject(error); else resolve()
      }
      const timer = setTimeout(() => finish(new Error(`serial-mux ${alias} 没有回应闸门请求`)), timeoutMs)
      socket.on('connect', () => socket.write(encodeMessage({ type: 'hello', interactive: false })))
      socket.on('error', error => finish(new Error(`serial-mux ${alias}：${error.message}`)))
      socket.on('close', () => finish(new Error(`serial-mux ${alias} 关闭了连接`)))
      socket.on('data', chunk => {
        let messages: Array<Record<string, unknown>>
        try { messages = decoder.push(chunk) } catch (error) { return finish(error as Error) }
        for (const message of messages) {
          if (message.type === 'hello_ack') {
            if (!(message.capabilities as string[] | undefined)?.includes('input-gate')) {
              // Without a gate input is open, which is what turning it off asks for.
              return finish(gate ? new Error(`serial-mux ${alias} 版本太旧，不支持输入闸门；升级 serial-mux 后重启这个守护进程`) : undefined)
            }
            socket.write(encodeMessage(gate ? { type: 'gate_set', token: gate.token, note: gate.note } : { type: 'gate_clear' }))
          } else if (message.type === 'gate_ack') {
            finish(message.enabled === !!gate ? undefined : new Error(`serial-mux ${alias} 的闸门没有${gate ? '打开' : '关闭'}`))
          } else if (message.type === 'error') finish(new Error(`serial-mux ${alias}：${message.message}`))
        }
      })
    })
  }
}

/** A serial-mux daemon's state for the serial line, as hello_ack reports it after `serial-state` was added. */
type MuxLineState = 'open' | 'waiting' | 'none'

/** The daemon's serial line state: the explicit field of a new daemon (a waiting daemon has no device), or null
 *  when the daemon is older and may be an SSH-only one with no device bound but still serving. */
function lineStateOf(ack: Record<string, unknown>): MuxLineState | null {
  const state = ack.serial_state
  return state === 'open' || state === 'waiting' || state === 'none' ? state : null
}

/** Why a serial-mux session is ending, in the client's own words (what the console shows as "串口断开：<reason>"). */
const lineLost = (name: string, message: Record<string, unknown>) => {
  if (message.serial_state === 'waiting' || message.waiting === true) {
    return `serial-mux ${name} 的串口在等 USB 设备回来${message.usb_port ? `（${message.usb_port}）` : ''}`
  }
  return `serial-mux ${name} 丢了串口${message.reason ? `：${message.reason}` : ''}`
}

/** A serial-mux session over a stream that speaks its protocol: the daemon's Unix socket, or a pipe to a daemon on
 *  another machine (`boardctrl dut pipe`). Closing the session ends the stream. A daemon that is waiting for its USB
 *  port (serial_state "waiting") is not a live console: opening it fails with that reason instead of handing back a
 *  session that can print nothing and take no input. */
export function muxSession(stream: Duplex, name: string, options: { token?: string | null, timeoutMs?: number } = {}): Promise<ConsoleSession> {
  const timeoutMs = options.timeoutMs ?? 5000
  return new Promise((resolve, reject) => {
    const decoder = new FrameDecoder()
    const outputs = new Set<(data: Buffer, at?: number) => void>()
    const closes: Array<(reason: string) => void> = []
    let hello: ConsoleHello | null = null
    let settled = false, closed = false
    const timer = setTimeout(() => fail(new Error(`serial-mux ${name} 握手超时`)), timeoutMs)
    const fail = (error: Error) => { if (!settled) { settled = true; clearTimeout(timer); stream.destroy(); reject(error) } }
    const end = (reason: string) => { if (closed) return; closed = true; closes.forEach(fn => fn(reason)) }
    stream.write(encodeMessage({ type: 'hello', interactive: false, ...(options.token ? { token: options.token } : {}) }))
    stream.on('error', error => { fail(new Error(`serial-mux ${name}：${error.message}`)); end(`serial-mux ${name}：${error.message}`) })
    // The reasons a session ends are what a person reads on the console ("串口断开：<reason>"): in the words of the
    // client's other messages, never a bare word of the protocol's.
    stream.on('close', () => { fail(new Error(`serial-mux ${name} 关闭了连接`)); end(`serial-mux ${name} 关闭了连接`) })
    stream.on('data', (chunk: Buffer) => {
      let messages: Array<Record<string, unknown>>
      try { messages = decoder.push(chunk) } catch (error) { stream.destroy(); return fail(error as Error) }
      for (const message of messages) {
        // serial-mux writes the time it read a line as `[YYYY-MM-DD HH:MM:SS] ` at the line's start (its day log,
        // and the history a session gets): the page is told that, so it draws the time without knowing this format.
        if (message.type === 'hello_ack') {
          hello = { alias: String(message.alias), device: (message.device as string) ?? null, baud: Number(message.baud), transport: String(message.transport), stamp: '^\\[\\d{4}-\\d\\d-\\d\\d (\\d\\d:\\d\\d:\\d\\d)\\] ?' }
          if (lineStateOf(message) === 'waiting' && String(message.transport ?? 'serial') === 'serial') {
            fail(new Error(lineLost(name, { serial_state: 'waiting', usb_port: message.usb_port })))
          }
        } else if (message.type === 'history' && hello && !settled) {
          settled = true
          clearTimeout(timer)
          const lines = (message.lines as string[]) ?? []
          // A daemon from serial-mux's read-time release (`ts` on output, `times` on history) hands each line the moment
          // its read loop got it (epoch seconds); an older daemon sends neither and the host times each line itself.
          const rawTimes = Array.isArray(message.times) ? message.times as unknown[] : []
          const historyAt = lines.map((_, index) => typeof rawTimes[index] === 'number' ? Math.round((rawTimes[index] as number) * 1000) : null)
          resolve({
            hello,
            history: lines,
            ...(rawTimes.length ? { historyAt } : {}),
            send: data => { stream.write(encodeMessage({ type: 'input', data: Buffer.from(data).toString('base64') })) },
            onOutput: listener => { outputs.add(listener); return () => { outputs.delete(listener) } },
            onClose: listener => { closes.push(listener) },
            close: () => { stream.end(); stream.destroy() },
          })
        } else if (message.type === 'output') {
          const data = Buffer.from(String(message.data), 'base64')
          const at = typeof message.ts === 'number' ? Math.round(message.ts * 1000) : undefined
          outputs.forEach(fn => fn(data, at))
        } else if (message.type === 'baud_ack' && hello && Number(message.baud) > 0) {
          // The daemon broadcasts a verified speed to every open session; an existing watch stays open and only its
          // reported speed follows, so a page that later reads the session's hello sees the real speed.
          hello.baud = Number(message.baud)
        } else if (message.type === 'error' && !settled) fail(new Error(`serial-mux ${name}：${message.message}`))
        else if (message.type === 'serial_lost') {
          const reason = lineLost(name, message)
          if (!settled) fail(new Error(reason))
          else end(reason)
        }
      }
    })
  })
}

/** Close a protocol stream after we are done with it, without waiting on a peer that stopped answering. */
function closeStream(stream: Duplex, closeMs = 1000): Promise<void> {
  return new Promise(resolve => {
    let done = false
    const finish = () => { if (done) return; done = true; clearTimeout(timer); resolve() }
    const timer = setTimeout(() => { try { stream.destroy() } catch {} finish() }, closeMs)
    stream.once('close', finish)
    stream.once('error', finish)
    try { stream.end(); stream.destroy() } catch { finish() }
  })
}

/** One handshake over a serial-mux stream: hello_ack and the history frame that follows it. */
function muxHandshake(stream: Duplex, name: string, options: { token?: string | null, timeoutMs?: number } = {}): Promise<{ alias: string, device: string | null, baud: number, transport: string }> {
  const timeoutMs = options.timeoutMs ?? 5000
  return new Promise((resolve, reject) => {
    const decoder = new FrameDecoder()
    let settled = false, ack: { alias: string, device: string | null, baud: number, transport: string } | null = null
    const timer = setTimeout(() => finish(new Error(`serial-mux ${name} 握手超时`)), timeoutMs)
    const onError = (error: Error) => finish(new Error(`serial-mux ${name}：${error.message}`))
    const onClose = () => finish(new Error(`serial-mux ${name} 关闭了连接`))
    const onData = (chunk: Buffer) => {
      let messages: Array<Record<string, unknown>>
      try { messages = decoder.push(chunk) } catch (error) { return finish(error as Error) }
      for (const message of messages) {
        if (message.type === 'hello_ack') {
          ack = { alias: String(message.alias), device: (message.device as string) ?? null, baud: Number(message.baud), transport: String(message.transport ?? 'serial') }
        } else if (message.type === 'history' && ack) {
          finish()
        } else if (message.type === 'error') finish(new Error(`serial-mux ${name}：${message.message}`))
      }
    }
    const finish = (error?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      stream.off('error', onError); stream.off('close', onClose); stream.off('data', onData)
      if (error) reject(error)
      else resolve(ack ?? { alias: name, device: null, baud: 0, transport: 'serial' })
    }
    stream.on('error', onError); stream.on('close', onClose); stream.on('data', onData)
    stream.write(encodeMessage({ type: 'hello', interactive: false, ...(options.token ? { token: options.token } : {}) }))
  })
}

/** Read a daemon's current line speed over a fresh stream: handshake only, changing nothing. */
export async function muxConfig(open: () => Duplex | Promise<Duplex>, name: string, options: { timeoutMs?: number } = {}): Promise<SerialConfig> {
  const timeoutMs = options.timeoutMs ?? 5000
  const stream = await open()
  try {
    const hello = await muxHandshake(stream, name, { timeoutMs })
    const baud = Number(hello.baud)
    if (!(baud > 0)) return { supported: false, reason: `serial-mux ${name} 没有报告当前波特率`, baud: 0, presets: BAUD_PRESETS }
    return { supported: true, reason: null, baud, presets: BAUD_PRESETS }
  } finally {
    await closeStream(stream, 1000)
  }
}

/**
 * Change a serial-mux daemon's line speed once, over fresh protocol streams. KISS: one set_baud request at a time,
 * bounded timeout, verified by reading the speed back over a fresh handshake; on any failure or mismatch, send the
 * previous speed back and verify that. Existing sessions and the append-only day log are never touched: the daemon
 * reconfigures its own serial port and briefly drops bytes at the old speed. `open` returns a new stream each time
 * (a Unix socket or a `boardctrl dut pipe` child). The returned `baud` is always the speed verified afterwards (the
 * new one on success, the restored previous one when a rollback succeeded).
 */
export async function muxSetBaud(open: () => Duplex | Promise<Duplex>, name: string, baud: number, options: MuxBaudOptions = {}): Promise<SerialConfigResult> {
  const timeoutMs = options.timeoutMs ?? 5000
  const attempts = Math.max(1, options.attempts ?? 2)
  const closeMs = options.closeMs ?? 1000
  const check = () => { if (options.signal?.aborted) throw new Error('已取消：串口波特率切换') }
  const withStream = async <T>(fn: (stream: Duplex) => Promise<T>): Promise<T> => {
    check()
    const stream = await open()
    try { return await fn(stream) } finally { await closeStream(stream, closeMs) }
  }
  /** Handshake on a fresh stream and return the speed the daemon reports. */
  const readSpeed = (): Promise<number> => withStream(async stream => {
    const hello = await muxHandshake(stream, name, { timeoutMs })
    return Number(hello.baud) || 0
  })
  /** Send one set_baud on its own stream and wait for the daemon's baud_ack (bounded retries on timeout). */
  const setSpeed = async (speed: number): Promise<void> => {
    let lastError: Error | null = null
    for (let attempt = 0; attempt < attempts; attempt++) {
      check()
      try {
        await withStream(async stream => {
          await muxHandshake(stream, name, { timeoutMs })
          await new Promise<void>((resolve, reject) => {
            const decoder = new FrameDecoder()
            let settled = false
            const finish = (error?: Error, got?: number) => {
              if (settled) return
              settled = true
              clearTimeout(timer)
              const listeners = stream.listeners('data') as Array<(chunk: Buffer) => void>
              for (const listener of listeners) stream.off('data', listener)
              if (error) reject(error)
              else if (got !== speed) reject(new Error(`serial-mux ${name} 回报 ${got ?? '未知'}，不是 ${speed}`))
              else resolve()
            }
            const timer = setTimeout(() => finish(new Error(`serial-mux ${name} 没有回应波特率切换`)), timeoutMs)
            stream.on('data', (chunk: Buffer) => {
              let messages: Array<Record<string, unknown>>
              try { messages = decoder.push(chunk) } catch (error) { return finish(error as Error) }
              for (const message of messages) {
                if (message.type === 'error') return finish(new Error(`serial-mux ${name}：${message.message}`))
                if (message.type === 'baud_ack') return finish(undefined, Number(message.baud))
              }
            })
            stream.write(encodeMessage({ type: 'set_baud', baud: speed }))
          })
        })
        return
      } catch (error) {
        lastError = error as Error
        check()
      }
    }
    throw lastError ?? new Error(`serial-mux ${name} 没有把波特率改成 ${speed}`)
  }
  const rollback = async (previous: number, why: string): Promise<SerialConfigResult> => {
    try {
      const now = await readSpeed().catch(() => 0)
      if (now !== previous) await setSpeed(previous)
      const back = await readSpeed()
      if (back === previous) return { board: name, die: 'die0', baud: previous, previous, verified: false, rolledBack: true, message: `切换失败，已回滚到 ${previous}：${why}` }
      return { board: name, die: 'die0', baud: back, previous, verified: false, rolledBack: false, message: `切换和回滚都失败（当前 ${back || '未知'} baud）：${why}` }
    } catch (error) {
      return { board: name, die: 'die0', baud: 0, previous, verified: false, rolledBack: false, message: `切换失败且回滚失败：${why}；${(error as Error).message}` }
    }
  }

  let previous = 0
  try {
    previous = await readSpeed()
  } catch (error) {
    throw new Error(`serial-mux ${name} 连不上：${(error as Error).message}`)
  }
  if (!previous) throw new Error(`serial-mux ${name} 没有报告当前波特率`)
  check()
  try {
    await setSpeed(baud)
    const got = await readSpeed()
    if (got === baud) return { board: name, die: 'die0', baud, previous, verified: true, rolledBack: false, message: `已切换到 ${baud}` }
    return await rollback(previous, `读回 ${got || '未知'}，不是 ${baud}`)
  } catch (error) {
    if (options.signal?.aborted) throw error
    return await rollback(previous, (error as Error).message)
  }
}

export type SerialMuxRunner = (args: string[]) => Promise<void>

/** Stop every serial-mux daemon, so a scan never trusts names or bindings made before it. */
export async function stopAll(mux: SerialMux, run: SerialMuxRunner = runSerialMux): Promise<string[]> {
  const aliases = mux.records().map(record => record.alias)
  for (const alias of aliases) await run(['stop', alias])
  return aliases
}

/** Stop a daemon and drop its saved mapping, so it leaves `serial-mux list`. */
export async function stopAlias(mux: SerialMux, alias: string, run: SerialMuxRunner = runSerialMux): Promise<void> {
  if (mux.records().some(record => record.alias === alias)) await run(['stop', alias])
}

/** (Re)start the daemon for an adapter under `alias`, stopping whichever daemon held the port or the name before. */
export async function startAlias(mux: SerialMux, adapter: { link: string, device: string, usbPath: string | null, usbInterface: string | null }, alias: string, baud = DEFAULT_BAUD, run: SerialMuxRunner = runSerialMux): Promise<string> {
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(alias)) throw new Error(`serial-mux 名字不合法：${alias}`)
  // serial-mux records the port as `usb-<port>` without the bus number, ending in the interface (`usb-2.3:1.1`).
  // Ports of a multi-port adapter share the USB port, so only the interface tells which one a daemon holds.
  const port = (adapter.usbInterface ?? adapter.usbPath)?.replace(/^\d+-/, '')
  for (const record of mux.records()) {
    const segments = record.usbPort?.split('/') ?? []
    const holdsPort = record.device === adapter.device || record.device === adapter.link
      || (!!port && (adapter.usbInterface ? segments.at(-1) === `usb-${port}` : segments.includes(`usb-${port}`)))
    if (record.alias === alias && holdsPort && mux.daemons().some(daemon => daemon.alias === alias)) return alias
    if (holdsPort || record.alias === alias) await run(['stop', record.alias])
  }
  await run(['start', '--alias', alias, '--baud', String(baud), adapter.link])
  for (let i = 0; i < 50 && !existsSync(mux.socketPath(alias)); i++) await new Promise(resolve => setTimeout(resolve, 100))
  if (!existsSync(mux.socketPath(alias))) throw new Error(`serial-mux ${alias} 启动后没有出现 socket`)
  return alias
}

function runSerialMux(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile('serial-mux', args, { timeout: 15000 }, (error, stdout, stderr) => error ? reject(new Error(`serial-mux ${args[0]} 失败：${`${stdout}${stderr}`.trim() || error.message}`)) : resolve())
  })
}
