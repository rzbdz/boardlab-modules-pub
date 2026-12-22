/**
 * How a boardctrl host event becomes lab news: what a `boardctrl watch` line tells boardd to re-list, and -- the point
 * of this file -- what it must NOT (a lease change, which boardd renews itself, would feed its own renewal back). And
 * the lease boardd keeps through the CLI: renewed while held, taken again when the host lost it, and said when the host
 * says somebody else holds it.
 */
import { describe, expect, it } from 'vitest'
import { join } from 'node:path'
import { openDatabase } from 'boardlab-core/core/db.ts'
import { BoardLab } from 'boardlab-core/core/lab.ts'
import { boardctrlLab, newsOf, type BoardctrlRunner } from './driver.ts'
import { dir, useTempDir } from '../test/bench.ts'

useTempDir()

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

/**
 * One boardctrl host whose CLI is faked. `acquire` keeps the token it is given (a renewal) or makes a new one (a lease
 * taken again), and refuses under another holder and for a token whose lease is gone; `release` lets go of the board
 * and names what it stopped.
 */
function lane() {
  const host = { token: 'old', owner: null as string | null, takes: [] as string[] }
  let args: string[] = []
  const value = (flag: string) => { const at = args.indexOf(flag); return at >= 0 ? args[at + 1] : undefined }
  const run: BoardctrlRunner = async argv => {
    args = argv
    const words = argv.filter(arg => !arg.startsWith('-'))
    if (words[0] === 'dut' && words[1] === 'list') return { code: 0, stdout: JSON.stringify({ ok: true, result: [{ id: 'k3-a', host: 'h1', slot: 's1', soc: 'k3', online: true, console: 'ttyUSB1', usb: 'usb:1-1' }] }), stderr: '' }
    if (words[0] === 'slot') return { code: 0, stdout: JSON.stringify({ ok: true, result: [] }), stderr: '' }
    if (words[0] === 'dut' && words[1] === 'acquire') {
      const holder = value('--holder')
      // Like the host: a lease under somebody else's name is refused (a conflict), and a token for a lease that is gone
      // with its TTL is refused as well (not leased any more) — boardd then takes a new one.
      if (host.owner && host.owner !== holder) return { code: 1, stdout: JSON.stringify({ ok: false, error: { code: 'conflict', message: 'k3-a is leased by someone else' } }), stderr: '' }
      if (!host.owner && value('--lease')) return { code: 1, stdout: JSON.stringify({ ok: false, error: { code: 'forbidden', message: 'k3-a is not leased (any more)' } }), stderr: '' }
      const token = value('--lease') ?? host.token
      host.token = token
      host.owner = holder ?? null
      host.takes.push(`${holder} ${value('--lease') ?? 'new'}`)
      return { code: 0, stdout: JSON.stringify({ ok: true, result: { token } }), stderr: '' }
    }
    if (words[0] === 'dut' && words[1] === 'release') {
      host.owner = null
      return { code: 0, stdout: JSON.stringify({ ok: true, result: { released: true, sessions_stopped: ['console'] } }), stderr: '' }
    }
    return { code: 0, stdout: JSON.stringify({ ok: true, result: {} }), stderr: '' }
  }
  const lab = new BoardLab({ db: openDatabase(join(dir, 'b.sqlite')) })
  lab.backends.register('boardctrl', boardctrlLab({ run }))
  return { lab, host }
}

describe('the lease boardd keeps on a host through the boardctrl CLI', () => {
  it('renews the token it holds, takes a new one when the host lost it, and reports one somebody else holds', async () => {
    const { lab, host } = lane()
    await lab.backends.configure('user:alice', 'boardctrl', { enabled: true, url: 'http://lab.test:8080', username: '', password: 'tok', devices: '' })
    await lab.backends.sync('boardctrl')
    await lab.locks.lock('boardctrl-k3-a', 'user:alice', '调试')
    await lab.locks.settle('boardctrl-k3-a')
    expect(host.owner).toBe('boardlab:user:alice')
    expect(host.token).toBe('old')
    // Renewed with the token it holds, not with a new one.
    await lab.locks.settle('boardctrl-k3-a')
    expect(host.takes.at(-1)).toBe('boardlab:user:alice old')
    // The host lost it (its TTL ran out while boardd was away): taken again, and boardd keeps what the host gave.
    host.owner = null; host.token = 'fresh'
    await lab.locks.settle('boardctrl-k3-a')
    expect(host.takes.at(-1)).toBe('boardlab:user:alice new')
    expect(lab.boards.get('boardctrl-k3-a').lab?.leaseError).toBeNull()
    // The token changed under a lock boardd still holds, and nobody renamed anything: the lease ran out while boardd was
    // away, so the board says so until the holder lets go.
    expect(lab.boards.get('boardctrl-k3-a').lab?.leaseLapsedAt).toMatch(/^\d{4}-/)
    // Somebody took it on the host in the meantime: boardd says so on the board rather than silently topping them.
    host.owner = 'user:bob'
    await lab.locks.settle('boardctrl-k3-a')
    expect(lab.boards.get('boardctrl-k3-a').lab?.leaseError).toMatch(/leased by someone else/)
    // And letting go gives it back, saying what the host stopped with it.
    host.owner = 'boardlab:user:alice'
    expect(await lab.locks.release('boardctrl-k3-a', { holder: 'user:alice', token: null })).toMatchObject({ sessions: ['console'] })
    expect(host.owner).toBeNull()
  })
})

describe('a backend\'s own words for a person, read where they are printed', () => {
  it('turns ACTION NEEDED into the ask core shows, names the request, and clears it when the person is done', async () => {
    // The core carries an ask (`Progress.notice`); this backend is the only one that reads boardctrl's words. What a
    // reset's output says reaches the page through that callback, with the request id it answers by.
    let printed = (_line: string) => {}
    const run: BoardctrlRunner = async (argv, options) => {
      const words = argv.filter(arg => !arg.startsWith('-'))
      const value = (flag: string) => { const at = argv.indexOf(flag); return at >= 0 ? argv[at + 1] : undefined }
      if (words[0] === 'dut' && words[1] === 'list') return { code: 0, stdout: JSON.stringify({ ok: true, result: [{ id: 'k3-a', host: 'h1', slot: 's1', soc: 'k3' }] }), stderr: '' }
      if (words[0] === 'slot') return { code: 0, stdout: JSON.stringify({ ok: true, result: [] }), stderr: '' }
      if (words[0] === 'dut' && words[1] === 'acquire') return { code: 0, stdout: JSON.stringify({ ok: true, result: { token: value('--lease') ?? 'tok-a' } }), stderr: '' }
      if (words[0] === 'dut' && words[1] === 'release') return { code: 0, stdout: JSON.stringify({ ok: true, result: { released: true } }), stderr: '' }
      if (words[0] === 'dut' && words[1] === 'status') return { code: 0, stdout: JSON.stringify({ ok: true, result: {} }), stderr: '' }
      if (words[0] === 'dut' && words[1] === 'reset') {
        // The host prints what a person is asked to do, then says when they did it: the words the driver reads.
        printed = options.onStderr ?? (() => {})
        printed('ACTION NEEDED: press RESET on slot-1 (request ab12cd34ef56)')
        printed('slot s1: confirmed by a person')
        return { code: 0, stdout: JSON.stringify({ ok: true, result: {} }), stderr: '' }
      }
      return { code: 0, stdout: JSON.stringify({ ok: true, result: {} }), stderr: '' }
    }
    const lab = new BoardLab({ db: openDatabase(join(dir, 'asks.sqlite')) })
    const backend = boardctrlLab({ run })
    lab.backends.register('boardctrl', backend)
    await lab.backends.configure('user:alice', 'boardctrl', { enabled: true, url: 'http://lab.test:8080', username: '', password: 'tok', devices: '' })
    await lab.backends.sync('boardctrl')
    await lab.locks.lock('boardctrl-k3-a', 'user:alice', '调试')
    const told: string[] = []
    lab.events.on('event', (event: { type: string, message?: string | null }) => { if (event.type === 'attention') told.push(String(event.message)) })
    await lab.relay.reset('boardctrl-k3-a', { holder: 'user:alice', token: null })
    expect(told).toContain('press RESET on slot-1')
    // The person answered: nothing asks any more.
    expect(lab.relay.attention('boardctrl-k3-a')).toBeNull()
    expect(printed).toBeTypeOf('function')
  })
})

describe('a file boot, as the host is asked to run it', () => {
  it('resets the board into download mode unless the call asks to continue into one already waiting', async () => {
    // The host skips its reset only when told; a boot that does not say so must reset, or a board in another state is
    // met as if it were in download mode. The lease and the waits go with every boot either way.
    const runs: string[][] = []
    const run: BoardctrlRunner = async argv => {
      if (argv.includes('boot') && argv.includes('--files')) runs.push(argv)
      return { code: 0, stdout: JSON.stringify({ ok: true, result: { lines: ['booted'] } }), stderr: '' }
    }
    const backend = boardctrlLab({ run })
    const config = { url: 'http://lab.test:8080', username: '', password: 'tok' } as never
    const at = { device: 'k3-a', lease: 'lease-1' } as never
    const timing = { firstMs: 8000, laterMs: 3000, waitMs: 20_000, pollMs: 500, stageMs: 300_000 }
    const files = [{ path: 'FSBL.bin', sha256: '' }, { path: 'Image.itb', sha256: '' }] as never
    expect(await backend.download!.boot!(config, at, files, timing)).toBe('booted')
    expect(await backend.download!.boot!(config, at, files, timing, undefined, true)).toBe('booted')
    expect(runs).toHaveLength(2)
    expect(runs[0]).not.toContain('--no-reset')
    expect(runs[1]).toContain('--no-reset')
    for (const argv of runs) {
      expect(argv.join(' ')).toContain('--files FSBL.bin Image.itb')
      expect(argv.join(' ')).toContain('--lease lease-1')
      expect(argv.join(' ')).toContain('--first-wait 8 --later-wait 3 --port-timeout 20')
    }
  })
})

describe('a late confirmation, on a host from before it settled one itself', () => {
  /**
   * The page shows 「我操作好了」 from the ask boardd holds, and a person may press it after the ask has ended (the board
   * arrived, they pressed twice, the host restarted). A host still on a tree from before boardctrl answered that as a
   * spent ask refuses `dut confirm` with `nothing is waiting for a person`; that refusal is the button boardd itself
   * showed being answered, so it is settled, not surfaced as a failure. A wrong request id while an ask IS waiting is a
   * different refusal and stays an error.
   */
  it('settles a click after the ask ended instead of failing it, and leaves a wrong id an error', async () => {
    const oldHost: BoardctrlRunner = async argv => {
      const words = argv.filter(arg => !arg.startsWith('-'))
      if (words[0] === 'dut' && words[1] === 'list') return { code: 0, stdout: JSON.stringify({ ok: true, result: [{ id: 'k3-a', host: 'h1', slot: 's1', soc: 'k3' }] }), stderr: '' }
      if (words[0] === 'slot') return { code: 0, stdout: JSON.stringify({ ok: true, result: [] }), stderr: '' }
      if (words[0] === 'dut' && words[1] === 'acquire') return { code: 0, stdout: JSON.stringify({ ok: true, result: { token: 'tok-a' } }), stderr: '' }
      if (words[0] === 'dut' && words[1] === 'confirm') {
        // The old host's refusal, as boardctrl's own error envelope carries it: the hint is its own words.
        const request = argv[argv.indexOf('--request') + 1]
        if (request === 'wrong-id-when-waiting') {
          return { code: 1, stdout: JSON.stringify({ ok: false, error: { code: 'not_found', message: 'k3-a: request wrong-id-when-waiting is not waiting for a person', hint: 'request ab12cd34ef56 is what k3-a waits for now; `boardctrl dut status` shows it' } }), stderr: '' }
        }
        return { code: 1, stdout: JSON.stringify({ ok: false, error: { code: 'not_found', message: 'k3-a: nothing is waiting for a person', hint: 'confirm only after boardctrl asked for an action (see `boardctrl dut status`)' } }), stderr: '' }
      }
      return { code: 0, stdout: JSON.stringify({ ok: true, result: {} }), stderr: '' }
    }
    const backend = boardctrlLab({ run: oldHost })
    const config = { url: 'http://lab.test:8080', username: '', password: 'tok' } as never
    // The click after the ask ended: settled, in words a person reads, not the host's refusal.
    const settled = await backend.relay.confirm!(config, { device: 'k3-a' } as never, '', 'ab12cd34ef56')
    expect(settled).toContain('已经没人等这一步了')
    expect(settled).toContain('ab12cd34ef56')
    // A wrong id while an ask IS waiting is the host's own refusal: it says what waits now, and is not swallowed.
    await expect(backend.relay.confirm!(config, { device: 'k3-a' } as never, '', 'wrong-id-when-waiting')).rejects.toThrow(/is not waiting for a person/)
  })
})


describe('a build plan and a boot, as the host is asked', () => {
  it('asks `dut boot --dry-run` for the steps of a boot plan and keeps the flash plan on its own method', async () => {
    // One `plan` for both boot and flash cannot exist on the same object (the later one won at runtime, so a boot plan
    // called the flash one with no progress and failed); each has its own name in the contract.
    const runs: string[][] = []
    const run: BoardctrlRunner = async argv => {
      runs.push(argv)
      const words = argv.filter(arg => !arg.startsWith('-'))
      if (words[0] === 'dut' && words[1] === 'boot' && argv.includes('--dry-run')) {
        return { code: 0, stdout: JSON.stringify({ ok: true, result: { dry_run: true, sdk: 'x', method: 'load', steps: [{ do: 'stage', command: 'fastboot -s usb:1-1 stage FSBL.bin', artifact: 'fsbl' }] } }), stderr: '' }
      }
      return { code: 0, stdout: JSON.stringify({ ok: true, result: {} }), stderr: '' }
    }
    const backend = boardctrlLab({ run })
    const config = { url: 'http://lab.test:8080', username: '', password: 'tok' } as never
    const at = { device: 'k3-a', lease: 'lease-1' } as never
    expect(backend.builds?.plan).toBeTypeOf('function')
    expect(backend.builds?.planPackage).toBeTypeOf('function')
    const steps = await backend.builds!.plan!(config, at, { sdk: 'x', method: 'load', variant: null, brk: null })
    expect(steps).toEqual([{ do: 'stage', command: 'fastboot -s usb:1-1 stage FSBL.bin', artifact: 'fsbl' }])
    expect(runs.at(-1)?.join(' ')).toContain('dut boot k3-a --sdk x --method load --dry-run')
    expect(runs.at(-1)).not.toContain('flash')
  })
})

describe('a host log query', () => {
  it('asks a meta query with --meta and names an unknown parameter as an older host', async () => {
    const { logArgs, newerQuery, olderHost } = await import('./logs.ts')
    expect(logArgs('d1', { meta: true })).toEqual(['dut', 'logs', 'd1', '--meta'])
    expect(newerQuery({ meta: true })).toBe(true)
    expect(olderHost(new Error("boardctrl dut logs: dut.logs: unknown parameter(s) ['meta']"))).toBe(true)
    expect(olderHost(new Error('connection refused'))).toBe(false)
    const { logMetaOf, oldMetaQuery } = await import('./logs.ts')
    expect(oldMetaQuery('k1-a')).toEqual(['dut', 'logs', 'k1-a', '--at', 'line:0', '--before', '0', '--after', '0'])
    expect(logMetaOf({ lines: ['first line'], positions: ['2026-12-15:0'], numbers: [0], total: 237_786, origin: '2026-12-15:0' }))
      .toMatchObject({ total: 237_786, base: 0, origin: '2026-12-15:0', matched: 237_786 })
  })
})


describe('boardctrl serial baud', () => {
  it('reads and switches a serial-mux console through dut pipe, rolling back on failure', async () => {
    const { PassThrough, Duplex } = await import('node:stream')
    const { encodeMessage, FrameDecoder } = await import('../serial-mux/client.ts')
    const state = { baud: 115200, pipes: 0, fail: false }
    const spawn = () => {
      state.pipes++
      const input = new PassThrough(), output = new PassThrough()
      const stream = new Duplex({
        read() {},
        write(chunk, _encoding, callback) { input.write(chunk); callback() },
        final(callback) { input.end(); callback() },
      })
      output.on('data', chunk => stream.push(chunk))
      const decoder = new FrameDecoder()
      input.on('data', chunk => {
        for (const message of decoder.push(chunk)) {
          if (message.type === 'hello') {
            output.write(encodeMessage({ type: 'hello_ack', alias: 'k3-a', device: '/dev/ttyUSB1', baud: state.baud, transport: 'serial' }))
            output.write(encodeMessage({ type: 'history', lines: [] }))
          } else if (message.type === 'set_baud') {
            const wanted = Number(message.baud)
            if (state.fail && wanted !== 115200 && wanted !== 921600) output.write(encodeMessage({ type: 'error', message: 'No serial device bound' }))
            else { state.baud = wanted; output.write(encodeMessage({ type: 'baud_ack', baud: wanted })) }
          }
        }
      })
      return { stream, stderr: () => '' }
    }
    const backend = boardctrlLab({
      run: async args => {
        if (args.includes('list')) return { code: 0, stdout: JSON.stringify({ ok: true, result: [{ id: 'k3-a', host: 'h1', console: 'ttyUSB1', console_provider: 'serial-mux' }] }), stderr: '' }
        return { code: 0, stdout: '{}', stderr: '' }
      },
      spawn,
    })
    const config = { url: 'http://lab.test:8080', username: '', password: '', jump: '' }
    const target = { board: 'k3-a', device: 'k3-a', lease: null, die: 'die0', usbPath: null, port: null, gate: null, baud: 115200 }
    const before = await backend.serial.config!(config, target)
    expect(before).toMatchObject({ supported: true, baud: 115200 })
    const result = await backend.serial.setBaud!(config, target, 921600)
    expect(result).toMatchObject({ verified: true, baud: 921600, previous: 115200 })
    expect(state.baud).toBe(921600)
    state.fail = true
    const rolled = await backend.serial.setBaud!(config, target, 1500000)
    expect(rolled).toMatchObject({ verified: false, rolledBack: true, baud: 921600 })
    expect(state.baud).toBe(921600)
  })

  it('reports a non-serial-mux console as unsupported and refuses to switch it', async () => {
    const backend = boardctrlLab({
      run: async args => {
        if (args.includes('list')) return { code: 0, stdout: JSON.stringify({ ok: true, result: [{ id: 'k3-a', host: 'h1', console: 'ttyUSB1', console_provider: 'debug-trace' }] }), stderr: '' }
        return { code: 0, stdout: '{}', stderr: '' }
      },
      spawn: () => { throw new Error('must not spawn dut pipe for an unsupported provider') },
    })
    const config = { url: 'http://lab.test:8080', username: '', password: '', jump: '' }
    const target = { board: 'k3-a', device: 'k3-a', lease: null, die: 'die0', usbPath: null, port: null, gate: null, baud: 115200 }
    expect(await backend.serial.config!(config, target)).toMatchObject({ supported: false })
    expect((await backend.serial.config!(config, target)).reason).toMatch(/debug-trace/)
    await expect(backend.serial.setBaud!(config, target, 921600)).rejects.toThrow(/debug-trace/)
  })
})

describe('boardctrl host log queries and boot slicing', () => {
  it('cuts the last N boots from the host\'s marks and reads the log from the first selected boot on', async () => {
    const { bootCut, logArgs, indexedQuery, bootMarksOf, forgetBootMarks, logRange } = await import('./logs.ts')
    const { BOOT_MARKS } = await import('boardlab')
    const marks: import('boardlab').BootMark[] = [...BOOT_MARKS, { id: 'rom', title: 'Boot ROM', pattern: 'sys: 0x10001200', flags: '', stage: 0, tone: 'rom' }]
    const marked = [0, 1, 2, 3, 4, 8, 9, 10, 11, 12].map((line, index) => ({ line, id: ['rom', 'spl', 'opensbi', 'uboot', 'linux', 'rom', 'spl', 'opensbi', 'uboot', 'linux'][index]! }))
    expect(bootCut(marked, marks, 1)).toBe(8)
    expect(bootCut(marked, marks, 2)).toBe(0)
    expect(bootCut(marked, marks, 9)).toBe(0)
    expect(bootCut([], marks, 1)).toBeNull()
    expect(indexedQuery({ boot: 1 })).toBe(true)
    expect(indexedQuery({})).toBe(false)
    expect(logArgs('k3-a', { marks, maxMarks: 100_000, fromLine: 8 })).toEqual(['dut', 'logs', 'k3-a', '--limit', '20000', '--marks', JSON.stringify(marks.map(({ id, pattern, flags }) => ({ id, pattern, flags: flags ?? '' }))), '--max-marks', '100000', '--from-line', '8'])
    // The host's answer becomes a log range with marks, positions, numbers, total, origin and hits.
    expect(logRange({ lines: ['x'], matched: 1, truncated: false, positions: ['d:0'], numbers: [0], total: 18, origin: 'd:0', marks: [{ line: 0, id: 'rom', text: 'x', position: 'd:0' }], marks_truncated: false }, false))
      .toMatchObject({ lines: ['x'], total: 18, base: 0, origin: 'd:0', marks: [{ line: 0, id: 'rom', text: 'x', position: 'd:0' }], marksTruncated: false })
    // Boot marks are cached per host and board, and asking again while fresh asks the host once; a failed ask is empty.
    forgetBootMarks()
    let asks = 0
    const ask = bootMarksOf(async () => { asks++; return { marks } })
    const config = { url: 'http://lab.test:8080', username: '', password: '' } as never
    expect(await ask(config, 'k3-a')).toEqual(marks)
    expect(await ask(config, 'k3-a')).toEqual(marks)
    expect(asks).toBe(1)
    expect(await ask(config, 'k1-b')).toEqual(marks)
    expect(asks).toBe(2)
    expect(await bootMarksOf(async () => { throw new Error('host down') })(config, 'dead')).toEqual([])
    forgetBootMarks()
  })

  it('cuts a boot through the boardctrl CLI: uses the marks core supplies, then reads the host log from that line', async () => {
    const { BOOT_MARKS, bootSliceLines } = await import('boardlab')
    const k3: import('boardlab').BootMark[] = [{ id: 'rom', title: 'Boot ROM', pattern: 'sys: 0x10001200', flags: '', stage: 0, tone: 'rom' }]
    const defs = [...BOOT_MARKS, ...k3]
    const lines = [
      'sys: 0x10001200', 'U-Boot SPL 2022.10', 'OpenSBI v1.3', 'U-Boot 2022.10 (x)', 'Linux version 6.6.0 (x)', 'first',
      'sys: 0x10001200', 'U-Boot SPL 2022.10', 'OpenSBI v1.3', 'U-Boot 2022.10 (x)', 'Linux version 6.6.0 (x)', 'second',
      'sys: 0x10001200', 'U-Boot SPL 2022.10', 'OpenSBI v1.3', 'U-Boot 2022.10 (x)', 'Linux version 6.6.0 (x)', 'third',
    ]
    const markedLines = [0, 1, 2, 3, 4, 6, 7, 8, 9, 10, 12, 13, 14, 15, 16].map(line => {
      const id = line % 6 === 0 ? 'rom' : [1, 7, 13].includes(line) ? 'spl' : [2, 8, 14].includes(line) ? 'opensbi' : [3, 9, 15].includes(line) ? 'uboot' : 'linux'
      return { line, id, text: lines[line]!, position: `2026-12-20:${line * 10}` }
    })
    const calls: string[][] = []
    const run: BoardctrlRunner = async argv => {
      calls.push(argv)
      if (argv.includes('list')) return { code: 0, stdout: JSON.stringify({ ok: true, result: [{ id: 'k3-a', host: 'h1', console: 'ttyUSB1', soc: 'k3', console_provider: 'serial-mux' }] }), stderr: '' }
      if (argv.includes('boot-marks')) return { code: 0, stdout: JSON.stringify({ ok: true, result: { marks: k3 } }), stderr: '' }
      if (argv.includes('--meta')) return { code: 0, stdout: JSON.stringify({ ok: true, result: { lines: [], matched: 18, total: 18, origin: '2026-12-20:0' } }), stderr: '' }
      if (argv.includes('--marks')) return { code: 0, stdout: JSON.stringify({ ok: true, result: argv.includes('--from-line') ? { lines: lines.slice(Number(argv[argv.indexOf('--from-line') + 1])), matched: 6, positions: [], numbers: [12, 13, 14, 15, 16, 17], total: 18, origin: '2026-12-20:0' } : { lines: [], matched: 0, marks: markedLines, marks_truncated: false } }), stderr: '' }
      const fromLine = Number(argv[argv.indexOf('--from-line') + 1] ?? 0)
      return { code: 0, stdout: JSON.stringify({ ok: true, result: { lines: lines.slice(fromLine), matched: lines.length - fromLine, positions: lines.slice(fromLine).map((_, at) => `2026-12-20:${(fromLine + at) * 10}`), numbers: lines.slice(fromLine).map((_, at) => fromLine + at), total: lines.length, origin: '2026-12-20:0' } }), stderr: '' }
    }
    const backend = boardctrlLab({ run, bin: join(dir, 'no-such-boardctrl') })
    const config = { url: 'http://lab.test:8080', username: '', password: '' } as never
    const target = { board: 'k3-a', device: 'k3-a', lease: null, die: 'die0', usbPath: null, port: 'h1:ttyUSB1', gate: null, baud: 115200 } as never
    const one = await backend.serial.logs!(config, target, { boot: 1, marks: defs, maxMarks: 100_000, limit: 20_000 })
    expect(one.lines).toEqual(lines.slice(12))
    expect(one.numbers).toEqual([12, 13, 14, 15, 16, 17])
    expect(one.total).toBe(18)
    expect(calls.some(argv => argv.includes('--from-line') && argv[argv.indexOf('--from-line') + 1] === '12')).toBe(true)
    // The core's boot marks were passed to the host's mark scan, without asking the host for its SoC marks.
    expect(calls.some(argv => argv.includes('boot-marks'))).toBe(false)
    const markedCall = calls.find(argv => argv.includes('--marks'))!
    expect(JSON.parse(markedCall[markedCall.indexOf('--marks') + 1]!)).toEqual(defs.map(({ id, pattern, flags }) => ({ id, pattern, flags: flags ?? '' })))
    // Without core-supplied marks the adapter asks the host for its SoC's boot marks (and caches them).
    const two = await backend.serial.logs!(config, target, { boot: 2 })
    expect(two.lines).toEqual(lines.slice(6))
    expect(calls.some(argv => argv.includes('boot-marks'))).toBe(true)
    expect(bootSliceLines(lines, defs, 3)).toEqual(bootSliceLines(lines, defs, 99))
  })

  it('ignores a host without --marks for the boot scan, falls back to the old host log, and refuses a truncated mark scan', async () => {
    const { BOOT_MARKS } = await import('boardlab')
    const k3: import('boardlab').BootMark[] = [{ id: 'rom', title: 'Boot ROM', pattern: 'sys: 0x10001200', flags: '', stage: 0, tone: 'rom' }]
    const lines = ['sys: 0x10001200', 'U-Boot SPL 2022.10', 'OpenSBI v1.3', 'U-Boot 2022.10 (x)', 'Linux version 6.6.0 (x)', 'first', 'sys: 0x10001200', 'U-Boot SPL 2022.10', 'OpenSBI v1.3', 'U-Boot 2022.10 (x)', 'Linux version 6.6.0 (x)', 'second']
    const oldRun: BoardctrlRunner = async argv => {
      if (argv.includes('--marks') || argv.includes('--from-line') || argv.includes('--meta')) {
        return { code: 1, stdout: JSON.stringify({ ok: false, error: { code: 'invalid', message: "unknown parameter(s) ['marks']" } }), stderr: '' }
      }
      if (argv.includes('list')) return { code: 0, stdout: JSON.stringify({ ok: true, result: [{ id: 'k3-a', host: 'h1', console: 'ttyUSB1', soc: 'k3' }] }), stderr: '' }
      if (argv.includes('boot-marks')) return { code: 0, stdout: JSON.stringify({ ok: true, result: { marks: [] } }), stderr: '' }
      return { code: 0, stdout: JSON.stringify({ ok: true, result: { lines, positions: lines.map((_, at) => `2026-12-20:${at * 10}`), numbers: lines.map((_, at) => at), total: lines.length, origin: '2026-12-20:0' } }), stderr: '' }
    }
    const backend = boardctrlLab({ run: oldRun, bin: join(dir, 'no-such-boardctrl') })
    const config = { url: 'http://lab.test:8080', username: '', password: '' } as never
    const target = { board: 'k3-a', device: 'k3-a', lease: null, die: 'die0', usbPath: null, port: null, gate: null, baud: 115200 } as never
    // The mark scan cannot ask an old host, so the boot cut is not applied, but the query is still answered from its
    // last lines by the old-host fallback (not an error from the missing --marks flag).
    const got = await backend.serial.logs!(config, target, { boot: 1 })
    expect(got.lines).toEqual(lines)
    // Truncated mark scan: refuse rather than pick a wrong boot.
    const many: BoardctrlRunner = async argv => {
      if (argv.includes('--marks')) return { code: 0, stdout: JSON.stringify({ ok: true, result: { lines: [], matched: 0, marks: [], marks_truncated: true } }), stderr: '' }
      if (argv.includes('boot-marks')) return { code: 0, stdout: JSON.stringify({ ok: true, result: { marks: k3 } }), stderr: '' }
      return { code: 0, stdout: JSON.stringify({ ok: true, result: { lines: [] } }), stderr: '' }
    }
    const refusing = boardctrlLab({ run: many, bin: join(dir, 'no-such-boardctrl') })
    await expect(refusing.serial.logs!(config, target, { boot: 1, marks: [...BOOT_MARKS, ...k3], maxMarks: 100_000 })).rejects.toThrow(/启动标记超过 100000/)
  })
})
