import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { join } from 'node:path'
import { encodeMessage, FrameDecoder, muxSetBaud, SerialMux } from './client.ts'
import { dir, useTempDir } from '../test/bench.ts'

useTempDir()

describe('serial-mux protocol', () => {
  let server: Server
  afterEach(() => new Promise<void>(resolve => server ? server.close(() => resolve()) : resolve()))

  it('takes a history larger than a megabyte, in many pieces, and frames split anywhere', () => {
    // A console that printed a lot (a firmware log) has a history frame of a megabyte or more; serial-mux allows 16.
    const lines = Array.from({ length: 16_000 }, (_, i) => `[2026-11-19 21:08:19] InstallProtocolInterface: ${i} ${'x'.repeat(60)}`)
    const frames = Buffer.concat([encodeMessage({ type: 'hello_ack', alias: 's3' }), encodeMessage({ type: 'history', lines }), encodeMessage({ type: 'output', data: 'b2s=' })])
    expect(frames.length).toBeGreaterThan(1024 * 1024)
    const decoder = new FrameDecoder(), got: Array<Record<string, unknown>> = []
    for (let at = 0; at < frames.length; at += 65_536) got.push(...decoder.push(frames.subarray(at, at + 65_536)))
    expect(got.map(m => m.type)).toEqual(['hello_ack', 'history', 'output'])
    expect((got[1]!.lines as string[]).length).toBe(16_000)
    // Split at every awkward place: inside a header, right after one, one byte at a time.
    const one = new FrameDecoder(), small: string[] = []
    const two = Buffer.concat([encodeMessage({ type: 'a' }), encodeMessage({ type: 'b' })])
    for (let at = 0; at < two.length; at++) small.push(...one.push(two.subarray(at, at + 1)).map(m => String(m.type)))
    expect(small).toEqual(['a', 'b'])
  })

  it('handshakes, replays history, streams output and sends base64 input', async () => {
    const home = join(dir, 'mux')
    mkdirSync(join(home, 'sock'), { recursive: true })
    const received: unknown[] = []
    server = createServer(socket => {
      const decoder = new FrameDecoder()
      socket.on('data', chunk => {
        for (const message of decoder.push(chunk)) {
          received.push(message)
          if (message.type === 'hello') {
            const ack = encodeMessage({ type: 'hello_ack', alias: 'com260', device: '/dev/ttyUSB1', baud: 115200, transport: 'serial', terminal_owner: false })
            const history = encodeMessage({ type: 'history', lines: ['[2026-10-28 10:00:00] login:'], times: [1793160000.25] })
            // Split frames across writes to exercise the decoder.
            const both = Buffer.concat([ack, history])
            socket.write(both.subarray(0, 7)); socket.write(both.subarray(7))
          }
          if (message.type === 'input') socket.write(encodeMessage({ type: 'output', data: Buffer.from('echo:' + Buffer.from(String(message.data), 'base64')).toString('base64'), ts: 1793160001.5 }))
        }
      })
    })
    await new Promise<void>(resolve => server.listen(join(home, 'sock', 'com260.sock'), resolve))
    const session = await new SerialMux(home).open('com260')
    // The page is told how serial-mux stamps the time it read a line, so it can draw it without knowing this format.
    expect(session.hello).toEqual({ alias: 'com260', device: '/dev/ttyUSB1', baud: 115200, transport: 'serial', stamp: '^\\[\\d{4}-\\d\\d-\\d\\d (\\d\\d:\\d\\d:\\d\\d)\\] ?' })
    expect(session.history).toEqual(['[2026-10-28 10:00:00] login:'])
    // A daemon that reports when its read loop got each line and each output hands those times on, in milliseconds.
    expect(session.historyAt).toEqual([1793160000250])
    const output = new Promise<{ text: string, at?: number }>(resolve => session.onOutput((data, at) => resolve({ text: data.toString(), at })))
    session.send('ls\n')
    expect(await output).toEqual({ text: 'echo:ls\n', at: 1793160001500 })
    expect(received[0]).toEqual({ type: 'hello', interactive: false })
    session.close()
  })

  it('ends a session with reasons a person reads, in Chinese, when the port is lost or the daemon goes', async () => {
    const home = join(dir, 'mux')
    mkdirSync(join(home, 'sock'), { recursive: true })
    const sockets: Socket[] = []
    server = createServer(socket => {
      sockets.push(socket)
      const decoder = new FrameDecoder()
      socket.on('data', chunk => {
        for (const message of decoder.push(chunk)) {
          if (message.type === 'hello') socket.write(Buffer.concat([encodeMessage({ type: 'hello_ack', alias: 'com260', device: '/dev/ttyUSB1', baud: 115200, transport: 'serial' }), encodeMessage({ type: 'history', lines: [] })]))
        }
      })
    })
    await new Promise<void>(resolve => server.listen(join(home, 'sock', 'com260.sock'), resolve))
    const reasons: string[] = []
    const lost = await new SerialMux(home).open('com260')
    const ended = new Promise<void>(resolve => lost.onClose(reason => { reasons.push(reason); resolve() }))
    sockets[0]!.write(encodeMessage({ type: 'serial_lost', reason: 'device unplugged' }))
    await ended
    lost.close()
    const gone = await new SerialMux(home).open('com260')
    const closed = new Promise<void>(resolve => gone.onClose(reason => { reasons.push(reason); resolve() }))
    sockets[1]!.destroy()
    await closed
    expect(reasons).toEqual(['serial-mux com260 丢了串口：device unplugged', 'serial-mux com260 关闭了连接'])
  })

  it('refuses to open a daemon whose serial line is waiting for its USB port, and names it a lost line', async () => {
    // A daemon waiting for an unplugged USB-UART (serial_state waiting) keeps its socket: a watcher reconnecting at
    // once must not be handed a live session that can print nothing. It fails with the words the page shows.
    const home = join(dir, 'mux')
    mkdirSync(join(home, 'sock'), { recursive: true })
    let reply: Record<string, unknown> = { type: 'hello_ack', alias: 'com260', device: null, baud: 115200, transport: 'serial', serial_state: 'waiting', usb_port: 'p1', capabilities: ['serial-state'] }
    server = createServer(socket => {
      const decoder = new FrameDecoder()
      socket.on('data', chunk => {
        for (const message of decoder.push(chunk)) {
          if (message.type === 'hello') socket.write(Buffer.concat([encodeMessage(reply), encodeMessage({ type: 'history', lines: [] })]))
        }
      })
    })
    await new Promise<void>(resolve => server.listen(join(home, 'sock', 'com260.sock'), resolve))
    await expect(new SerialMux(home).open('com260')).rejects.toThrow(/serial-mux com260 的串口在等 USB 设备回来（p1）/)
    // An older daemon without serial-state whose device is null is not assumed waiting (it may be an SSH-only daemon).
    reply = { type: 'hello_ack', alias: 'com260', device: null, baud: 115200, transport: 'serial' }
    const old = await new SerialMux(home).open('com260')
    old.close()
  })
})

describe('serial-mux input gate', () => {
  let server: Server
  afterEach(() => new Promise<void>(resolve => server ? server.close(() => resolve()) : resolve()))

  /** A daemon that answers the handshake, offering the gate or not, and records what it was sent. */
  async function daemon(capabilities: string[] | undefined) {
    const home = join(dir, 'mux')
    mkdirSync(join(home, 'sock'), { recursive: true })
    const received: Array<Record<string, unknown>> = []
    server = createServer(socket => {
      const decoder = new FrameDecoder()
      socket.on('data', chunk => {
        for (const message of decoder.push(chunk)) {
          received.push(message)
          if (message.type === 'hello') {
            socket.write(encodeMessage({ type: 'hello_ack', alias: 'com260', device: '/dev/ttyUSB1', baud: 115200, transport: 'serial', ...(capabilities ? { capabilities } : {}) }))
            socket.write(encodeMessage({ type: 'history', lines: [] }))
          }
          if (message.type === 'gate_set') socket.write(encodeMessage({ type: 'gate_ack', enabled: true, note: message.note }))
          if (message.type === 'gate_clear') socket.write(encodeMessage({ type: 'gate_ack', enabled: false, note: null }))
        }
      })
    })
    await new Promise<void>(resolve => server.listen(join(home, 'sock', 'com260.sock'), resolve))
    return { mux: new SerialMux(home), received }
  }

  it('sets and clears the gate, and presents the token when opening a session', async () => {
    const { mux, received } = await daemon(['input-gate'])
    await mux.gate('com260', { token: 't0k', note: 'user:dana 正在使用 com260（调试）' })
    await mux.gate('com260', null)
    const session = await mux.open('com260', { token: 't0k' })
    session.close()
    expect(received.filter(message => message.type !== 'hello')).toEqual([
      { type: 'gate_set', token: 't0k', note: 'user:dana 正在使用 com260（调试）' },
      { type: 'gate_clear' },
    ])
    expect(received.filter(message => message.type === 'hello').at(-1)).toEqual({ type: 'hello', interactive: false, token: 't0k' })
  })

  it('refuses to gate through an older serial-mux, which would leave input open', async () => {
    const { mux, received } = await daemon(undefined)
    await expect(mux.gate('com260', { token: 't0k', note: 'x' })).rejects.toThrow(/版本太旧，不支持输入闸门/)
    // Turning the gate off needs nothing from a daemon that has none.
    await mux.gate('com260', null)
    expect(received.map(message => message.type)).toEqual(['hello', 'hello'])
  })
})


describe('serial-mux baud switching', () => {
  let server: Server
  const sockets: Socket[] = []
  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.destroy()
    await new Promise<void>(resolve => server ? server.close(() => resolve()) : resolve())
  })

  /** A daemon that keeps one baud, broadcasts baud_ack to every open session, and can be told to fail a speed. */
  async function daemon(options: { baud?: number, fail?: (baud: number) => 'error' | 'wrong-ack' | 'no-ack' | 'mismatch-readback' | null, history?: string[] } = {}) {
    const home = join(dir, 'mux')
    mkdirSync(join(home, 'sock'), { recursive: true })
    const state = { baud: options.baud ?? 115200, opens: 0, setCalls: [] as number[], received: [] as Array<Record<string, unknown>>, writes: 0 }
    const live = new Set<Socket>()
    server = createServer(socket => {
      live.add(socket); sockets.push(socket)
      let helloSeen = false
      const decoder = new FrameDecoder()
      socket.on('close', () => live.delete(socket))
      socket.on('data', chunk => {
        for (const message of decoder.push(chunk)) {
          state.received.push(message)
          if (message.type === 'hello') {
            state.opens++
            helloSeen = true
            socket.write(encodeMessage({ type: 'hello_ack', alias: 'com260', device: '/dev/ttyUSB1', baud: state.baud, transport: 'serial' }))
            socket.write(encodeMessage({ type: 'history', lines: options.history ?? [] }))
          } else if (message.type === 'input' && helloSeen) {
            state.writes++
            for (const peer of live) peer.write(encodeMessage({ type: 'output', data: Buffer.from('echo:' + Buffer.from(String(message.data), 'base64')).toString('base64') }))
          } else if (message.type === 'set_baud') {
            const baud = Number(message.baud)
            state.setCalls.push(baud)
            const mode = options.fail?.(baud) ?? null
            if (mode === 'error') socket.write(encodeMessage({ type: 'error', message: 'No serial device bound' }))
            else if (mode === 'no-ack') { /* leave the client to time out */ }
            else if (mode === 'wrong-ack') socket.write(encodeMessage({ type: 'baud_ack', baud: 9600 }))
            else if (mode === 'mismatch-readback') { /* the daemon pretends the ack happened but the port keeps its old speed */ socket.write(encodeMessage({ type: 'baud_ack', baud })) }
            else { state.baud = baud; for (const peer of live) peer.write(encodeMessage({ type: 'baud_ack', baud })) }
          }
        }
      })
    })
    await new Promise<void>(resolve => server.listen(join(home, 'sock', 'com260.sock'), resolve))
    return { mux: new SerialMux(home), state, home }
  }

  it('changes the daemon speed, verifies it by a fresh handshake, and keeps an open session and its output', async () => {
    const { mux, state } = await daemon({ history: ['old'] })
    const session = await mux.open('com260')
    const seen: string[] = []
    session.onOutput(data => seen.push(data.toString()))
    const result = await mux.setBaud('com260', 921600)
    expect(result).toMatchObject({ baud: 921600, previous: 115200, verified: true, rolledBack: false })
    expect(state.baud).toBe(921600)
    expect(state.setCalls).toEqual([921600])
    // Existing session is still alive and sees the broadcast: its hello follows the verified speed and input still works.
    expect(session.hello.baud).toBe(921600)
    session.send('ls\n')
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(seen.join('')).toContain('echo:ls')
    expect((await mux.config('com260')).baud).toBe(921600)
    session.close()
  })

  it('rolls back to the previous speed when the daemon refuses or acknowledges the wrong speed', async () => {
    const refusal = await daemon({ fail: baud => baud === 921600 ? 'error' : null })
    const rolled = await refusal.mux.setBaud('com260', 921600, { attempts: 1 })
    expect(rolled).toMatchObject({ verified: false, rolledBack: true, baud: 115200, previous: 115200 })
    expect(refusal.state.baud).toBe(115200)
    await new Promise<void>(resolve => server.close(() => resolve()))

    const wrong = await daemon({ fail: baud => baud === 921600 ? 'wrong-ack' : null })
    const back = await wrong.mux.setBaud('com260', 921600, { attempts: 1 })
    expect(back).toMatchObject({ verified: false, rolledBack: true, baud: 115200 })
    expect(wrong.state.baud).toBe(115200)
  })

  it('rolls back when a readback disagrees with the requested speed', async () => {
    const { mux, state } = await daemon({ fail: baud => baud === 921600 ? 'mismatch-readback' : null })
    const result = await mux.setBaud('com260', 921600, { attempts: 1 })
    expect(result).toMatchObject({ verified: false, rolledBack: true, baud: 115200, previous: 115200 })
    expect(state.baud).toBe(115200)
  })

  it('times out a silent daemon and rolls back without hanging', async () => {
    const { mux, state } = await daemon({ fail: baud => baud === 921600 ? 'no-ack' : null })
    const started = Date.now()
    const result = await mux.setBaud('com260', 921600, { attempts: 1, timeoutMs: 150 })
    expect(Date.now() - started).toBeLessThan(3000)
    expect(result).toMatchObject({ verified: false, rolledBack: true, baud: 115200 })
    expect(state.baud).toBe(115200)
  })

  it('reports a missing daemon without throwing away the reason', async () => {
    const mux = new SerialMux(join(dir, 'no-mux'))
    await expect(mux.setBaud('com260', 921600)).rejects.toThrow(/没有运行/)
    expect(await mux.config('com260')).toMatchObject({ supported: false })
  })
})
