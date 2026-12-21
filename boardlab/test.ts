/**
 * A hub boardd over host boardds (the `boardlab` module): each host boardd runs on fake hardware and is served over
 * HTTP as on a board host; the hub lists its boards and forwards to it. The host stays the authority: a lock taken
 * through the hub is the host's lock for the same person, one taken on the host shows on the hub as held, and a host
 * that goes away is reported, never answered from a copy.
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from 'boardlab-core/core/db.ts'
import { BoardLab } from 'boardlab-core/core/lab.ts'
import type { Backend, LabDevice } from 'boardlab-core/core/backend.ts'
import type { ConsoleSession } from 'boardlab-core/core/console.ts'
import { serve } from 'boardlab-core/server/http.ts'
import { boardlab } from './index.ts'

/** Each test's state directory: the host boardds and the hub a test builds share one bench. */
let dir = ''
process.on('exit', () => { if (dir) rmSync(dir, { recursive: true, force: true }) })
function useBench() {
  dir = mkdtempSync(join(tmpdir(), 'boardlab-hub-'))
  return dir
}

/** A board host's own hardware, faked: two boards in slots, one of them waiting for a person to press RESET. */
class Bench implements Backend {
  kind = '假主机'
  fields = { url: { label: '地址', placeholder: '', required: true } }
  calls: string[] = []
  bauds = new Map<string, number>()
  consoles = new Map<string, Set<(data: Buffer) => void>>()
  listed: LabDevice[] = [
    { name: 'k3-a', slot: 'lab-1/s1', host: 'lab-1', model: 'k3_deb1', soc: 'k3', online: true, serialPort: 'lab-1:s1', serialConnected: true, downloadUsbPath: '1-1', ip: null },
    { name: 'k1-b', slot: 'lab-1/s2', host: 'lab-1', model: 'k1-x_deb1', soc: 'k1', online: true, serialPort: 'lab-1:s2', serialConnected: true, downloadUsbPath: '1-2', ip: null, attention: '按一下 k1-b 的 RESET 键' },
  ]
  inventory: NonNullable<Backend['inventory']> = { verify: async () => '2 块板子', devices: async () => this.listed }
  relay: Backend['relay'] = {
    reset: async (_config, target) => { this.calls.push(`reset ${target.device}`) },
    enterDownload: async (_config, target) => { this.calls.push(`fastboot ${target.device}`) },
    confirm: async (_config, target, note) => { this.calls.push(`confirm ${target.device}`); this.listed[1] = { ...this.listed[1]!, attention: null }; return `已确认 ${note || ''}`.trim() },
  }
  serial: Backend['serial'] = {
    // One serial port per board: every session on it sees what it prints.
    config: async (_config, target) => ({ supported: true, reason: null, baud: this.bauds.get(target.device) ?? 115200, presets: [115200, 921600, 1500000, 3000000] }),
    setBaud: async (_config, target, baud) => {
      const previous = this.bauds.get(target.device) ?? 115200
      this.calls.push(`baud ${target.device} ${baud}`)
      if (baud === 666) return { board: target.board, die: target.die, baud: previous, previous, verified: false, rolledBack: true, message: `切换失败，已回滚到 ${previous}` }
      this.bauds.set(target.device, baud)
      return { board: target.board, die: target.die, baud, previous, verified: true, rolledBack: false, message: `已切换到 ${baud}` }
    },
    open: async (_config, target): Promise<ConsoleSession> => {
      const listeners = this.consoles.get(target.device) ?? new Set<(data: Buffer) => void>()
      this.consoles.set(target.device, listeners)
      return {
        hello: { alias: target.device, device: null, baud: 115200, transport: 'fake' }, history: [`${target.device} login:`],
        send: data => { this.calls.push(`type ${target.device} ${String(data)}`); for (const fn of listeners) fn(Buffer.from(`echo ${String(data)}`)) },
        onOutput: fn => { listeners.add(fn); return () => { listeners.delete(fn) } }, onClose: () => {}, close: () => {},
      }
    },
  }
  download: Backend['download'] = { stage: async () => 'staged', present: async () => true }
  // Like `dut release`: the board's sessions end with the lease, and the answer names them.
  lease: Backend['lease'] = {
    take: async () => 't-host',
    give: async (_config, device) => {
      this.calls.push(`release ${device}`)
      return { sessions: ['console', 'debug'] }
    },
  }
}

let hosts = 0
/** A host boardd on a port the system picks (`portOf` reads it back), so two test files never ask for the same one. */
async function host() {
  if (!dir) useBench()
  const bench = new Bench(), n = ++hosts
  const lab = new BoardLab({ db: openDatabase(join(dir, `host-${n}.sqlite`)), modules: [{ id: 'bench', title: '假主机', setup: lab => lab.backends.register('boardctrl', bench) }] })
  await lab.backends.configure('user:root', 'boardctrl', { enabled: true, url: 'http://bench', username: '', password: '', devices: '' })
  await lab.backends.sync('boardctrl')
  const running = await serve(lab, { port: 0, socketPath: join(dir, `host-${n}.sock`), uiDir: null })
  return { lab, bench, running }
}

async function hub(ports: Record<string, number>) {
  const lab = new BoardLab({ db: openDatabase(join(dir, 'hub.sqlite')), modules: [boardlab({ instances: Object.keys(ports) })] })
  for (const [id, port] of Object.entries(ports)) {
    await lab.backends.configure('user:root', id, { enabled: true, url: `http://127.0.0.1:${port}`, username: '', password: '', devices: '' })
    await lab.backends.sync(id)
  }
  return lab
}

/** The port a served boardd listens on. */
const portOf = (running: { http: import('node:http').Server[] }) => (running.http[0]!.address() as import('node:net').AddressInfo).port

describe('a hub over host boardds', () => {
  beforeEach(() => { useBench(); hosts = 0 })
  it('lists every host\'s boards, and a lock through the hub is the host\'s lock for the same person', async () => {
    const one = await host(), two = await host()
    try {
      const central = await hub({ lab1: portOf(one.running), lab2: portOf(two.running) })
      const names = central.boards.list().map(board => board.name).sort()
      expect(names).toEqual(['lab1-boardctrl-k1-b', 'lab1-boardctrl-k3-a', 'lab2-boardctrl-k1-b', 'lab2-boardctrl-k3-a'])

      const { token } = await central.locks.lock('lab1-boardctrl-k3-a', 'codex:uboot-net-fix', 'boot test')
      expect(one.lab.locks.held('boardctrl-k3-a')).toMatchObject({ holder: 'codex:uboot-net-fix', purpose: 'boot test' })
      expect(two.lab.locks.held('boardctrl-k3-a')).toBeNull()                       // the other host is untouched

      // Working the board goes to its host, under the hub's lock.
      await central.relay.reset('lab1-boardctrl-k3-a', { holder: 'codex:uboot-net-fix', token })
      expect(one.bench.calls).toContain('reset k3-a')

      // Released through the hub: released on the host.
      await central.locks.unlock('lab1-boardctrl-k3-a', { holder: 'codex:uboot-net-fix', token })
      await central.locks.settle('lab1-boardctrl-k3-a')
      await central.backends.sync('lab1')
      expect(one.lab.locks.held('boardctrl-k3-a')).toBeNull()
    } finally { await one.running.close(); await two.running.close() }
  })

  it('hears what the host stopped when a lock goes back through the hub', async () => {
    const one = await host()
    try {
      const central = await hub({ lab1: portOf(one.running) })
      const events: Array<{ type: string, board?: string, sessions?: string[] }> = []
      central.events.on('event', (event: { type: string }) => events.push(event as never))
      const { token } = await central.locks.lock('lab1-boardctrl-k3-a', 'claude:s1', '调试')
      expect(await central.locks.release('lab1-boardctrl-k3-a', { holder: 'claude:s1', token })).toEqual({ errors: [], sessions: ['console', 'debug'] })
      await new Promise(resolve => setTimeout(resolve, 20))
      // `dut release` ended the console and the debug server on the host; the hub's boardd tells the person.
      expect(one.bench.calls).toContain('release k3-a')
      expect(events.filter(event => event.type === 'sessions-stopped')).toEqual([{ type: 'sessions-stopped', board: 'lab1-boardctrl-k3-a', sessions: ['console', 'debug'] }])
    } finally { await one.running.close() }
  })

  it('shows a board held on the host itself as held, and a board waiting for a person with what to do', async () => {
    const one = await host()
    try {
      const central = await hub({ lab1: portOf(one.running) })
      await one.lab.locks.lock('boardctrl-k3-a', 'user:bob', '在主机页面上调试')
      await central.backends.sync('lab1')
      expect(central.boards.get('lab1-boardctrl-k3-a').lab).toMatchObject({ heldBy: 'user:bob' })
      await expect(central.locks.lock('lab1-boardctrl-k3-a', 'user:alice', '我也要')).rejects.toThrow(/user:bob/)

      expect(central.boards.get('lab1-boardctrl-k1-b').lab).toMatchObject({ attention: '按一下 k1-b 的 RESET 键' })
      await central.relay.confirm('lab1-boardctrl-k1-b', 'user:alice', '按好了')
      expect(one.bench.calls).toContain('confirm k1-b')
      await one.lab.backends.sync('boardctrl')                                         // the host hears from its hardware
      await central.backends.sync('lab1')
      expect(central.boards.get('lab1-boardctrl-k1-b').lab).toMatchObject({ attention: null })
    } finally { await one.running.close() }
  })

  it('opens the host\'s console from the hub and types into it under the hub\'s lock', async () => {
    const one = await host()
    try {
      const central = await hub({ lab1: portOf(one.running) })
      await central.locks.lock('lab1-boardctrl-k3-a', 'user:alice', '看串口')
      const session = await central.consoles.open('lab1-boardctrl-k3-a')
      expect(session.history.join('\n')).toContain('k3-a login:')
      const seen: string[] = []
      session.onOutput(data => seen.push(data.toString()))
      await central.consoles.input('lab1-boardctrl-k3-a', { holder: 'user:alice' }, { data: 'root\r' })
      for (let i = 0; i < 50 && !seen.join('').includes('echo root'); i++) await new Promise(resolve => setTimeout(resolve, 20))
      expect(one.bench.calls).toContain('type k3-a root\r')
      expect(seen.join('')).toContain('echo root')
      session.close()
    } finally { await one.running.close() }
  })

  it('reads the host\'s log through the hub: a search with line numbers, where every match is, and a window around one', async () => {
    const one = await host()
    try {
      const central = await hub({ lab1: portOf(one.running) })
      expect(await central.consoles.logs('lab1-boardctrl-k3-a', undefined, { grep: 'login', hits: true })).toMatchObject({ matched: 1, hits: [0], total: 1, source: 'backend' })
      const window = await central.consoles.logs('lab1-boardctrl-k3-a', undefined, { at: 'line:0', before: 3, after: 3 })
      expect(window).toMatchObject({ lines: ['k3-a login:'], numbers: [0], moreBefore: false, moreAfter: false })
      // The host's position for the line, passed back through the hub, names the same line.
      expect(await central.consoles.logs('lab1-boardctrl-k3-a', undefined, { at: window.positions![0] })).toMatchObject({ lines: ['k3-a login:'], snapped: false })
    } finally { await one.running.close() }
  }, 30_000)

  it('gives the board to the hub\'s waiter once the host\'s holder releases it, and takes it on the host for them', async () => {
    const one = await host()
    try {
      const central = await hub({ lab1: portOf(one.running) })
      await one.lab.locks.lock('boardctrl-k3-a', 'user:bob', '在主机页面上调试')
      await central.backends.sync('lab1')
      const queued = await central.locks.lock('lab1-boardctrl-k3-a', 'claude:kernel-bisect', '等它空出来', { queue: 'join' })
      expect(queued.queued).toEqual({ position: 1 })
      await one.lab.locks.unlock('boardctrl-k3-a', { holder: 'user:bob' })
      await central.backends.sync('lab1')
      for (let i = 0; i < 50 && !one.lab.locks.held('boardctrl-k3-a'); i++) await new Promise(resolve => setTimeout(resolve, 20))
      expect(central.locks.held('lab1-boardctrl-k3-a')).toMatchObject({ holder: 'claude:kernel-bisect' })
      expect(one.lab.locks.held('boardctrl-k3-a')).toMatchObject({ holder: 'claude:kernel-bisect', purpose: '等它空出来' })
    } finally { await one.running.close() }
  })

  it('reports a host that went away instead of answering from a copy', async () => {
    const one = await host()
    const central = await hub({ lab1: portOf(one.running) })
    await one.running.close()
    await expect(central.backends.sync('lab1')).rejects.toThrow()
    expect(central.backends.labSettings()[0]).toMatchObject({ syncOk: false })
  })
})


describe('serial baud through a hub', () => {
  it('forwards config and a verified switch to the host boardd, and keeps the console working', async () => {
    const one = await host()
    try {
      const central = await hub({ lab1: portOf(one.running) })
      const board = 'lab1-boardctrl-k3-a'
      expect(await central.serial.config(board)).toMatchObject({ board, supported: true, baud: 115200 })
      await central.locks.lock(board, 'user:alice', '改波特率')
      const result = await central.serial.setBaud(board, { holder: 'user:alice' }, { baud: 921600 })
      expect(result).toMatchObject({ verified: true, baud: 921600, previous: 115200 })
      expect(one.bench.bauds.get('k3-a')).toBe(921600)
      expect(central.boards.get(board).chips[0]!.baud).toBe(921600)
      // Rollback comes back from the host as a failure with the previous speed.
      const rolled = await central.serial.setBaud(board, { holder: 'user:alice' }, { baud: 666 })
      expect(rolled).toMatchObject({ verified: false, rolledBack: true, baud: 921600 })
      expect(central.boards.get(board).chips[0]!.baud).toBe(921600)
      // The host console still opens and types normally after the switch.
      const session = await central.consoles.open(board)
      expect(session.history.join('\n')).toContain('k3-a login:')
      session.close()
    } finally { await one.running.close() }
  })

  it('reports an old host without the serial endpoint as unsupported and leaves its console alone', async () => {
    const one = await host()
    try {
      const central = await hub({ lab1: portOf(one.running) })
      // Hide the endpoint on the host: the hub's request gets boardd's 404.
      const board = 'lab1-boardctrl-k3-a'
      const original = one.lab.api.match.bind(one.lab.api)
      one.lab.api.match = (method, path) => path === '/api/serial/config' ? null : original(method, path)
      expect(await central.serial.config(board)).toMatchObject({ supported: false })
      await central.locks.lock(board, 'user:alice', '改波特率')
      await expect(central.serial.setBaud(board, { holder: 'user:alice' }, { baud: 921600 })).rejects.toThrow(/太旧/)
      const session = await central.consoles.open(board)
      expect(session.history.join('\n')).toContain('k3-a login:')
      session.close()
    } finally { await one.running.close() }
  })
})
