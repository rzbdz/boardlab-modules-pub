/**
 * feedback #127: `detach` (拔下 / `boardlab jtag detach`) releases the debugger's whole chain and says what it did.
 *
 * Against a fake ssh only (no hardware, no real openocd/gdb/tmux):
 * - the OpenOCD owning the configured TCL/GDB (and `extraPorts`) port is killed by its `ss -ltnp` PID, also one started
 *   by hand on an isolated port — never with a `pkill` pattern;
 * - a manual OpenOCD with the *same config* on another port is found by `/proc/<pid>/cmdline` and cleaned; one with a
 *   different config is left alone by `reset` and reported;
 * - leftover gdb and its ssh relay (`-W 127.0.0.1:<port>`) are killed by PID, on the shell host and (when different)
 *   the board host; an unrelated gdb for another port is not touched;
 * - the tmux sessions/server and the ssh control master are stopped;
 * - ports still held after the timeout are reported as occupied with their PIDs, not hidden;
 * - the detach result/record carries the cleanup report (killed / still occupied / failures), and an unattached
 *   debugger's leftover chain is still cleaned;
 * - after detach, attach works from a clean state.
 */
import { describe, expect, it, afterEach } from 'vitest'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { openDatabase } from 'boardlab-core/core/db.ts'
import { BoardLab } from 'boardlab-core/core/lab.ts'
import { module as jtagDebugger, cleanupReportLine, parseEstablished, parseListening } from './index.ts'
import { parseProcRows, openocdScanScript, gdbScanScript } from './procs.ts'

const dirs: string[] = []
function dir(): string {
  const made = mkdtempSync(join(tmpdir(), 'boardlab-jtag-detach-'))
  dirs.push(made)
  return made
}
afterEach(() => { for (const made of dirs.splice(0)) rmSync(made, { recursive: true, force: true }) })

const HOST = {
  id: 'k3-75', ssh: 'root@board-host', shellOn: 'pan@build', gdbBin: '/opt/riscv-gdb',
  tcl: '127.0.0.1:16663', gdb: '127.0.0.1:3340', extraPorts: ['127.0.0.1:16664', '127.0.0.1:3341'],
  openocd: '/opt/jtag/openocd -f /opt/jtag/run/k3.cfg', openocdLog: '/var/log/openocd-k3.log',
}

interface Proc { pid: number, kind: 'gdb' | 'relay' | 'openocd', argv: string[] }
interface Listener { port: string, pid: number, name: string }

/**
 * A fake host (python3 script on PATH named `ssh`) with scripted state in `state.json`:
 * `listeners`, `procs` (per machine), `clients`, `ignoreKill`, `openocdPid`; a signal removes a pid from listeners and
 * procs (models the process ending) unless `ignoreKill`.
 */
function host(options: { listeners?: string[], procs?: Record<string, Array<[number, string, string]>>, ignoreKill?: boolean, clients?: number, openocdPid?: string } = {}) {
  const state = dir()
  const logFile = join(state, 'calls.log')
  const stateFile = join(state, 'state.json')
  const ssh = join(state, 'ssh')
  const norm = (rows: Array<[number, string, string]>) => rows.map(([pid, kind, argv]) => ({ pid, kind, argv: String(argv).split(/\s+/) }))
  const initial = {
    listeners: (options.listeners ?? []).map(line => { const [port, pid, name] = line.split(':'); return { port, pid: Number(pid), name } }),
    procs: Object.fromEntries(Object.entries(options.procs ?? {}).map(([where, rows]) => [where, norm(rows)])),
    clients: options.clients ?? 0,
    ignoreKill: !!options.ignoreKill,
    openocdPid: options.openocdPid ?? '',
  }
  writeFileSync(stateFile, JSON.stringify(initial))
  writeFileSync(stateFile + '.orig', JSON.stringify(initial))
  writeFileSync(ssh, [
    '#!' + process.execPath,
    'const fs = require("node:fs")',
    `const S = ${JSON.stringify(state)}`,
    `const log = ${JSON.stringify(logFile)}`,
    'const args = process.argv.slice(2)',
    'fs.appendFileSync(log, args.join(" ") + "\\n")',
    'const cmd = args[args.length - 1]',
    'const dest = args.find(w => w.includes("@")) || ""',
    'const st = JSON.parse(fs.readFileSync(S + "/state.json", "utf8"))',
    'const save = () => fs.writeFileSync(S + "/state.json", JSON.stringify(st))',
    'const out = s => process.stdout.write(s)',
    'const signal = (sig) => {',
    '  const m = /for p in ([0-9 ]+); do (kill(?: -9)?) /.exec(cmd)',
    '  if (!m || st.ignoreKill) return',
    '  const pids = m[1].trim().split(/\\s+/).map(Number)',
    '  st.listeners = st.listeners.filter(l => !pids.includes(l.pid))',
    '  for (const w of Object.keys(st.procs)) st.procs[w] = st.procs[w].filter(p => !pids.includes(p.pid))',
    '  save()',
    '}',
    'if (cmd.includes("-O exit")) { out(""); save(); process.exit(0) }',
    'if (cmd.includes("ss -ltnp")) { for (const l of st.listeners) out(`LISTEN 0 128 127.0.0.1:${l.port} 0.0.0.0:* users:(("${l.name}",pid=${l.pid},fd=7))\\n`); process.exit(0) }',
    'if (cmd.includes("ss -tn state established")) { for (let i = 0; i < st.clients; i++) out(`ESTAB 0 0 127.0.0.1:3340 127.0.0.1:${50000 + i}\\n`); process.exit(0) }',
    'if (cmd.includes(".pid")) { if (st.openocdPid) out(st.openocdPid + "\\n"); process.exit(0) }',
    'if (cmd.includes("for d in /proc/[0-9]*")) {',
    '  const rows = st.procs[dest] || []',
    '  const isOpenocd = cmd.includes("matched=0") || cmd.includes("bin=\'openocd\'") || cmd.includes(`[ "$b" = "openocd" ]`)',
    '  for (const p of rows) {',
    '    const argv0 = p.argv[0]',
    '    const base = argv0.split("/").pop()',
    '    if (p.kind === "openocd") {',
    '      if (!isOpenocd) continue',
    '      if (!cmd.includes("matched=0")) { out(`${p.pid}\\topenocd\\t${p.argv.join(" ")}\\n`); continue }',
    '      // match the configured config path in argv',
    '      const cfgs = [...cmd.matchAll(/case " \\$c " in \\*" ([^"]+) "\\*/g)].map(m => m[1])',
    '      if (cfgs.some(cfg => p.argv.some(a => a.includes(cfg)))) out(`${p.pid}\\topenocd\\t${p.argv.join(" ")}\\n`)',
    '      continue',
    '    }',
    '    if (isOpenocd) continue',
    '    // gdb scan: a gdb whose argv names one of the ports, or a relay with -W 127.0.0.1:<port>',
    '    if (p.kind === "gdb") { if (p.argv.join(" ").includes("127.0.0.1:3340") || p.argv.join(" ").includes("127.0.0.1:3341")) out(`${p.pid}\\tgdb\\t${p.argv.join(" ")}\\n`); continue }',
    '    if (p.kind === "relay") { if (p.argv.join(" ").includes("127.0.0.1:3340") || p.argv.join(" ").includes("127.0.0.1:3341")) out(`${p.pid}\\trelay\\t${p.argv.join(" ")}\\n`); continue }',
    '  }',
    '  process.exit(0)',
    '}',
    'if (cmd.includes("do kill")) { signal("TERM"); process.exit(0) }',
    'if (cmd.includes("/stat")) { const m = /\\/proc\\/(\\d+)\\/stat/.exec(cmd); const pid = m ? Number(m[1]) : 0',
    '  const all = [...st.listeners.map(l => l.pid), ...Object.values(st.procs).flat().map(p => p.pid)]',
    '  out(all.includes(pid) ? "S 1\\n" : ""); process.exit(0) }',
    'if (cmd.includes("cmdline")) { const m = /\\/proc\\/(\\d+)\\/cmdline/.exec(cmd); const pid = m ? Number(m[1]) : 0',
    '  const all = [...st.listeners.map(l => ({ pid: l.pid, name: l.name })), ...Object.values(st.procs).flat().map(p => ({ pid: p.pid, name: p.argv[0].split("/").pop() }))]',
    '  out(all.filter(x => x.pid === pid).map(x => x.name + "\\n").join("")); process.exit(0) }',
    'if (cmd.includes("tmux -L boardlab-jtag")) process.exit(0)',
    'if (cmd.includes("nohup setsid")) process.exit(0)',
    'process.exit(0)',
  ].join('\n'))
  chmodSync(ssh, 0o755)
  const previous = process.env.PATH
  process.env.PATH = `${state}:${previous ?? ''}`
  return {
    state,
    calls: () => (existsSync(logFile) ? readFileSync(logFile, 'utf8') : ''),
    stateNow: () => JSON.parse(readFileSync(stateFile, 'utf8')) as typeof initial,
    restore: () => { process.env.PATH = previous ?? '' },
  }
}

describe('cleanup helpers: pure parsing', () => {
  it('parses ss -ltnp listeners for the wanted ports, keeping owner PIDs and names', () => {
    const out = [
      'LISTEN 0 128 127.0.0.1:16664 0.0.0.0:* users:(("openocd",pid=675004,fd=3))',
      'LISTEN 0 128 127.0.0.1:3341  0.0.0.0:* users:(("openocd",pid=675004,fd=9))',
      'LISTEN 0 128 127.0.0.1:3340  0.0.0.0:*',
      'LISTEN 0 128 127.0.0.1:8080  0.0.0.0:* users:(("nginx",pid=1,fd=1))',
    ].join('\n')
    expect(parseListening(out, ['16664', '3341', '3340'])).toEqual([
      { port: '3340', pids: [] },
      { port: '3341', pids: [675004], name: 'openocd' },
      { port: '16664', pids: [675004], name: 'openocd' },
    ])
    expect(parseListening('LISTEN 0 128 [::1]:16663 [::]:* users:(("openocd",pid=42,fd=3))', ['16663'])).toEqual([{ port: '16663', pids: [42], name: 'openocd' }])
  })

  it('counts established connections touching the GDB port', () => {
    const out = ['Recv-Q Send-Q Local Address:Port Peer Address:Port', '0 0 127.0.0.1:3340 127.0.0.1:51000', '0 0 10.0.0.2:22 10.0.0.1:40000'].join('\n')
    expect(parseEstablished(out, ['3340'])).toBe(1)
    expect(parseEstablished(out, ['3340', '3341'])).toBe(1)
  })

  it('parses /proc rows and builds a one-line cleanup report', () => {
    expect(parseProcRows('123\tgdb\tgdb -ex target remote\n456\trelay\tssh -W 127.0.0.1:3340 host\n')).toEqual([
      { pid: 123, kind: 'gdb', detail: 'gdb -ex target remote' },
      { pid: 456, kind: 'relay', detail: 'ssh -W 127.0.0.1:3340 host' },
    ])
    expect(cleanupReportLine({ killed: [{ pid: 9, name: 'openocd' }, { pid: 10, name: 'gdb' }], stopped: ['tmux 会话'], occupied: [], clients: 0, failures: [], openocd: true, ok: true }))
      .toContain('openocd pid 9、gdb pid 10')
    expect(cleanupReportLine({ killed: [], stopped: [], occupied: [{ port: '3341', pids: [9], name: 'openocd' }], clients: 0, failures: ['端口仍被占用：3341（openocd pid 9）'], openocd: true, ok: false }))
      .toContain('未清干净')
  })

  it('generates scan scripts that a real sh parses (balanced quotes, no syntax error)', () => {
    // The fake ssh in these tests parsed the command in JS and never ran it through `sh`; an unbalanced quote in the
    // generated `case` pattern made the whole scan fail with "Unterminated quoted string", so it returned empty and
    // every running OpenOCD looked foreign to `reset` (reported as 配置不符). `sh -n` is the check the fake ssh lacked.
    const scripts = [
      openocdScanScript(HOST as never, ['/opt/jtag/run/k3.cfg']),
      openocdScanScript(HOST as never, ['/opt/jtag/run/k3.cfg', '/opt/jtag/run/other config.cfg'], true),
      openocdScanScript({ ...HOST, openocd: undefined } as never, ['/opt/jtag/run/k3.cfg']),
      gdbScanScript(HOST as never),
    ]
    for (const script of scripts) {
      const checked = spawnSync('/bin/sh', ['-n'], { input: script, encoding: 'utf8' })
      expect(checked.stderr, script).toBe('')
      expect(checked.status, script).toBe(0)
    }
    // And the config match is one balanced pattern per config, not an unbalanced alternative.
    expect(openocdScanScript(HOST as never, ['/opt/jtag/run/k3.cfg'])).toContain('case " $c " in *" /opt/jtag/run/k3.cfg "*)')
  })

  it('the OpenOCD scan run by sh finds a process by its -f config and skips another config (live /proc)', () => {
    // A real child whose argv[0] basename is `openocd` and whose argv names the config: the script is executed by sh
    // against the real /proc, exactly as it is sent over ssh. Skipped where bash's `exec -a` is unavailable.
    const cfg = join(dir(), 'k3.cfg')
    const other = join(dir(), 'k3-sleep.cfg')
    writeFileSync(cfg, '')
    writeFileSync(other, '')
    const argv0 = join(dir(), 'openocd')
    const spawnOne = (config: string) => spawn('/bin/bash', ['-c', `exec -a ${argv0} ${JSON.stringify(process.execPath)} -e "setTimeout(()=>{},20000)" -- -f ${config} zzz`], { stdio: 'ignore', detached: true })
    const matched = spawnOne(cfg)
    const unmatched = spawnOne(other)
    matched.unref(); unmatched.unref()
    try {
      // Give the children a moment to appear in /proc with their argv.
      const poll = () => {
        for (let i = 0; i < 40; i++) {
          const out = spawnSync('/bin/sh', ['-c', openocdScanScript(HOST as never, [cfg])], { encoding: 'utf8' }).stdout
          if (out.includes(String(matched.pid))) return out
          spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},50)'])
        }
        return ''
      }
      const out = poll()
      expect(out).toContain(`${matched.pid}\topenocd\t`)
      expect(out).not.toContain(`${unmatched.pid}\topenocd\t`)
      expect(parseProcRows(out).some(row => row.pid === matched.pid)).toBe(true)
    } finally {
      for (const child of [matched, unmatched]) {
        if (child.pid) { try { process.kill(child.pid, 'SIGKILL') } catch { /* gone */ } }
      }
    }
  })
})

describe('detach releases the whole chain (fake ssh)', () => {
  function lab(name: string, hosts: unknown[], timings: Record<string, number> = {}) {
    const made = new BoardLab({ db: openDatabase(join(dir(), `${name}.sqlite`)), stateDir: dir(), now: () => Date.parse('2026-12-03T10:00:00Z') })
    made.boards.add('user:dana', { name: 'board-1', slot: 1 } as never)
    made.use(jtagDebugger({ hosts, timings: { timeoutMs: 400, pollMs: 15, stopTimeoutMs: 60, gdbTimeoutMs: 150, gdbPollMs: 15, ...timings } } as never))
    return made
  }
  const call = async (made: BoardLab, method: 'GET' | 'POST', path: string, body: Record<string, unknown> = {}, holder = 'user:dana'): Promise<any> => {
    const url = new URL(path, 'http://boardd')
    const found = made.api.match(method, url.pathname)
    if (!found) throw new Error(`no ${method} ${url.pathname}`)
    return found.endpoint.handle({ query: url.searchParams, params: found.params, body, caller: { holder, local: true } } as never)
  }

  it('kills the OpenOCD on the configured ports (including an isolated hand-started one) by PID, never pkill', async () => {
    const fake = host({ listeners: ['16663:4242:openocd', '3340:4242:openocd', '16664:675004:openocd', '3341:675004:openocd', '22:100:sshd'] })
    try {
      const made = lab('detach-openocd', [{ ...HOST, shellOn: 'root@board-host' }])
      await call(made, 'POST', '/api/jtag/attach', { debugger: 'k3-75', board: 'board-1', purpose: 't' })
      const done = await call(made, 'POST', '/api/jtag/detach', { debugger: 'k3-75' })
      expect(done.detached).toMatchObject({ board: 'board-1' })
      expect(done.cleanup.ok).toBe(true)
      const killed = done.cleanup.killed.map((item: any) => item.pid).sort((a: number, b: number) => a - b)
      expect(killed).toEqual([4242, 675004])
      expect(fake.calls()).not.toContain('pkill')
      expect(fake.calls()).not.toContain('killall')
      // The unrelated sshd on port 22 is still listening.
      expect(fake.stateNow().listeners.map(l => l.port)).toEqual(['22'])
      expect(done.cleanup.occupied).toEqual([])
    } finally { fake.restore() }
  })

  it('reports a port whose owner ignores the kill as still occupied, with its PID — never hides it', async () => {
    const fake = host({ listeners: ['16663:4242:openocd', '3340:4242:openocd'], ignoreKill: true })
    try {
      const made = lab('detach-stuck', [{ ...HOST, shellOn: 'root@board-host' }], { stopTimeoutMs: 30, pollMs: 10 })
      await call(made, 'POST', '/api/jtag/attach', { debugger: 'k3-75', board: 'board-1', purpose: 't' })
      const done = await call(made, 'POST', '/api/jtag/detach', { debugger: 'k3-75' })
      expect(done.cleanup.ok).toBe(false)
      expect(done.cleanup.failures.join('\n')).toMatch(/端口仍被占用/)
      expect(done.cleanup.failures.join('\n')).toContain('4242')
      expect(done.cleanup.occupied.map((item: any) => item.port)).toEqual(expect.arrayContaining(['16663', '3340']))
      // The attachment record is still removed: the wiring is pulled even when a process would not die.
      expect((await call(made, 'GET', '/api/jtag/debuggers')).debuggers[0]).toMatchObject({ state: 'idle', attached: null })
      const actions = made.kernel.db.prepare('SELECT * FROM actions WHERE kind=?').all('jtag-detach') as Array<Record<string, unknown>>
      expect(actions.at(-1)?.ok).toBe(0)
      expect(String(actions.at(-1)?.detail)).toContain('4242')
    } finally { fake.restore() }
  })

  it('leaves an unknown listener (not OpenOCD) alone and says why, instead of killing it', async () => {
    const fake = host({ listeners: ['16663:5555:python3', '3340:5555:python3'] })
    try {
      const made = lab('detach-foreign', [{ ...HOST, shellOn: 'root@board-host' }])
      await call(made, 'POST', '/api/jtag/attach', { debugger: 'k3-75', board: 'board-1', purpose: 't' })
      const done = await call(made, 'POST', '/api/jtag/detach', { debugger: 'k3-75' })
      expect(done.cleanup.ok).toBe(false)
      expect(done.cleanup.killed).toEqual([])
      expect(done.cleanup.failures.join('\n')).toContain('5555')
      expect(done.cleanup.failures.join('\n')).toContain('未知进程')
      expect(fake.stateNow().listeners, fake.calls()).toHaveLength(2)
      expect(fake.calls()).not.toContain('pkill')
    } finally { fake.restore() }
  })

  it('kills leftover gdb and its ssh relay by PID on both machines, and stops the tmux server + ssh control master', async () => {
    const fake = host({ procs: { 'pan@build': [[700, 'gdb', 'gdb -ex target remote | ssh -W 127.0.0.1:3340 root@board-host'], [701, 'relay', 'ssh -W 127.0.0.1:3340 root@board-host']], 'root@board-host': [] } })
    try {
      const made = lab('detach-gdb', [{ ...HOST }])
      await call(made, 'POST', '/api/jtag/attach', { debugger: 'k3-75', board: 'board-1', purpose: 't' })
      const done = await call(made, 'POST', '/api/jtag/detach', { debugger: 'k3-75' })
      const names = done.cleanup.killed.map((item: any) => `${item.name}:${item.pid}`).sort()
      expect(names, fake.calls() + JSON.stringify(fake.stateNow())).toEqual(['gdb:700', 'ssh relay:701'])
      expect(fake.calls()).toContain('tmux -L boardlab-jtag kill-server')
      expect(fake.calls()).toContain('-O exit')
      expect(done.cleanup.ok).toBe(true)
    } finally { fake.restore() }
  })

  it('cleans an unattached debugger too (a leftover manual OpenOCD), and after that attach starts from a clean state', async () => {
    const fake = host({ listeners: ['16663:4242:openocd', '3340:4242:openocd', '16664:675004:openocd', '3341:675004:openocd'] })
    try {
      const made = lab('detach-unattached', [{ ...HOST, shellOn: 'root@board-host' }])
      const done = await call(made, 'POST', '/api/jtag/detach', { debugger: 'k3-75' })
      expect(done.detached).toBeNull()
      expect(done.cleanup.ok).toBe(true)
      expect(done.cleanup.killed.map((item: any) => item.pid).sort()).toEqual([4242, 675004])
      await call(made, 'POST', '/api/jtag/attach', { debugger: 'k3-75', board: 'board-1', purpose: 't' })
      expect((await call(made, 'GET', '/api/jtag/debuggers')).debuggers[0]).toMatchObject({ state: 'attached', attached: 'board-1' })
    } finally { fake.restore() }
  })

  it('refuses an agent pulling someone else\'s debugger, and lets the board holder pull it', async () => {
    const fake = host({})
    try {
      const made = lab('detach-owner', [{ ...HOST, shellOn: 'root@board-host' }])
      await call(made, 'POST', '/api/jtag/attach', { debugger: 'k3-75', board: 'board-1', purpose: 't' }, 'user:dana')
      await expect(call(made, 'POST', '/api/jtag/detach', { debugger: 'k3-75' }, 'claude:someone')).rejects.toThrow(/是 user:dana 接上的/)
      made.locks.grant('board-1', 'claude:holder', 'debugging')
      const done = await call(made, 'POST', '/api/jtag/detach', { debugger: 'k3-75' }, 'claude:holder')
      expect(done.detached).toMatchObject({ board: 'board-1' })
      expect(done.cleanup.ok).toBe(true)
    } finally { fake.restore() }
  })
})

describe('reset and detach share the same rule, conservatively (fake ssh)', () => {
  function lab(name: string, hosts: unknown[], timings: Record<string, number> = {}) {
    const made = new BoardLab({ db: openDatabase(join(dir(), `${name}.sqlite`)), stateDir: dir(), now: () => Date.parse('2026-12-03T10:00:00Z') })
    made.boards.add('user:dana', { name: 'board-1', slot: 1 } as never)
    made.use(jtagDebugger({ hosts, timings: { timeoutMs: 300, pollMs: 15, stopTimeoutMs: 40, gdbTimeoutMs: 120, gdbPollMs: 15, ...timings } } as never))
    return made
  }
  const call = async (made: BoardLab, method: 'GET' | 'POST', path: string, body: Record<string, unknown> = {}): Promise<any> => {
    const url = new URL(path, 'http://boardd')
    const found = made.api.match(method, url.pathname)!
    return found.endpoint.handle({ query: url.searchParams, params: found.params, body, caller: { holder: 'user:dana', local: true } } as never)
  }

  it('reset leaves a manual OpenOCD running a different config alone and says so (no kill, no second instance)', async () => {
    // A person's isolated instance runs k3-sleep.cfg on 16664/3341 while the host's configured command is for k3.cfg.
    const fake = host({ listeners: ['16664:675004:openocd', '3341:675004:openocd'], procs: { 'root@board-host': [[675004, 'openocd', '/opt/jtag/openocd -f /opt/jtag/run/k3-sleep.cfg']] } })
    try {
      const made = lab('reset-foreign', [{ ...HOST, ssh: 'root@board-host', shellOn: 'root@board-host', extraPorts: ['127.0.0.1:16664', '127.0.0.1:3341'] }])
      await call(made, 'POST', '/api/jtag/attach', { debugger: 'k3-75', board: 'board-1', purpose: 't' })
      const done = await call(made, 'POST', '/api/jtag/shell/reset', { debugger: 'k3-75' })
      expect(done.ok).toBe(false)
      expect(done.stage).toBe('stop')
      expect(done.note).toContain('配置不符')
      // The manual instance is still there; no new OpenOCD was started beside it; no pkill.
      expect(fake.stateNow().listeners.map((l: any) => l.pid)).toEqual([675004, 675004])
      expect(fake.calls()).not.toContain('nohup setsid')
      expect(fake.calls()).not.toContain('pkill')
    } finally { fake.restore() }
  })

  it('reset kills a manual OpenOCD running this host\'s own config (by /proc argv), then starts fresh', async () => {
    const fake = host({
      listeners: ['16663:5000:openocd', '3340:5000:openocd'],
      procs: { 'root@board-host': [[5000, 'openocd', '/opt/jtag/openocd-fac47a2/bin/openocd -f /opt/jtag/run/k3.cfg']] },
    })
    try {
      const made = lab('reset-own-cfg', [{ ...HOST, ssh: 'root@board-host', shellOn: 'root@board-host' }])
      await call(made, 'POST', '/api/jtag/attach', { debugger: 'k3-75', board: 'board-1', purpose: 't' })
      const done = await call(made, 'POST', '/api/jtag/shell/reset', { debugger: 'k3-75' })
      // The reset still fails (the fake host has no real TCL), but the old manual instance was killed by PID 5000.
      expect(fake.calls()).toContain('for p in 5000; do kill')
      expect(done.openocd).toBe(false)
    } finally { fake.restore() }
  })
})

describe('detach cleans a manual OpenOCD with another config on the host extraPorts too (fake ssh)', () => {
  it('kills by PID an OpenOCD running k3-sleep.cfg on extraPorts even though the host config names k3.cfg', async () => {
    const fake = host({
      listeners: ['16664:675004:openocd', '3341:675004:openocd'],
      procs: { 'root@board-host': [[675004, 'openocd', '/opt/jtag/openocd-fac47a2/bin/openocd -f /opt/jtag/run/k3-sleep.cfg']] },
    })
    try {
      const made = new BoardLab({ db: openDatabase(join(dir(), 'detach-extra-cfg.sqlite')), stateDir: dir(), now: () => Date.parse('2026-12-03T10:00:00Z') })
      made.boards.add('user:dana', { name: 'board-1', slot: 1 } as never)
      made.use(jtagDebugger({ hosts: [{ ...HOST, ssh: 'root@board-host', shellOn: 'root@board-host', extraPorts: ['127.0.0.1:16664', '127.0.0.1:3341'] }], timings: { stopTimeoutMs: 40, pollMs: 15 } } as never))
      const url = new URL('/api/jtag/detach', 'http://boardd')
      const found = made.api.match('POST', url.pathname)!
      const done = await found.endpoint.handle({ query: url.searchParams, params: found.params, body: { debugger: 'k3-75' }, caller: { holder: 'user:dana', local: true } } as never) as any
      expect(done.cleanup.ok).toBe(true)
      expect(done.cleanup.killed.map((item: any) => item.pid)).toEqual([675004])
      expect(fake.stateNow().listeners).toEqual([])
      expect(fake.calls()).not.toContain('pkill')
    } finally { fake.restore() }
  })
})
