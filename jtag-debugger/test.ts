/**
 * The jtag-debugger module, against a real BoardLab and fake hardware:
 *
 * - a debugger is a *resource*, not a board slot: marking it attached records a wiring fact and takes no lock;
 * - one debugger is attached to one board at a time (a second attach is refused, detach frees it);
 * - a debugger id that is not configured is refused, naming the ones that are;
 * - the shell endpoints refuse to open for a debugger that is not attached, and an empty command is refused;
 * - `shellCommand` builds a local `target remote` when the shell is on the board host, a remote pipe over `ssh -W`
 *   when it is on another machine, and honours a configured `relay`;
 * - `sendKeys` writes text literally and turns Ctrl-C into tmux's `C-c` key;
 * - `parseTargets` reads openocd's targets table.
 *
 * The module reaches its hosts over ssh; the tests never let it: every attach here goes to a host the fake ssh cannot
 * reach, and what is checked is the module's own state and the shape of what it builds. No test touches hardware.
 */
import { describe, expect, it, beforeAll, afterAll } from 'vitest'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from 'boardlab-core/core/db.ts'
import { BoardLab } from 'boardlab-core/core/lab.ts'
import { module as jtagDebugger, parseTargets, readHosts, sendKeys, shellCommand, sshRun, useControl } from './index.ts'
import { replyOf, snapshot } from './shell.ts'
import * as jtagModule from './index.ts'

const dirs: string[] = []
function dir(): string {
  const made = mkdtempSync(join(tmpdir(), 'boardlab-jtag-'))
  dirs.push(made)
  return made
}
process.on('exit', () => { for (const made of dirs) rmSync(made, { recursive: true, force: true }) })

/**
 * A fake `ssh` first on PATH: it logs its argv and answers as a host that took the command — a tmux probe finds its
 * session, a capture answers gdb's prompt. Nothing leaves this machine.
 */
function fakeSsh(): { log: () => string[], dir: string } {
  const made = mkdtempSync(join(tmpdir(), 'boardlab-jtag-ssh-'))
  dirs.push(made)
  const log = join(made, 'calls.log')
  const ssh = join(made, 'ssh')
  writeFileSync(ssh, [
    '#!/bin/sh',
    `printf '%s\n' "$*" >> '${log}'`,
    'case "$*" in',
    '  *capture-pane*) printf "The target architecture is set to \\"riscv:rv64\\".\\nRemote debugging using 127.0.0.1:3340\\n0xffffffff80e56de8 in ?? ()\\n(gdb) \\n" ;;',
    'esac',
    'exit 0',
  ].join('\n'))
  chmodSync(ssh, 0o755)
  return { log: () => { try { return readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) } catch { return [] } }, dir: made }
}

let fake = fakeSsh()

const SSH = { id: 'k3-75', ssh: 'root@board-host', tcl: '127.0.0.1:16663', gdb: '127.0.0.1:3340' }
let savedPath = ''

function lab(name: string, hosts: unknown[] = [{ ...SSH, shellOn: 'pan@build' }], timings?: Record<string, number>): BoardLab {
  const made = new BoardLab({ db: openDatabase(join(dir(), `${name}.sqlite`)), now: () => Date.parse('2026-12-03T10:00:00Z') })
  made.boards.add('user:dana', { name: 'board-1', slot: 1 } as never)
  made.boards.add('user:dana', { name: 'board-2', slot: 2 } as never)
  made.use(jtagDebugger({ hosts, ...(timings ? { timings } : {}) } as never))
  return made
}

async function call(made: BoardLab, method: 'GET' | 'POST', path: string, body: Record<string, unknown> = {}, holder = 'user:dana'): Promise<any> {
  const url = new URL(path, 'http://boardd')
  const found = made.api.match(method, url.pathname)
  if (!found) throw new Error(`no ${method} ${url.pathname}`)
  return found.endpoint.handle({ query: url.searchParams, params: found.params, body, caller: { holder, local: true } } as never)
}

beforeAll(() => { savedPath = process.env.PATH ?? ''; process.env.PATH = `${fake.dir}:${savedPath}` })
afterAll(() => { process.env.PATH = savedPath })

describe('parseTargets', () => {
  it('reads the targets table openocd prints', () => {
    const table = [
      '    TargetName         Type       Endian TapName            State       ',
      '--  ------------------ ---------- ------ ---------------- ------------',
      ' 0  k3.x100.0          riscv      little k3.cpu             halted',
      '15* k3.a100.15         riscv      little k3.cpu             running',
    ].join('\n')
    expect(parseTargets(table)).toEqual([
      { name: 'k3.x100.0', state: 'halted' },
      { name: 'k3.a100.15', state: 'running' },
    ])
  })

  it('reads nothing from text that is not a table', () => {
    expect(parseTargets('error: no targets')).toEqual([])
  })
})

describe('shellCommand', () => {
  it('attaches locally when the shell is on the board host', () => {
    const command = shellCommand(SSH)
    expect(command).toContain('gdb-multiarch')
    expect(command).toContain(`'target remote 127.0.0.1:3340'`)
    expect(command).not.toContain('ssh')
  })

  it('reaches the probe over a remote pipe when the shell is elsewhere', () => {
    const command = shellCommand({ ...SSH, shellOn: 'pan@build', gdbBin: '/opt/riscv-gdb' })
    expect(command).toContain('/opt/riscv-gdb')
    expect(command).toContain('target remote | ssh -o BatchMode=yes')
    expect(command).toContain('-W 127.0.0.1:3340 root@board-host')
  })

  it('uses a configured relay, with {port} substituted', () => {
    const command = shellCommand({ ...SSH, gdb: '127.0.0.1:3350', shellOn: 'pan@build', relay: 'my-relay --to {port}' })
    expect(command).toContain('target remote | my-relay --to 3350')
  })

  it('selects a target when one is named', () => {
    expect(shellCommand({ ...SSH, target: 'k3.x100.0' })).toContain(`'thread k3.x100.0'`)
  })
})

describe('sendKeys', () => {
  it('sends text literally', () => {
    expect(sendKeys('s', 'p/x $pc')).toBe("tmux -L boardlab-jtag send-keys -t s -l 'p/x $pc'")
  })

  it('turns Ctrl-C into the key tmux turns into an interrupt', () => {
    expect(sendKeys('s', '\u0003')).toBe('tmux -L boardlab-jtag send-keys -t s C-c')
  })

  it('splits text around a control byte, keeping the text as it was', () => {
    expect(sendKeys('s', 'abc\u0003def')).toBe("tmux -L boardlab-jtag send-keys -t s -l 'abc' C-c -l 'def'")
  })

  it('quotes a single quote in text', () => {
    expect(sendKeys('s', `it's`)).toContain(`-l 'it'\\''s'`)
  })
})

describe('a snapshot of a running board', () => {
  // A fake ssh that answers the TCL script as OpenOCD's TCL server does: the host's own output is whatever this prints.
  // `targets` says what the harts are doing; a `halt` turns them stopped, a `resume` running again.
  function tclHost(): { log: () => string[], restore: () => void } {
    const made = mkdtempSync(join(tmpdir(), 'boardlab-jtag-tcl-'))
    dirs.push(made)
    const log = join(made, 'calls.log'), ssh = join(made, 'ssh')
    writeFileSync(ssh, [
      '#!/bin/sh',
      `printf '%s\n' "$*" >> '${log}'`,
      `case "$*" in`,
      // The script travels in one argv: what it asks is read from it.
      '  *halt*) echo "halted" ;;',
      '  *resume*) echo "resumed" ;;',
      '  *targets*) case "$*" in *halt*|*resume*) echo "ok";; *) printf "    0  k3.x100.0  riscv   64  #0  running\n";; esac ;;',
      'esac',
      'exit 0',
    ].join('\n'))
    chmodSync(ssh, 0o755)
    const previous = process.env.PATH
    process.env.PATH = `${made}:${previous ?? ''}`
    return { log: () => { try { return readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) } catch { return [] } }, restore: () => { process.env.PATH = previous ?? '' } }
  }

  it('halts a running target for the read, and starts it again afterwards', async () => {
    const host = tclHost()
    try {
      const snap = await snapshot({ ...SSH })
      expect(snap.reachable).toBe(true)
      expect(snap.halts).toBe(1)
      const said = host.log().join('\n')
      expect(said).toContain('halt')
      expect(said).toContain('resume')
      // The resume comes after the registers were read, so a board is never left stopped by a snapshot.
      expect(said.lastIndexOf('halt')).toBeLessThan(said.lastIndexOf('resume'))
    } finally { host.restore() }
  }, 20_000)
})

describe('a snapshot of a probe that is not there', () => {
  it('says the probe is gone when every target is tap-disabled, and reads no registers', async () => {
    // What OpenOCD answers after the JTAG device is unplugged: it still runs, and still lists its targets — all disabled.
    const made = mkdtempSync(join(tmpdir(), 'boardlab-jtag-gone-'))
    dirs.push(made)
    const ssh = join(made, 'ssh')
    writeFileSync(ssh, [
      '#!/bin/sh',
      'case "$*" in',
      '  *python3*) printf "    TargetName         Type       Endian TapName            State       \\n--  ------------------ ---------- ------ ---------------- ------------\\n 0  k3.x100.0          riscv      little k3.cpu             tap-disabled\\n 1  k3.a100.8          riscv      little k3.cpu             tap-disabled\\n" ;;',
      'esac',
      'exit 0',
    ].join('\n'))
    chmodSync(ssh, 0o755)
    const previous = process.env.PATH
    process.env.PATH = `${made}:${previous ?? ''}`
    try {
      const snap = await snapshot({ ...SSH })
      expect(snap.reachable).toBe(true)
      expect(snap.probe).toBe('gone')
      expect(snap.probeReason).toBe('tap-disabled')
      expect(snap.registers).toEqual([])
      // Nothing was halted to read: there is no target to halt.
      expect(snap.halts).toBe(0)
    } finally { process.env.PATH = previous ?? '' }
  })
})

describe('ssh connections', () => {
  it('reuses one connection per machine when given a directory for its sockets', async () => {
    useControl('/tmp/jtag-ssh-test')
    await sshRun(SSH, 'true').catch(() => {})
    useControl('')
    const line = fake.log().filter(item => item.includes('true')).at(-1) ?? ''
    expect(line).toContain('ControlMaster=auto')
    expect(line).toContain('ControlPath=/tmp/jtag-ssh-test/%C')
    expect(line).toContain('ControlPersist=120')
  })

  it('starts from a fresh handshake when it has no directory', async () => {
    await sshRun(SSH, 'true').catch(() => {})
    const line = fake.log().filter(item => item.includes('true')).at(-1) ?? ''
    expect(line).not.toContain('ControlMaster')
  })
})

describe('the settings', () => {
  it('loads with no hosts at all, so the page can say what to add', () => {
    expect(readHosts({ hosts: [] }, {})).toEqual([])
  })

  it('loads the way a market loader calls it: the factory with no argument, then setup with an empty config', async () => {
    // `core/src/server/markets.ts` does `typeof exported === 'function' ? exported() : exported`: a module whose factory
    // needed its settings argument failed setup for every ordinary install, taking the page's instructions with it.
    const factory = (jtagModule as { default?: unknown, module: unknown }).module ?? (jtagModule as { default?: unknown }).default
    expect(typeof factory).toBe('function')
    const made = (factory as (settings?: unknown) => { setup: (lab: unknown, ctx: unknown) => unknown })()
    const lab = new BoardLab({ db: openDatabase(join(dir(), 'market-loader.sqlite')) })
    lab.boards.add('user:dana', { name: 'board-1', slot: 1 } as never)
    const ctx = { config: {}, stateDir: dir(), log: () => {}, effect: () => () => {}, on: () => () => {}, provide: (name: string, value: unknown) => value, service: () => ({}), shipped: () => null, timing: {}, configFile: null, release: { version: '0.0.0', revision: 'x' }, id: 'jtag-debugger' }
    expect(() => made.setup(lab, ctx)).not.toThrow()
    const answer = await call(lab, 'GET', '/api/jtag/debuggers')
    expect(answer.debuggers).toEqual([])
  })

  it('leaves out an entry that cannot be reached or chosen, and says so', () => {
    const said: string[] = []
    const hosts = readHosts({ hosts: [] }, { hosts: [{ id: 'k3-75', ssh: 'root@h', tcl: '', gdb: '' }, { id: '', ssh: 'root@h' }, {}] }, line => said.push(line))
    expect(hosts).toHaveLength(1)
    expect(hosts[0]).toMatchObject({ id: 'k3-75', tcl: '127.0.0.1:16663', gdb: '127.0.0.1:3340' })
    // Each entry names what it is missing, by the line it came from.
    expect(said.join('\n')).toContain('第 2 个 hosts 项没有 id')
    expect(said.join('\n')).toContain('第 3 个 hosts 项没有 id、ssh')
  })

  it('leaves out a duplicate id, and a port that is not host:port', () => {
    const said: string[] = []
    const hosts = readHosts({ hosts: [] }, { hosts: [
      { id: 'k3-75', ssh: 'root@a', tcl: '127.0.0.1:16663', gdb: '127.0.0.1:3340' },
      { id: 'k3-75', ssh: 'root@b' },
      { id: 'k3-76', ssh: 'root@c', tcl: 'nonsense', gdb: '127.0.0.1:3341' },
      { id: 'k3-77', ssh: 'root@d', tcl: '[::1]:16663', gdb: '127.0.0.1:3342' },
    ] }, line => said.push(line))
    // One id is one debugger; a port nothing can connect to is not a debugger either; an IPv6 literal is one.
    expect(hosts.map(host => host.id)).toEqual(['k3-75', 'k3-77'])
    expect(said.join('\n')).toContain('第 2 个 hosts 项的 id k3-75 和前面重复')
    expect(said.join('\n')).toContain('第 3 个 hosts 项的 tcl 不是 host:port')
  })
})

describe('a debugger is a resource, not a slot', () => {
  it('is idle until marked attached, then says which board it is wired to', async () => {
    const made = lab('attach-lists')
    expect((await call(made, 'GET', '/api/jtag/debuggers')).debuggers[0]).toMatchObject({ id: 'k3-75', state: 'idle', attached: null })
    await call(made, 'POST', '/api/jtag/attach', { debugger: 'k3-75', board: 'board-1', purpose: 'test' })
    expect((await call(made, 'GET', '/api/jtag/debuggers')).debuggers[0]).toMatchObject({ state: 'attached', attached: 'board-1' })
  })

  it('takes no lock: someone holding nothing may still mark it attached', async () => {
    const made = lab('attach-no-lock')
    await call(made, 'POST', '/api/jtag/attach', { debugger: 'k3-75', board: 'board-1', purpose: 'test' }, 'user:other')
    expect((await call(made, 'GET', '/api/jtag/debuggers')).debuggers[0].holder).toBe('user:other')
    expect(made.locks.held('board-1')).toBeNull()
  })

  it('refuses a second board while attached, and frees it on detach', async () => {
    const made = lab('attach-conflict')
    await call(made, 'POST', '/api/jtag/attach', { debugger: 'k3-75', board: 'board-1', purpose: 'test' })
    await expect(call(made, 'POST', '/api/jtag/attach', { debugger: 'k3-75', board: 'board-2', purpose: 'test' })).rejects.toThrow(/已经接在 board-1/)
    await call(made, 'POST', '/api/jtag/detach', { debugger: 'k3-75' })
    expect((await call(made, 'POST', '/api/jtag/attach', { debugger: 'k3-75', board: 'board-2', purpose: 'test' })).attachment).toMatchObject({ board: 'board-2' })
  })

  it('refuses a board that is not there and a debugger that is not configured', async () => {
    const made = lab('attach-refusals')
    await expect(call(made, 'POST', '/api/jtag/attach', { debugger: 'k3-75', board: 'nope', purpose: 't' })).rejects.toThrow(/没有板子 nope/)
    await expect(call(made, 'POST', '/api/jtag/attach', { debugger: 'nope', board: 'board-1', purpose: 't' })).rejects.toThrow(/没有调试器 nope（有：k3-75）/)
  })
})

describe('the debuggers answer', () => {
  it('returns at once, saying a snapshot is still being read, and refreshes behind it', async () => {
    // The fake ssh answers `targets` only when asked for a capture; give this test an answer that names targets (and
    // put the shared fake back afterwards, so the tests after this one see what they expect).
    const script = join(fake.dir, 'ssh')
    const original = readFileSync(script, 'utf8')
    writeFileSync(script, [
      '#!/bin/sh',
      `printf '%s\n' "$*" >> '${fake.dir}/calls.log'`,
      'case "$*" in',
      '  *python3*reg*) printf "pc: 0xffffffff80e56de8\n" ;;',
      '  *python3*) printf "    TargetName         Type       Endian TapName            State       \n--  ------------------ ---------- ------ ---------------- ------------\n 0  k3.x100.0          riscv      little k3.cpu             halted\n" ;;',
      'esac',
      'exit 0',
    ].join('\n'))
    try {
      const made = lab('snapshot-fresh')
      const started = Date.now()
      const first = await call(made, 'GET', '/api/jtag/debuggers')
      // The fake ssh answers at once, so this mostly pins the shape: the first answer does not wait for a host read.
      expect(Date.now() - started).toBeLessThan(2000)
      expect(first.snapshots[0]).toMatchObject({ host: 'k3-75', reading: true })
      // The read that was started behind it lands in the cache for the next draw.
      let next = first
      for (let i = 0; i < 50 && next.snapshots[0].reading; i++) { await new Promise(resolve => setTimeout(resolve, 20)); next = await call(made, 'GET', '/api/jtag/debuggers') }
      expect(next.snapshots[0].reading).toBeUndefined()
      expect(next.snapshots[0].targets.length).toBeGreaterThan(0)
    } finally { writeFileSync(script, original) }
  })
})

describe('a board that goes away', () => {
  it('takes its debugger back to idle, and ends the gdb holding the probe', async () => {
    const made = lab('reap')
    await call(made, 'POST', '/api/jtag/attach', { debugger: 'k3-75', board: 'board-1', purpose: 't' })
    // The board is removed from the lab (its slot emptied, the lab reconfigured): the wiring record cannot outlive it.
    made.kernel.db.prepare('DELETE FROM boards WHERE name=?').run('board-1')
    // A restart of the module is what reaps, and a second lab over the same database is the same as boardd starting.
    const again = new BoardLab({ db: made.kernel.db, now: () => Date.parse('2026-12-03T10:00:00Z') })
    if (!again.boards.list().some(item => item.name === 'board-2')) again.boards.add('user:dana', { name: 'board-2', slot: 2 } as never)
    again.use(jtagDebugger({ hosts: [{ ...SSH, shellOn: 'pan@build' }] } as never))
    expect((await call(again, 'GET', '/api/jtag/debuggers')).debuggers[0]).toMatchObject({ state: 'idle', attached: null })
  })
})

describe('the shell stream', () => {
  /** Start the stream endpoint by hand with a real AbortController, the way the HTTP layer does. */
  const open = (made: BoardLab, id = 'k3-75') => {
    const found = made.api.match('GET', '/api/jtag/shell/stream')!
    const stream = found.endpoint.handle({ query: new URLSearchParams({ id, rows: '30', cols: '100' }), params: found.params, body: {}, caller: { holder: 'user:dana', local: true } } as never) as { start: (emit: any, end: any, signal: AbortSignal) => void }
    const lines: string[] = [], stop = new AbortController()
    const done = stream.start((name: string, data: unknown) => { if (name === 'output') lines.push(String(data)) }, () => {}, stop.signal)
    return { lines, close: () => stop.abort(), done }
  }
  const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

  it('keeps the one ssh while a page is still watching, and lets it go when the last page leaves', async () => {
    // The attach ssh is the pty a page's screen runs on: here it stays up (a real one does), so the module sees it as
    // alive and never retries it — what is counted is replacement, not a reconnect after a crash.
    const script = join(fake.dir, 'ssh')
    const original = readFileSync(script, 'utf8')
    writeFileSync(script, [
      '#!/bin/sh',
      `printf '%s\\n' "$*" >> '${fake.dir}/calls.log'`,
      'case "$*" in',
      '  *-tt*) sleep 30 ;;',
      'esac',
      'exit 0',
    ].join('\n'))
    try {
      const made = lab('stream-viewers')
      await call(made, 'POST', '/api/jtag/attach', { debugger: 'k3-75', board: 'board-1', purpose: 't' })
      const spawns = () => fake.log().filter(line => line.includes('-tt') && line.includes('attach -t')).length
      const one = open(made)
      await wait(300)
      expect(spawns()).toBe(1)
      // A second page shares the screen it is already inside instead of replacing it.
      const two = open(made)
      await wait(300)
      expect(spawns()).toBe(1)
      one.close(); await wait(50)
      // One page still watching: still shared, still not replaced.
      expect(spawns()).toBe(1)
      two.close()
    } finally { writeFileSync(script, original) }
  })
})

describe('the shell endpoints', () => {
  it('refuse a debugger that is not attached', async () => {
    const made = lab('shell-unattached')
    await expect(call(made, 'GET', '/api/jtag/shell/stream?id=k3-75&rows=30&cols=100')).rejects.toThrow(/没有接在板子上/)
    await expect(call(made, 'POST', '/api/jtag/shell/command', { debugger: 'k3-75', command: 'p/x $pc' })).rejects.toThrow(/没有接在板子上/)
  })

  it('refuse an empty command, once the caller holds the board', async () => {
    const made = lab('shell-empty')
    await call(made, 'POST', '/api/jtag/attach', { debugger: 'k3-75', board: 'board-1', purpose: 't' })
    made.locks.grant('board-1', 'user:dana', 'debugging')
    await expect(call(made, 'POST', '/api/jtag/shell/command', { debugger: 'k3-75', command: '' })).rejects.toThrow(/要发一句命令/)
  })

  it('drive the core for the board\'s holder on an agent, and for a person at the bench directly', async () => {
    // Reading the screen is watching a board (no lock); a command, a keystroke and a restart halt cores and stop
    // OpenOCD. An agent shares the bench, so it proves the board's lock; a person standing at the probe drives it as
    // they like — the probe is a fixture, and they came to look at the board.
    const made = lab('shell-lock')
    await call(made, 'POST', '/api/jtag/attach', { debugger: 'k3-75', board: 'board-1', purpose: 't' })
    await expect(call(made, 'POST', '/api/jtag/shell/command', { debugger: 'k3-75', command: 'p/x $pc' }, 'claude:someone')).rejects.toThrow(/请先拿 board-1 的锁/)
    await expect(call(made, 'POST', '/api/jtag/shell/input', { id: 'k3-75', data: 'continue\n' }, 'claude:someone')).rejects.toThrow(/请先拿 board-1 的锁/)
    // Someone else's lock is not theirs either.
    made.locks.grant('board-1', 'claude:other', 'theirs')
    await expect(call(made, 'POST', '/api/jtag/shell/input', { id: 'k3-75', data: 'c\n' }, 'claude:someone')).rejects.toThrow(/正被 claude:other 使用/)
    // A person (no `claude:`/`codex:` prefix) is not held behind the lock: the page's own click is theirs.
    expect((await call(made, 'POST', '/api/jtag/shell/command', { debugger: 'k3-75', command: 'p/x $pc' }, 'user:dana')).output).toContain('0xffffffff80e56de8')
    // Restarting OpenOCD takes no lock at all: it is the probe being re-plugged, not the board being driven.
    await expect(call(made, 'POST', '/api/jtag/shell/reset', { debugger: 'k3-75' })).resolves.toMatchObject({ ok: true })
  })

  it('treat a resize with no shell running as a no-op, and refuse a reset that is not attached', async () => {
    const made = lab('shell-resize')
    expect(await call(made, 'POST', '/api/jtag/shell/resize', { id: 'k3-75', rows: 20, cols: 80 })).toEqual({ ok: true })
    await expect(call(made, 'POST', '/api/jtag/shell/reset', { debugger: 'k3-75' })).rejects.toThrow(/没有接在板子上/)
  })

  it('read OpenOCD\'s log from its file, as lines, without a pty', async () => {
    // The page shows what OpenOCD itself said (the tap chain errors): a read of the file its output is redirected to.
    const made = lab('openocd-log', [{ ...SSH, openocdLog: '/tmp/jtag-oc.log' }])
    await call(made, 'POST', '/api/jtag/attach', { debugger: 'k3-75', board: 'board-1', purpose: 't' })
    const script = join(fake.dir, 'ssh')
    const original = readFileSync(script, 'utf8')
    let tailCalls = 0
    writeFileSync(script, [
      '#!/bin/sh',
      `printf '%s\\n' "$*" >> '${fake.dir}/calls.log'`,
      'case "$*" in',
      '  *tail\\ -n\\ 300*) printf "Error: JTAG scan chain interrogation failed: all ones\\nInfo : clock speed 2000 kHz\\n" ;;',
      '  *stat*) printf "67\\n" ;;',
      '  *tail\\ -c*) tailCalls=$(cat /tmp/jtag-oc-tail 2>/dev/null || echo 0); echo $((tailCalls+1)) > /tmp/jtag-oc-tail; if [ "$tailCalls" -lt 1 ]; then printf "Error: post.unknown: IR capture error\\n"; fi ;;',
      'esac',
      'exit 0',
    ].join('\n'))
    rmSync('/tmp/jtag-oc-tail', { force: true })
    try {
      const found = made.api.match('GET', '/api/jtag/openocd/log')!
      const stream = found.endpoint.handle({ query: new URLSearchParams({ debugger: 'k3-75' }), params: found.params, body: {}, caller: { holder: 'user:dana', local: true } } as never) as { start: (emit: any, end: any, signal: AbortSignal) => void }
      const lines: string[] = [], stop = new AbortController()
      const running = stream.start((name: string, data: unknown) => { if (name === 'line') lines.push(String(data)) }, () => {}, stop.signal)
      await new Promise(resolve => setTimeout(resolve, 3200))
      stop.abort()
      await running
      // The file it reads is the configured one, over ssh, and the lines are OpenOCD's own.
      expect(fake.log().some(line => line.includes('tail -n 300') && line.includes('/tmp/jtag-oc.log'))).toBe(true)
      expect(lines.join('\n')).toContain('JTAG scan chain interrogation failed: all ones')
      expect(lines.join('\n')).toContain('clock speed 2000 kHz')
    } finally {
      writeFileSync(script, original)
      rmSync('/tmp/jtag-oc-tail', { force: true })
    }
  }, 15_000)
})

describe('which machine the shell runs on', () => {
  it('is shellOn when configured, the board host otherwise', async () => {
    expect((await call(lab('shell-on'), 'GET', '/api/jtag/debuggers')).debuggers[0].shellOn).toBe('pan@build')
    expect((await call(lab('shell-default', [SSH]), 'GET', '/api/jtag/debuggers')).debuggers[0].shellOn).toBe('root@board-host')
  })

  it('starts the session on the shell host, never writing to the board host\'s tmux', async () => {
    const made = lab('ssh-destinations')
    await expect(call(made, 'POST', '/api/jtag/attach', { debugger: 'k3-75', board: 'board-1', purpose: 't' })).resolves.toBeTruthy()
    // Each logged run is `<ssh opts> <destination> <command>`; the destination is its first word with an `@`.
    const destination = (line: string) => line.split(/\s+/).filter(Boolean).find(word => word.includes('@')) ?? ''
    const lines = fake.log()
    // A tmux command goes to the shell's machine, never to the board host; gdb is never started on the board host.
    const tmuxLines = lines.filter(line => line.includes('tmux -L'))
    expect(tmuxLines.length).toBeGreaterThan(0)
    expect(lines.filter(line => line.includes('tmux -L') && destination(line) === 'root@board-host' && line.includes('new-session'))).toEqual([])
    expect(tmuxLines.filter(line => line.includes('new-session')).every(line => destination(line) === 'pan@build')).toBe(true)
    // The board host is still the one asked for the target state (`targets` over its TCL port): the split is real.
    expect(lines.some(line => destination(line) === 'root@board-host' && line.includes('python3'))).toBe(true)
  })
})

describe('reading back what gdb printed', () => {
  it('takes the lines between the echo of the command and the prompt after it', () => {
    const screen = ['(gdb) p/x $pc', '$1 = 0xffffffff80e56de8', '(gdb) ', ''].join('\n')
    expect(replyOf(screen, 'p/x $pc')).toBe('$1 = 0xffffffff80e56de8')
    // Old commands stay in the pane's scrollback: the last echo is the one this command wrote.
    const twice = ['(gdb) p/x $pc', '$1 = 0x1', '(gdb) p/x $pc', '$2 = 0x2', '(gdb) '].join('\n')
    expect(replyOf(twice, 'p/x $pc')).toBe('$2 = 0x2')
  })

  it('falls back to the tail of the pane when the command is not on it at all', () => {
    expect(replyOf('first\nsecond\nthird', 'something else')).toBe('first\nsecond\nthird')
  })
})

describe('the snapshot', () => {
  it('reads the first *halted* hart, not the lowest-numbered one', async () => {
    // On a K3 the lowest-numbered hart is often running while another is stopped: the stopped one is what a person asked
    // to see, and reporting no registers because hart 0 runs hides it.
    const script = join(fake.dir, 'ssh')
    const original = readFileSync(script, 'utf8')
    writeFileSync(script, [
      '#!/bin/sh',
      `printf '%s\\n' "$*" >> '${fake.dir}/calls.log'`,
      'case "$*" in',
      '  *python3*${STOPPED}*) printf "pc: 0x80001234\\n" ;;',
      '  *python3*) printf "    TargetName         Type       Endian TapName            State       \\n--  ------------------ ---------- ------ ---------------- ------------\\n 0  k3.x100.0          riscv      little k3.cpu             running\\n 5  k3.a100.1          riscv      little k3.cpu             halted\\n" ;;',
      'esac',
      'exit 0',
    ].join('\n').replace('${STOPPED}', 'k3.a100.1'))
    try {
      const made = lab('snapshot-halted', [SSH])
      const snap = await call(made, 'GET', '/api/jtag/snapshot?debugger=k3-75')
      expect(snap.targets).toHaveLength(2)
      expect(snap.registers.map((entry: { label: string }) => entry.label)).toContain('pc')
      // The TCL command asked for the stopped hart's registers, not hart 0's.
      expect(fake.log().some(line => line.includes('k3.a100.1') && line.includes('reg pc'))).toBe(true)
    } finally { writeFileSync(script, original) }
  })

  it('collects every register into one TCL reply, because only the last line of a script comes back', async () => {
    // OpenOCD's TCL server answers a script with the last line's value; a plain run of `reg` lines returned one register.
    const script = join(fake.dir, 'ssh')
    const original = readFileSync(script, 'utf8')
    writeFileSync(script, [
      '#!/bin/sh',
      `printf '%s\n' "$*" >> '${fake.dir}/calls.log'`,
      'case "$*" in',
      '  *python3*set\\ out*) printf "pc (/64): 0xffffffff80e56da0\\nsp (/64): 0xffffffc60017be20\\nra (/64): 0xffffffff80e58750\\nmcause (/64): 0x9\\nmstatus (/64): 0x0a000000a0\\n" ;;',
      '  *python3*) printf "    TargetName         Type       Endian TapName            State       \\n--  ------------------ ---------- ------ ---------------- ------------\\n 0  k3.x100.0          riscv      little k3.cpu             halted\\n" ;;',
      'esac',
      'exit 0',
    ].join('\n'))
    try {
      const made = lab('snapshot-collected', [SSH])
      const snap = await call(made, 'GET', '/api/jtag/snapshot?debugger=k3-75')
      expect(snap.registers.map((entry: { label: string }) => entry.label.split(' ')[0])).toEqual(['pc', 'sp', 'ra', 'mcause', 'mstatus'])
      // The script appends each answer and returns the whole string, so one reply carries all of them.
      expect(fake.log().some(line => line.includes('append out'))).toBe(true)
      expect(fake.log().some(line => line.includes('set out'))).toBe(true)
    } finally { writeFileSync(script, original) }
  })
})

describe('attaching', () => {
  it('takes a board by a slot reference, as lock and console do, and stores its name', async () => {
    const made = lab('attach-slot')
    // Slot 1 is board-1 in this lab.
    const done = await call(made, 'POST', '/api/jtag/attach', { debugger: 'k3-75', board: 'slot:1', purpose: 't' })
    expect(done.attachment.board).toBe('board-1')
    expect((await call(made, 'GET', '/api/jtag/debuggers')).debuggers[0].attached).toBe('board-1')
  })

  it('does not let an agent pull a debugger someone else wired', async () => {
    const made = lab('detach-owner')
    await call(made, 'POST', '/api/jtag/attach', { debugger: 'k3-75', board: 'board-1', purpose: 't' }, 'user:dana')
    await expect(call(made, 'POST', '/api/jtag/detach', { debugger: 'k3-75' }, 'claude:someone')).rejects.toThrow(/是 user:dana 接上的/)
    // A person at the bench may, and so may the board's holder.
    made.locks.grant('board-1', 'claude:holder', 'debugging')
    expect((await call(made, 'POST', '/api/jtag/detach', { debugger: 'k3-75' }, 'claude:holder')).detached).toMatchObject({ board: 'board-1' })
  })

  it('says an attached debugger whose shell nobody opened is starting, not live', async () => {
    const made = lab('gdb-status', [SSH])
    await call(made, 'POST', '/api/jtag/attach', { debugger: 'k3-75', board: 'board-1', purpose: 't' })
    const debuggerOf = (await call(made, 'GET', '/api/jtag/debuggers')).debuggers[0]
    // No page has opened the Shell tab: no screen is there to be `lost`, and none to be `live` either.
    expect(debuggerOf.gdb).toBe('starting')
  })
})
