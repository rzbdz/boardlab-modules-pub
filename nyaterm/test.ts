/**
 * The nyaterm backend against a stand-in bridge: a fake HTTP server that speaks the
 * console-service API (health, ports, a console stream, input) and records what a
 * boardlab board sees. No hardware, no nyaterm process: the same shape `boardlab`
 * would drive.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase } from 'boardlab-core/core/db.ts'
import { BoardLab } from 'boardlab-core/core/lab.ts'
import type { ConsoleSession } from 'boardlab-core/core/console.ts'
import nyaterm from './index.ts'

interface Bench {
  lab: BoardLab
  base: string
  /** What the fake bridge received: typed bytes, and the presence each request carried. */
  typed: Buffer[]
  presence: Array<{ path: string, label: string | null, typing: boolean | null }>
  /** Push output to every open console stream of the port. */
  say: (port: string, text: string) => void
  /** Stop a port's open consoles as if the adapter went away. */
  lose: (port: string, reason: string) => void
  /** What the optional `/logs` endpoint was asked (an older bridge answers 404 for it). */
  logRequests: URL[]
  /** Share toggles the module asked the bridge for (`PUT /v1/ports/<port>/share`). */
  shareRequests: Array<{ port: string, shared: boolean }>
  /** Change what the fake bridge lists: a port closed in nyaterm, unplugged, or back. */
  setShared: (port: string, shared: boolean) => void
  unplug: (port: string) => void
  plug: (port: { id: string, alias?: string | null, uid?: string | null }) => void
  stop: () => Promise<void>
}

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

function dir(): string {
  const made = mkdtempSync(join(tmpdir(), 'boardlab-nyaterm-'))
  cleanups.push(() => rmSync(made, { recursive: true, force: true }))
  return made
}

async function bench(options: { history?: string[], logs?: (url: URL) => { status: number, body: string } | null, sharing?: boolean, shareFails?: boolean } = {}): Promise<Bench> {
  const typed: Buffer[] = []
  const presence: Array<{ path: string, label: string | null, typing: boolean | null }> = []
  const streams = new Map<string, ServerResponse[]>()
  const logRequests: URL[] = []
  const shareRequests: Array<{ port: string, shared: boolean }> = []
  const sharing = options.sharing !== false
  // The fake bridge lists every port; a newer bridge adds `shared` to each, so a
  // port closed in nyaterm is listed with `shared: false`. An older bridge has
  // neither `shared` nor the share route.
  let ports: Array<{ id: string, device: string, alias: string | null, baud: number, state: string, usb: null, note: null, shared?: boolean }> = [
    { id: '/dev/ttyUSB0', device: '/dev/ttyUSB0', alias: null, baud: 115200, state: 'open', usb: null, note: null, ...(sharing ? { shared: true } : {}) },
    { id: '/dev/ttyUSB1', device: '/dev/ttyUSB1', alias: null, baud: 115200, state: 'closed', usb: null, note: null, ...(sharing ? { shared: true } : {}) },
    { id: '/dev/ttyS9', device: '/dev/ttyS9', alias: 'spare', baud: 115200, state: 'closed', usb: null, note: null, ...(sharing ? { shared: true } : {}) },
  ]
  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://bridge')
    const segments = url.pathname.split('/').filter(Boolean).map(decodeURIComponent)
    const label = request.headers['x-nyaterm-presence']
    const entry: { path: string, label: string | null, typing: boolean | null } = { path: url.pathname, label: typeof label === 'string' ? label : null, typing: null }
    if (segments.length === 4 && segments[3] === 'logs') {
      logRequests.push(url)
      const answer = options.logs?.(url)
      if (answer) { response.writeHead(answer.status, { 'content-type': 'application/json' }).end(answer.body); return }
    }
    presence.push(entry)
    if (request.method === 'PUT' && segments.length === 4 && segments[3] === 'presence') {
      const chunks: Buffer[] = []
      request.on('data', chunk => chunks.push(chunk))
      request.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as { typing?: boolean }
        entry.typing = body.typing ?? false
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: 'p1' }))
      })
      return
    }
    if (request.headers.authorization !== 'Bearer token-1') { response.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'token 不对' })); return }
    if (segments.length === 2 && segments[0] === 'v1' && segments[1] === 'health') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, service: 'nyaterm-serial-bridge', ports: ports.length, hosts: 1, detail: '' }))
      return
    }
    if (segments.length === 2 && segments[0] === 'v1' && segments[1] === 'ports') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ports }))
      return
    }
    const port = segments[2]
    if (request.method === 'PUT' && segments.length === 4 && segments[3] === 'share' && port) {
      const chunks: Buffer[] = []
      request.on('data', chunk => chunks.push(chunk))
      request.on('end', () => {
        if (!sharing) { response.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: '没有这个接口' })); return }
        if (options.shareFails) { response.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'bridge broke' })); return }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as { shared?: boolean }
        const shared = body.shared === true
        shareRequests.push({ port, shared })
        const found = ports.find(item => item.id === port)
        if (found) found.shared = shared
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ port, shared }))
      })
      return
    }
    if (segments.length === 4 && segments[3] === 'console' && port) {
      response.writeHead(200, { 'content-type': 'application/x-ndjson' })
      response.write(JSON.stringify({ t: 'hello', port, device: port, baud: 115200 }) + '\n')
      if (url.searchParams.get('history') === '1') response.write(JSON.stringify({ t: 'history', lines: options.history ?? ['old line 1'] }) + '\n')
      const list = streams.get(port) ?? []
      list.push(response)
      streams.set(port, list)
      request.on('close', () => { const open = streams.get(port) ?? []; streams.set(port, open.filter(item => item !== response)) })
      return
    }
    if (request.method === 'POST' && segments.length === 4 && segments[3] === 'input' && port) {
      const chunks: Buffer[] = []
      request.on('data', chunk => chunks.push(chunk))
      request.on('end', () => {
        for (const line of Buffer.concat(chunks).toString('utf8').split('\n')) {
          if (!line) continue
          const frame = JSON.parse(line) as { t: string, d: string }
          if (frame.t === 'i') typed.push(Buffer.from(frame.d, 'base64'))
        }
        response.writeHead(204).end()
      })
      return
    }
    response.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: `没有 ${url.pathname}` }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as { port: number }
  cleanups.push(() => new Promise<void>(resolve => { for (const list of streams.values()) for (const stream of list) stream.end(); server.closeAllConnections(); server.close(() => resolve()) }))
  const state = dir()
  const lab = new BoardLab({ db: openDatabase(join(state, 'nyaterm.sqlite')), stateDir: state })
  lab.use(nyaterm)
  // The bridge has to be switched on, with its address, as a person does on the page after filling them in.
  lab.kernel.settings('lab.nyaterm').set('enabled', '1')
  lab.kernel.settings('lab.nyaterm').set('url', `http://127.0.0.1:${address.port}`)
  lab.kernel.settings('lab.nyaterm').set('username', 'alice')
  lab.kernel.settings('lab.nyaterm').set('password', 'token-1')
  // One board registered the way the page does it (the discovery method); the tests that care add more.
  await lab.backends.get('nyaterm').backend.discovery!.compose!(
    { url: `http://127.0.0.1:${address.port}`, username: 'alice', password: 'token-1', jump: '' } as never,
    'register', { port: '/dev/ttyUSB0', name: 'bench-a' }, {})
  return {
    lab,
    base: `http://127.0.0.1:${address.port}`,
    typed,
    presence,
    say: (port, text) => { for (const stream of streams.get(port) ?? []) stream.write(JSON.stringify({ t: 'o', d: Buffer.from(text).toString('base64') }) + '\n') },
    lose: (port, reason) => { for (const stream of streams.get(port) ?? []) { stream.write(JSON.stringify({ t: 'lost', reason }) + '\n'); stream.end() } },
    logRequests,
    shareRequests,
    setShared: (port, shared) => {
      const found = ports.find(item => item.id === port)
      if (found && sharing) found.shared = shared
    },
    unplug: port => { ports = ports.filter(item => item.id !== port) },
    plug: port => {
      if (ports.some(item => item.id === port.id)) return
      ports.push({ id: port.id, device: port.id, alias: port.alias ?? null, baud: 115200, state: 'closed', usb: null, note: null, ...(sharing ? { shared: true } : {}) })
    },
    stop: async () => { await new Promise<void>(resolve => server.close(() => resolve())) },
  }
}

/** The lab's settings, as a person saved them on the page. Boards are registered by the discovery method, not here. */
const config = (base: string) => ({
  url: base,
  username: 'alice',
  password: 'token-1',
  jump: '',
})

describe('nyaterm backend', () => {
  it('lists a bound board, and every other port as a board of its own', async () => {
    const bench1 = await bench()
    const backend = nyatermBackendFor(bench1.lab)
    const devices = await backend.inventory!.devices(config(bench1.base) as never)
    const board = devices.find(device => device.name === 'bench-a')
    expect(board).toBeTruthy()
    expect(board!.serialPort).toBe('/dev/ttyUSB0')
    // One port is one board: a registered board sits in its port's slot, so the
    // page shows this lab's ports together. The leading `nyaterm/` is the host
    // segment; core puts the lab's id in front, so a second nyaterm lab's port is
    // `desk2/nyaterm/...`, not a collision with this one's `nyaterm/nyaterm/...`.
    expect(board!.slot).toBe('nyaterm//dev/ttyUSB0')
    expect(board!.address).toBe('/dev/ttyUSB0')
    expect(board!.serialConnected).toBe(true)
    expect(board!.can).toEqual({ reset: false, download: false })
    // Every port is a board, not an empty slot: nyaterm has a serial port, so it has
    // a board that reads and types — renameable from the first listing.
    const unnamed = devices.find(device => device.serialPort === '/dev/ttyUSB1')
    expect(unnamed).toBeTruthy()
    expect(unnamed!.empty).toBeFalsy()
    expect(unnamed!.slot).toBe('nyaterm//dev/ttyUSB1')
    // A boardlab name takes no `/`: the device path travels as a slug, its raw id in `address`.
    expect(unnamed!.name).toBe('ttyUSB1')
    expect(unnamed!.address).toBe('/dev/ttyUSB1')
    // A port a person named in nyaterm takes that alias as its board name.
    expect(devices.some(device => device.name === 'spare' && !device.empty)).toBe(true)
  })

  it('opens a console with history, streams output, types input, and announces presence', async () => {
    const bench1 = await bench()
    const backend = nyatermBackendFor(bench1.lab)
    const session: ConsoleSession = await backend.serial.open(config(bench1.base) as never, { board: 'nyaterm-bench-a', device: 'bench-a', lease: null, die: 'die0', usbPath: null, port: null, gate: null })
    expect(session.hello.device).toBe('/dev/ttyUSB0')
    expect(session.hello.baud).toBe(115200)
    expect(session.history).toEqual(['old line 1'])
    const seen: string[] = []
    session.onOutput(data => seen.push(data.toString('utf8')))
    bench1.say('/dev/ttyUSB0', 'boot line\n')
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(seen.join('')).toContain('boot line')

    session.send('ls\r')
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(Buffer.concat(bench1.typed).toString('utf8')).toBe('ls\r')
    // The console stream and the input both said who is remote, as `boardlab: <name>`.
    expect(bench1.presence.some(entry => entry.label?.startsWith('boardlab: alice'))).toBe(true)
    session.close()
  })

  it('turns a lost port into one close reason', async () => {
    const bench1 = await bench()
    const backend = nyatermBackendFor(bench1.lab)
    const session = await backend.serial.open(config(bench1.base) as never, { board: 'nyaterm-bench-a', device: 'bench-a', lease: null, die: 'die0', usbPath: null, port: null, gate: null })
    const reasons: string[] = []
    session.onClose(reason => reasons.push(reason))
    bench1.lose('/dev/ttyUSB0', 'the adapter was unplugged')
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(reasons).toHaveLength(1)
    expect(reasons[0]).toContain('the adapter was unplugged')
  })

  it('refuses a port it cannot open, and a reset or a download in words', async () => {
    const bench1 = await bench()
    const backend = nyatermBackendFor(bench1.lab)
    await expect(backend.serial.open(config(bench1.base) as never, { board: 'nyaterm-ghost', device: 'ghost', lease: null, die: 'die0', usbPath: null, port: null, gate: null }))
      .rejects.toThrow(/不是登记过的串口/)
    await expect(backend.relay.reset(config(bench1.base) as never, { board: 'nyaterm-bench-a', device: 'bench-a', lease: null, die: 'die0', usbPath: null, port: null, gate: null }))
      .rejects.toThrow(/只接了串口/)
    expect(await backend.download.present(config(bench1.base) as never, { board: 'nyaterm-bench-a', device: 'bench-a', lease: null, die: 'die0', usbPath: null, port: null, gate: null })).toBe(false)
  })

  it('reports a wrong token as a hardware error, not a silent empty lab', async () => {
    const bench1 = await bench()
    const backend = nyatermBackendFor(bench1.lab)
    const bad = { ...config(bench1.base), password: 'wrong' }
    await expect(backend.inventory!.verify(bad as never)).rejects.toThrow(/token 不对/)
  })

  it('registers a board from the discovery method, with no hand-written JSON', async () => {
    const bench1 = await bench()
    const backend = nyatermBackendFor(bench1.lab)
    // What the page offers: one method, listing the ports nobody registered, as choices.
    const [method] = await backend.discovery!.methods(config(bench1.base) as never, {})
    expect(method!.compose).toBe(true)
    const portField = method!.fields!.find(field => field.id === 'port')!
    expect(portField.kind).toBe('choice')
    // `/dev/ttyUSB0` is registered by the fixture; the two others are offered.
    expect(portField.options!.map(option => option.value).sort()).toEqual(['/dev/ttyS9', '/dev/ttyUSB1'])
    const made = await backend.discovery!.compose!(config(bench1.base) as never, 'register', { port: '/dev/ttyUSB1', name: 'second', soc: 'k3' }, {})
    expect(made.name).toBe('second')
    // The next listing shows it as a board, not an empty slot, and the port is no longer offered.
    const devices = await backend.inventory!.devices(config(bench1.base) as never)
    const second = devices.find(device => device.name === 'second')
    expect(second).toMatchObject({ serialPort: '/dev/ttyUSB1', soc: 'k3' })
    expect(second!.empty).toBeFalsy()
    const [again] = await backend.discovery!.methods(config(bench1.base) as never, {})
    expect(again!.fields!.find(field => field.id === 'port')!.options!.map(option => option.value)).toEqual(['/dev/ttyS9'])
  })

  it('renaming an unregistered board makes its first record, and the name sticks', async () => {
    const bench1 = await bench()
    const backend = nyatermBackendFor(bench1.lab)
    // `/dev/ttyUSB1` was never registered: it is a board under its auto name, so a
    // person can rename it to `dut2` straight away, not register-then-rename.
    const made = await backend.rename!.rename(config(bench1.base) as never, { board: 'nyaterm-ttyUSB1', device: '/dev/ttyUSB1', lease: null, die: 'die0', usbPath: null, port: null, gate: null }, 'dut2')
    expect(made.device).toBe('dut2')
    const devices = await backend.inventory!.devices(config(bench1.base) as never)
    const renamed = devices.find(device => device.serialPort === '/dev/ttyUSB1')
    expect(renamed!.name).toBe('dut2')
    expect(renamed!.empty).toBeFalsy()
    // The old auto name is gone; the slot still shows the port's own nyaterm name.
    expect(devices.some(device => device.name === 'ttyUSB1')).toBe(false)
    expect(renamed!.slot).toBe('nyaterm//dev/ttyUSB1')
  })

  it('renames an unregistered board through boardlab, and it is a board not an empty slot', async () => {
    const bench1 = await bench()
    // Sync through boardlab core, the way boardd lists a lab.
    await bench1.lab.backends.sync('nyaterm')
    // Every shared port is listed as a real board, none as an empty slot.
    const listed = bench1.lab.boards.list().filter(board => board.lab?.id === 'nyaterm')
    const spare = listed.find(board => board.name === 'nyaterm-spare')
    expect(spare).toBeTruthy()
    expect(spare!.lab?.empty).toBeFalsy()
    // Rename it the way a person does — through core, which refuses an empty slot.
    // A person names the board, so the name they give is the board's name (core
    // drops the lab prefix it added when it first listed the port); the console
    // lives on under that name from now on.
    const out = await bench1.lab.backends.rename('test', 'nyaterm-spare', 'dut2', { holder: 'test' })
    expect(out.board).toBe('dut2')
    // The name is the board's, and a resync keeps it rather than putting the lab
    // prefix (or the port's alias) back.
    await bench1.lab.backends.sync('nyaterm')
    const after = bench1.lab.boards.list().filter(board => board.lab?.id === 'nyaterm')
    expect(after.some(board => board.name === 'dut2')).toBe(true)
    expect(after.some(board => board.name === 'nyaterm-spare')).toBe(false)
    expect(after.every(board => !board.lab?.empty)).toBe(true)
  })

  it('lists two nyaterm labs side by side, each port in its own lab slot', async () => {
    // Two nyaterm desktops, each sharing one port under the same alias. A boardd can
    // hold both as labs of this kind (`lab add desk2 --kind nyaterm`); their ports
    // must not collide, because core puts each lab's id in front of the same
    // `nyaterm/<port>` slot.
    const desk = (alias: string, id: string) => {
      const server = createServer((request, response) => {
        const path = new URL(request.url ?? '/', 'http://bridge').pathname
        if (path === '/v1/ports') {
          response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ports: [{ id, device: id, alias, baud: 115200, state: 'open', usb: null, note: null }] }))
          return
        }
        if (path === '/v1/health') { response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, ports: 1 })); return }
        response.writeHead(404).end('{}')
      })
      cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()) }))
      return server
    }
    const one = desk('bench', '/dev/ttyUSB0'), two = desk('bench', 'COM3')
    await new Promise<void>(resolve => one.listen(0, '127.0.0.1', resolve))
    await new Promise<void>(resolve => two.listen(0, '127.0.0.1', resolve))
    const portOf = (server: Server) => `http://127.0.0.1:${(server.address() as { port: number }).port}`
    const state = dir()
    const lab = new BoardLab({ db: openDatabase(join(state, 'two.sqlite')), stateDir: state })
    lab.use(nyaterm)
    lab.kernel.settings('lab.nyaterm').set('enabled', '1')
    lab.kernel.settings('lab.nyaterm').set('url', portOf(one))
    lab.backends.add('test', 'desk2', 'nyaterm')
    lab.kernel.settings('lab.desk2').set('enabled', '1')
    lab.kernel.settings('lab.desk2').set('url', portOf(two))
    await lab.backends.sync('nyaterm')
    await lab.backends.sync('desk2')
    const boards = lab.boards.list()
    const mine = boards.find(board => board.lab?.id === 'nyaterm')!
    const theirs = boards.find(board => board.lab?.id === 'desk2')!
    expect(mine.name).toBe('nyaterm-bench')
    expect(theirs.name).toBe('desk2-bench')
    // Each lab's slot is `<lab>/nyaterm/<port>`: the lab ids keep the same port name
    // apart, and the page groups each under its own lab with host `nyaterm`.
    expect(mine.slotRef).toBe('nyaterm/nyaterm/bench')
    expect(theirs.slotRef).toBe('desk2/nyaterm/bench')
    // Renaming one lab's board leaves the other lab's board alone.
    const out = await lab.backends.rename('test', 'desk2-bench', 'dut2', { holder: 'test' })
    expect(out.board).toBe('dut2')
    expect(lab.boards.list().some(board => board.name === 'nyaterm-bench')).toBe(true)
    expect(lab.boards.list().find(board => board.name === 'dut2')!.lab?.id).toBe('desk2')
  })

  it('renames a registered board, and refusing an illegal name says why', async () => {
    const bench1 = await bench()
    const backend = nyatermBackendFor(bench1.lab)
    await expect(backend.discovery!.compose!(config(bench1.base) as never, 'register', { port: '/dev/ttyUSB1', name: 'bad name' }, {})).rejects.toThrow(/板名只能/)
    await expect(backend.discovery!.compose!(config(bench1.base) as never, 'register', { port: '/dev/ttyUSB1', name: 'bench-a' }, {})).rejects.toThrow(/已经有板子叫/)
    // A boardlab rename is boardlab's alone: the port's name in nyaterm (the
    // slot) is not touched.
    const made = await backend.rename!.rename(config(bench1.base) as never, { board: 'nyaterm-bench-a', device: 'bench-a', lease: null, die: 'die0', usbPath: null, port: null, gate: null }, 'bench-b')
    expect(made.device).toBe('bench-b')
    const devices = await backend.inventory!.devices(config(bench1.base) as never)
    expect(devices.some(device => device.name === 'bench-b')).toBe(true)
    expect(devices.some(device => device.name === 'bench-a')).toBe(false)
  })
})

describe('nyaterm port sharing and removal', () => {
  it('reports only shared ports, and keeps a binding hidden until its port is shared again', async () => {
    const bench1 = await bench()
    const backend = nyatermBackendFor(bench1.lab)
    // A port closed in nyaterm is still listed by the bridge (shared:false) but is not a board.
    bench1.setShared('/dev/ttyUSB1', false)
    let devices = await backend.inventory!.devices(config(bench1.base) as never)
    expect(devices.some(device => device.address === '/dev/ttyUSB1')).toBe(false)
    expect(devices.some(device => device.name === 'bench-a')).toBe(true)
    // Registering it shares it again through the bridge.
    const made = await backend.discovery!.compose!(config(bench1.base) as never, 'register', { port: '/dev/ttyUSB1', name: 'second', model: 'k3', soc: 'k3' }, {})
    expect(made.name).toBe('second')
    expect(bench1.shareRequests).toContainEqual({ port: '/dev/ttyUSB1', shared: true })
    devices = await backend.inventory!.devices(config(bench1.base) as never)
    expect(devices.find(device => device.name === 'second')).toMatchObject({ address: '/dev/ttyUSB1', serialConnected: true })
    // Closed again: the board is not reported, but the binding is kept...
    bench1.setShared('/dev/ttyUSB1', false)
    devices = await backend.inventory!.devices(config(bench1.base) as never)
    expect(devices.some(device => device.address === '/dev/ttyUSB1')).toBe(false)
    // ...and sharing it again brings the same board back.
    bench1.setShared('/dev/ttyUSB1', true)
    devices = await backend.inventory!.devices(config(bench1.base) as never)
    expect(devices.find(device => device.name === 'second')).toMatchObject({ model: 'k3', soc: 'k3', serialConnected: true })
  })

  it('removes a board by closing its port through the bridge', async () => {
    const bench1 = await bench()
    const backend = nyatermBackendFor(bench1.lab)
    await backend.inventory!.remove!(config(bench1.base) as never, '/dev/ttyUSB0')
    expect(bench1.shareRequests).toContainEqual({ port: '/dev/ttyUSB0', shared: false })
    const devices = await backend.inventory!.devices(config(bench1.base) as never)
    expect(devices.some(device => device.name === 'bench-a')).toBe(false)
    expect(devices.some(device => device.address === '/dev/ttyUSB0')).toBe(false)
    // The closed port is still offered by discovery, marked as not shared; registering it shares it again.
    const [method] = await backend.discovery!.methods(config(bench1.base) as never, {})
    const option = method!.fields!.find(field => field.id === 'port')!.options!.find(item => item.value === '/dev/ttyUSB0')!
    expect(option.label).toContain('未共享')
    await backend.discovery!.compose!(config(bench1.base) as never, 'register', { port: '/dev/ttyUSB0', name: 'bench-a' }, {})
    expect(bench1.shareRequests.at(-1)).toEqual({ port: '/dev/ttyUSB0', shared: true })
    const back = await backend.inventory!.devices(config(bench1.base) as never)
    expect(back.find(device => device.name === 'bench-a')).toMatchObject({ address: '/dev/ttyUSB0' })
  })

  it('keeps an unplugged port as an offline board until it comes back', async () => {
    const bench1 = await bench()
    const backend = nyatermBackendFor(bench1.lab)
    await backend.inventory!.devices(config(bench1.base) as never)
    bench1.unplug('/dev/ttyUSB0')
    const offline = (await backend.inventory!.devices(config(bench1.base) as never)).find(device => device.name === 'bench-a')!
    expect(offline).toMatchObject({ address: '/dev/ttyUSB0', serialConnected: false })
    expect(offline.slot).toBe('nyaterm//dev/ttyUSB0')
    bench1.plug({ id: '/dev/ttyUSB0' })
    const online = (await backend.inventory!.devices(config(bench1.base) as never)).find(device => device.name === 'bench-a')!
    expect(online.serialConnected).toBe(true)
    // An unregistered port seen once also stays offline and returns by itself.
    bench1.unplug('/dev/ttyUSB1')
    const unnamed = (await backend.inventory!.devices(config(bench1.base) as never)).find(device => device.address === '/dev/ttyUSB1')!
    expect(unnamed).toMatchObject({ name: 'ttyUSB1', serialConnected: false })
    bench1.plug({ id: '/dev/ttyUSB1' })
    expect((await backend.inventory!.devices(config(bench1.base) as never)).some(device => device.address === '/dev/ttyUSB1' && device.serialConnected)).toBe(true)
  })

  it('hides a removed port on an older bridge that cannot close ports, until it is registered again', async () => {
    const bench1 = await bench({ sharing: false })
    const backend = nyatermBackendFor(bench1.lab)
    await backend.inventory!.remove!(config(bench1.base) as never, '/dev/ttyUSB0')
    expect(bench1.shareRequests).toEqual([])
    const devices = await backend.inventory!.devices(config(bench1.base) as never)
    expect(devices.some(device => device.name === 'bench-a')).toBe(false)
    expect(devices.some(device => device.address === '/dev/ttyUSB0')).toBe(false)
    // Re-registering it makes it a board again (the ignore record is cleared).
    await backend.discovery!.compose!(config(bench1.base) as never, 'register', { port: '/dev/ttyUSB0', name: 'bench-a' }, {})
    const back = await backend.inventory!.devices(config(bench1.base) as never)
    expect(back.some(device => device.name === 'bench-a')).toBe(true)
  })

  it('keeps the board when the bridge cannot close its port', async () => {
    const bench1 = await bench({ shareFails: true })
    const backend = nyatermBackendFor(bench1.lab)
    await expect(backend.inventory!.remove!(config(bench1.base) as never, '/dev/ttyUSB0')).rejects.toThrow(/关不掉/)
    const devices = await backend.inventory!.devices(config(bench1.base) as never)
    expect(devices.some(device => device.name === 'bench-a')).toBe(true)
  })
})

/** The backend the module registered (the lab owns the instance; the test asks for it back). */
function nyatermBackendFor(lab: BoardLab) {
  return lab.backends.get('nyaterm').backend
}


describe('nyaterm compatibility with serial baud configuration', () => {
  it('is reported as unsupported by core without changing its console, input, presence, discovery or rename', async () => {
    const bench1 = await bench()
    const backend = nyatermBackendFor(bench1.lab)
    // The backend deliberately carries no serial.config/setBaud: core reports unsupported, never an error.
    expect(backend.serial.config).toBeUndefined()
    expect(backend.serial.setBaud).toBeUndefined()
    await bench1.lab.backends.sync('nyaterm')
    const board = bench1.lab.boards.list().find(item => item.name === 'nyaterm-bench-a')!
    expect(board).toBeTruthy()
    expect(await bench1.lab.serial.config(board.name)).toMatchObject({ supported: false, baud: 115200 })
    const { token } = await bench1.lab.locks.lock(board.name, 'user:alice', '兼容性验证')
    await expect(bench1.lab.serial.setBaud(board.name, { holder: 'user:alice', token }, { baud: 921600 })).rejects.toMatchObject({ code: 'invalid' })
    expect(bench1.lab.boards.get(board.name).chips[0]!.baud).toBe(115200)
    // Existing functions: connect, history, output, input, presence, disconnect reason.
    const session = await bench1.lab.consoles.open(board.name)
    expect(session.hello).toMatchObject({ baud: 115200, transport: 'nyaterm' })
    expect(session.history).toEqual(['old line 1'])
    const seen: string[] = []
    session.onOutput(data => seen.push(data.toString('utf8')))
    bench1.say('/dev/ttyUSB0', 'after-baud-check\n')
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(seen.join('')).toContain('after-baud-check')
    await bench1.lab.consoles.send(board.name, { holder: 'user:alice', token }, { text: 'uname -a' })
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(Buffer.concat(bench1.typed).toString('utf8')).toContain('uname -a')
    expect(bench1.presence.some(entry => entry.label?.startsWith('boardlab: alice'))).toBe(true)
    // Reconnect/reopen still works after the unsupported config read and failed switch attempt.
    const again = await bench1.lab.consoles.open(board.name)
    expect(again.hello.baud).toBe(115200)
    again.close()
    session.close()
    bench1.lose('/dev/ttyUSB0', 'unplugged')
    await new Promise(resolve => setTimeout(resolve, 20))
    // Discovery still lists the other shared ports and registers one normally.
    const [method] = await backend.discovery!.methods(config(bench1.base) as never, {})
    expect(method!.fields!.find(field => field.id === 'port')!.options!.map(option => option.value)).toContain('/dev/ttyUSB1')
    const made = await backend.discovery!.compose!(config(bench1.base) as never, 'register', { port: '/dev/ttyUSB1', name: 'compat-port' }, {})
    expect(made.name).toBe('compat-port')
  })
})

describe('nyaterm logs and boot slicing', () => {
  const boot = (rom: string, extra = '') => `${rom}\nU-Boot SPL 2022.10\nOpenSBI v1.3\nU-Boot 2022.10 (Dec 21 2026)\nLinux version 6.6.0 (builder)\n${extra}`
  it('reads the older bridge\'s bounded console history, slices the last N boots, and leaves its console/input/presence/discovery/rename unchanged', async () => {
    const history = [boot('sys: 0x10001200', 'first'), boot('sys: 0x10001200', 'second'), boot('sys: 0x10001200', 'third')].join('\n').split('\n')
    const bench1 = await bench({ history })
    const backend = nyatermBackendFor(bench1.lab)
    // Registered with the SoC the discovery method carries: the boot ROM mark joins the core's stage banners.
    const made = await backend.discovery!.compose!(config(bench1.base) as never, 'register', { port: '/dev/ttyUSB1', name: 'boot-board', soc: 'k3' }, {})
    expect(made.name).toBe('boot-board')
    const target = { board: 'nyaterm-boot-board', device: 'boot-board', port: '/dev/ttyUSB1', lease: null, die: 'die0', usbPath: null, gate: null, soc: 'k3' } as never
    const defs = await backend.serial.bootMarks!(config(bench1.base) as never, target)
    expect(defs.map(mark => mark.id)).toEqual(['spl', 'edk2', 'opensbi', 'uboot', 'linux', 'rom'])
    // The older bridge has no /logs endpoint: 404 falls back to the bounded history.
    const all = await backend.serial.logs!(config(bench1.base) as never, target, {})
    expect(all.lines).toHaveLength(18)
    expect(all.lines.filter(line => ['first', 'second', 'third'].includes(line))).toEqual(['first', 'second', 'third'])
    expect(bench1.logRequests.some(url => url.pathname === '/v1/ports/%2Fdev%2FttyUSB1/logs')).toBe(true)
    const one = await backend.serial.logs!(config(bench1.base) as never, target, { boot: 1 })
    expect(one.lines[0]).toBe('sys: 0x10001200')
    expect(one.lines.at(-1)).toBe('third')
    expect(one.lines).toHaveLength(6)
    expect(one.numbers).toEqual([12, 13, 14, 15, 16, 17])
    const two = await backend.serial.logs!(config(bench1.base) as never, target, { boot: 2 })
    expect(two.lines[0]).toBe('sys: 0x10001200')
    expect(two.lines.at(-1)).toBe('third')
    expect(two.lines).toHaveLength(12)
    expect((await backend.serial.logs!(config(bench1.base) as never, target, { boot: 99 })).lines).toHaveLength(18)
    expect((await backend.serial.logs!(config(bench1.base) as never, target, { boot: 1, grep: 'third' })).lines).toEqual(['third'])
    expect(await backend.serial.logs!(config(bench1.base) as never, target, { meta: true })).toMatchObject({ total: 18, matched: 18 })
    // Search and window queries on the older bridge keep working without boot.
    expect((await backend.serial.logs!(config(bench1.base) as never, target, { grep: 'second' })).lines).toEqual(['second'])
    expect(await backend.serial.logs!(config(bench1.base) as never, target, { at: 'line:0', before: 0, after: 0 })).toMatchObject({ lines: ['sys: 0x10001200'], snapped: false })
  })

  it('uses a newer bridge\'s /logs endpoint when it answers, passing marks/search/boot, and reports a bridge error', async () => {
    const seen: URL[] = []
    const answer = { lines: ['sys: 0x10001200', 'U-Boot SPL 2022.10', 'last line'], matched: 3, truncated: false, total: 3, base: 0, positions: ['d:0', 'd:16', 'd:32'], numbers: [0, 1, 2], marks: [{ line: 0, id: 'rom', text: 'sys: 0x10001200', position: 'd:0' }] }
    const bench1 = await bench({ logs: url => { seen.push(url); return { status: 200, body: JSON.stringify(answer) } } })
    const backend = nyatermBackendFor(bench1.lab)
    const target = { board: 'nyaterm-bench-a', device: 'bench-a', port: '/dev/ttyUSB0', lease: null, die: 'die0', usbPath: null, gate: null, soc: 'k3' } as never
    const result = await backend.serial.logs!(config(bench1.base) as never, target, { boot: 1, grep: 'last', marks: [{ id: 'rom', pattern: 'sys: 0x10001200', flags: '', title: 'Boot ROM', stage: 0, tone: 'rom' }], maxMarks: 100 } as never)
    expect(result).toMatchObject({ lines: ['sys: 0x10001200', 'U-Boot SPL 2022.10', 'last line'], total: 3, base: 0, marks: [{ line: 0, id: 'rom', position: 'd:0' }] })
    const asked = seen[0]!
    expect(asked.pathname).toBe('/v1/ports/%2Fdev%2FttyUSB1/logs'.replace('USB1', 'USB0'))
    expect(asked.searchParams.get('boot')).toBe('1')
    expect(asked.searchParams.get('grep')).toBe('last')
    expect(asked.searchParams.get('marks')).toContain('"id":"rom"')
    expect(asked.searchParams.get('maxMarks')).toBe('100')
    // A bridge that refuses /logs with a real error (not "missing endpoint") is reported, not hidden.
    const bad = await bench({ logs: () => ({ status: 500, body: JSON.stringify({ error: 'bridge broke' }) }) })
    const badBackend = nyatermBackendFor(bad.lab)
    await expect(badBackend.serial.logs!(config(bad.base) as never, target, { boot: 1 })).rejects.toThrow(/bridge broke/)
    // And a 2xx answer that is not JSON is a hardware error.
    const junk = await bench({ logs: () => ({ status: 200, body: 'not json' }) })
    await expect(nyatermBackendFor(junk.lab).serial.logs!(config(junk.base) as never, target, { boot: 1 })).rejects.toThrow(/不是 JSON/)
  })

  it('keeps console open, input, presence, discovery and rename working with logs present, and supports an unknown SoC fallback', async () => {
    const bench1 = await bench()
    const backend = nyatermBackendFor(bench1.lab)
    await bench1.lab.backends.sync('nyaterm')
    const board = bench1.lab.boards.list().find(item => item.name === 'nyaterm-bench-a')!
    // Unknown SoC: only the core's stage banners split boots; a log without boot lines is one whole log for --boot.
    const result = await backend.serial.logs!(config(bench1.base) as never, { board: board.name, device: 'bench-a', port: '/dev/ttyUSB0', lease: null, die: 'die0', usbPath: null, gate: null } as never, { boot: 1 })
    expect(result.lines).toEqual(['old line 1'])
    const session = await bench1.lab.consoles.open(board.name)
    expect(session.history).toEqual(['old line 1'])
    const seen: string[] = []
    session.onOutput(data => seen.push(data.toString('utf8')))
    bench1.say('/dev/ttyUSB0', 'after-logs\n')
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(seen.join('')).toContain('after-logs')
    const { token } = await bench1.lab.locks.lock(board.name, 'user:alice', '日志兼容性')
    await bench1.lab.consoles.send(board.name, { holder: 'user:alice', token }, { text: 'uname -a' })
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(Buffer.concat(bench1.typed).toString('utf8')).toContain('uname -a')
    expect(bench1.presence.some(entry => entry.label?.startsWith('boardlab: alice'))).toBe(true)
    session.close()
    const [method] = await backend.discovery!.methods(config(bench1.base) as never, {})
    expect(method!.fields!.find(field => field.id === 'port')!.options!.map(option => option.value)).toContain('/dev/ttyUSB1')
    const renamed = await backend.rename!.rename(config(bench1.base) as never, { board: 'nyaterm-spare', device: 'spare', lease: null, die: 'die0', usbPath: null, port: null, gate: null }, 'renamed')
    expect(renamed.device).toBe('renamed')
  })
})
