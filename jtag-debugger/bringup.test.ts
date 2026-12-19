/**
 * The verifications `jtag reset` stands on, against fake ssh only (no hardware):
 *
 * - OpenOCD configs are checked before starting; a missing `-f` file is a clear `配置缺失`, not a wait for a timeout;
 * - `cores: '1x1'` / `openocdSets` become TCL `set` variables injected before the first `-f`, and `/tmp` paths warn;
 * - OpenOCD bring-up waits for real examination: a listening port with `unknown` targets retries `riscv examine` and
 *   restarts OpenOCD, and only a halted/running target passes; a timeout returns the failure with the log tail;
 * - gdb is `live` only after `Remote debugging using` and a `(gdb)` prompt;
 * - the snapshot and log verdict mark a debugger lost (`examination failed` / `not examined` / `Target disconnected`);
 * - a reset is serialized: concurrent callers share one run and get one result.
 */
import { describe, expect, it, afterEach } from 'vitest'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from 'boardlab-core/core/db.ts'
import { BoardLab } from 'boardlab-core/core/lab.ts'
import {
  bringupOpenocd, coresSets, gdbConnected, logVerdict, readHosts, shellWords, openocdArgv, openocdCommand,
  openocdConfigFiles, openocdLogPath, readTimings, waitForGdb, DEFAULT_BRINGUP, DEFAULT_OPENOCD_LOG,
  module as jtagDebugger,
} from './index.ts'
import { readSnapshotOf, snapshot } from './shell.ts'

const dirs: string[] = []
function dir(): string {
  const made = mkdtempSync(join(tmpdir(), 'boardlab-jtag-bringup-'))
  dirs.push(made)
  return made
}
afterEach(() => { for (const made of dirs.splice(0)) rmSync(made, { recursive: true, force: true }) })

const HOST = {
  id: 'k3-75', ssh: 'root@board-host', tcl: '127.0.0.1:16663', gdb: '127.0.0.1:3340',
  openocd: '/opt/jtag/openocd -f /opt/jtag/run/k3.cfg',
  openocdLog: '/var/log/openocd-k3.log',
}

const FAST: typeof DEFAULT_BRINGUP = {
  ...DEFAULT_BRINGUP, timeoutMs: 1200, pollMs: 30, restartAfterMs: 400, attempts: 2, stopTimeoutMs: 150, gdbTimeoutMs: 800, gdbPollMs: 20,
}

/**
 * A fake host whose answers a test steers through files in its state dir:
 * - `missing-cfg`: names the config files reported missing (one per line);
 * - `targets.<n>`: the targets table the n-th `targets` TCL call answers (default `unknown`);
 * - `log`: the tail of OpenOCD's log;
 * - `start-exits`: if present, the started OpenOCD is already dead (`cat .pid` answers a dead pid).
 */
function fakeHost(script: string): { state: string, log: () => string[], calls: () => string, restore: () => void } {
  const state = dir()
  const logFile = join(state, 'calls.log')
  const ssh = join(state, 'ssh')
  writeFileSync(ssh, [
    '#!/bin/sh',
    `S='${state}'`,
    `printf '%s\\n' "$*" >> '${logFile}'`,
    script,
    'exit 0',
  ].join('\n'))
  chmodSync(ssh, 0o755)
  const previous = process.env.PATH
  process.env.PATH = `${state}:${previous ?? ''}`
  return {
    state,
    log: () => (existsSync(logFile) ? readFileSync(logFile, 'utf8').split('\n').filter(Boolean) : []),
    calls: () => (existsSync(logFile) ? readFileSync(logFile, 'utf8') : ''),
    restore: () => { process.env.PATH = previous ?? '' },
  }
}

/** The shared cases a fake ssh needs for bring-up: config check, ports, pid file, start, tail, TCL targets. */
const BRINGUP_SSH = `
n() { c=$(cat "$S/$1" 2>/dev/null || echo 0); echo $((c+1)) > "$S/$1"; echo "$c"; }
case "$*" in
  *"for f in"*) cat "$S/missing-cfg" 2>/dev/null || true ;;
  *"ss -ltnp"*) [ -f "$S/running" ] && echo "LISTEN 0 128 127.0.0.1:16663 0.0.0.0:* users:((\"openocd\",pid=4242,fd=7))" || true ;;
  *"ss -ltn"*) [ -f "$S/running" ] && echo "LISTEN 0 128 127.0.0.1:16663 0.0.0.0:*" || true ;;
  *"kill -0"*) [ -f "$S/running" ] && echo yes || echo no ;;
  *"nohup setsid"*) [ -f "$S/start-exits" ] || touch "$S/running"; echo 4242 > "$S/started" ;;
  *"cat "*) if [ -f "$S/start-exits" ]; then echo 999999; else [ -f "$S/running" ] && echo 4242 || true; fi ;;
  *kill*) [ -f "$S/start-ignores-kill" ] || rm -f "$S/running" ;;
  *"tail -n"*) cat "$S/log" 2>/dev/null || true ;;
  *python3*)
    n=$(n tcl)
    # bring-up asks targets first, then riscv examine retry scripts (which also end in targets).
    case "$*" in
      *"riscv examine"*) echo "ok" ;;
      *) f="$S/targets.$n"; [ -f "$f" ] || f="$S/targets.default"; cat "$f" 2>/dev/null || printf "    TargetName  Type  Endian TapName  State\n 0  k3.x100.0  riscv  little  k3.cpu  unknown\n" ;;
    esac ;;
esac
exit 0
`

function table(...states: string[]): string {
  return ['    TargetName         Type       Endian TapName            State', '--  ------------------ ---------- ------ ---------------- ------------',
    ...states.map((state, index) => ` ${index}  k3.x100.${index}          riscv      little k3.cpu             ${state}`)].join('\n')
}

describe('openocd command building', () => {
  it('splits a command line with quotes, keeps quoted values whole', () => {
    expect(shellWords(`/opt/openocd -f '/opt/a b/k3.cfg' -c "set CLUSTERS {0}"`)).toEqual(['/opt/openocd', '-f', '/opt/a b/k3.cfg', '-c', 'set CLUSTERS {0}'])
    expect(shellWords(`openocd -f /opt/run/k3.cfg`)).toEqual(['openocd', '-f', '/opt/run/k3.cfg'])
  })

  it('finds every -f config, not option values that mention -f', () => {
    expect(openocdConfigFiles({ ...HOST, openocd: '/opt/openocd -f /opt/a.cfg -c "set X -f" -f /opt/b.cfg' })).toEqual(['/opt/a.cfg', '/opt/b.cfg'])
    expect(openocdConfigFiles({ ...HOST, openocd: '/opt/openocd -f/opt/jtag/run/k3.cfg' })).toEqual(['/opt/jtag/run/k3.cfg'])
  })

  it('turns cores into the TCL variables spacemit-k3.cfg reads', () => {
    expect(coresSets('1x1')).toEqual({ CLUSTERS: '{0}', CLUSTER0_COREIDS: '{0}' })
    expect(coresSets('2x4')).toEqual({ CLUSTERS: '{0 1}', CLUSTER0_COREIDS: '{0 1 2 3}', CLUSTER1_COREIDS: '{0 1 2 3}' })
    expect(coresSets('nonsense')).toBeNull()
    expect(coresSets('0x1')).toBeNull()
  })

  it('injects `set CLUSTERS …` before the first -f, and lets openocdSets override cores', () => {
    const argv = openocdArgv({ ...HOST, cores: '1x1' })
    expect(argv).toEqual(['/opt/jtag/openocd', '-c', 'set CLUSTERS {0}', '-c', 'set CLUSTER0_COREIDS {0}', '-f', '/opt/jtag/run/k3.cfg'])
    const override = openocdArgv({ ...HOST, cores: '4x4', openocdSets: { CLUSTERS: '{0}', CLUSTER0_COREIDS: '{1}' } })
    expect(override).toContain('set CLUSTERS {0}')
    expect(override).toContain('set CLUSTER0_COREIDS {1}')
    // Without cores or sets the configured command is untouched.
    expect(openocdArgv(HOST)).toEqual(['/opt/jtag/openocd', '-f', '/opt/jtag/run/k3.cfg'])
    // The command actually run is shell-quoted so `{0}` survives sh.
    expect(openocdCommand({ ...HOST, cores: '1x1' })).toContain(`'-c' 'set CLUSTERS {0}'`)
  })

  it('keeps the config readable and back-compatible: no cores means the plain command', () => {
    const hosts = readHosts({ hosts: [] }, { hosts: [HOST] }, () => {})
    expect(hosts[0].cores).toBeUndefined()
    expect(hosts[0].openocd).toBe(HOST.openocd)
  })
})

describe('the settings', () => {
  it('reads cores and openocdSets, ignores a malformed cores, and warns about /tmp configs and logs', () => {
    const said: string[] = []
    const hosts = readHosts({ hosts: [] }, { hosts: [
      { id: 'k3-75', ssh: 'root@a', openocd: '/opt/openocd -f /tmp/oc-k3.cfg', openocdLog: '/tmp/oc.log', cores: '1x1' },
      { id: 'k3-76', ssh: 'root@b', openocd: '/opt/openocd -f /opt/jtag/run/k3.cfg', openocdLog: '/var/log/oc.log', cores: 'weird' },
      { id: 'k3-77', ssh: 'root@c', openocd: '/opt/openocd -f /opt/jtag/run/k3.cfg', openocdSets: { CLUSTERS: '{0}', 'bad key': 'x' } },
    ] }, line => said.push(line))
    expect(hosts[0].cores).toBe('1x1')
    expect(hosts[1].cores).toBeUndefined()
    expect(hosts[2].openocdSets).toEqual({ CLUSTERS: '{0}' })
    const text = said.join('\n')
    expect(text).toContain('/tmp/oc-k3.cfg 在 /tmp 下')
    expect(text).toContain('openocdLog /tmp/oc.log 在 /tmp 下')
    expect(text).toContain('cores "weird" 不是 NxM')
    expect(text).toContain('bad key')
  })

  it('defaults the OpenOCD log to a persistent path, never /tmp', () => {
    expect(openocdLogPath(HOST)).toBe('/var/log/openocd-k3.log')
    expect(openocdLogPath({ id: 'x', ssh: 'root@a', tcl: '127.0.0.1:16663', gdb: '127.0.0.1:3340' })).toBe(DEFAULT_OPENOCD_LOG)
    expect(DEFAULT_OPENOCD_LOG.startsWith('/tmp')).toBe(false)
  })

  it('reads timings over the defaults, ignoring bad values', () => {
    expect(readTimings(undefined, {})).toEqual(DEFAULT_BRINGUP)
    expect(readTimings({ hosts: [], timings: { timeoutMs: 5000, pollMs: -1 } }, {})).toMatchObject({ timeoutMs: 5000, pollMs: DEFAULT_BRINGUP.pollMs })
  })
})

describe('missing OpenOCD config', () => {
  it('says 配置缺失 with the path and does not try to start OpenOCD', async () => {
    const fake = fakeHost(BRINGUP_SSH)
    try {
      writeFileSync(join(fake.state, 'missing-cfg'), '/tmp/oc-k3.cfg\n')
      writeFileSync(join(fake.state, 'log'), "Error: Can't find /tmp/oc-k3.cfg\n")
      const result = await bringupOpenocd({ ...HOST, openocd: '/opt/openocd -f /tmp/oc-k3.cfg' }, FAST)
      expect(result.ok).toBe(false)
      expect(result.stage).toBe('config')
      expect(result.note).toContain('配置缺失：/tmp/oc-k3.cfg')
      expect(result.note).toContain("Can't find /tmp/oc-k3.cfg")
      expect(fake.calls()).not.toContain('nohup setsid')
    } finally { fake.restore() }
  })
})

describe('verified OpenOCD bring-up', () => {
  it('retries examination (riscv examine) while targets are unknown, and passes only once one is halted/running', async () => {
    const fake = fakeHost(BRINGUP_SSH)
    try {
      // First two TCL polls see unknown targets, the third sees a halted hart (and the log succeeds).
      writeFileSync(join(fake.state, 'targets.0'), table('unknown'))
      writeFileSync(join(fake.state, 'targets.1'), table('unknown'))
      writeFileSync(join(fake.state, 'targets.2'), table('halted'))
      writeFileSync(join(fake.state, 'log'), 'Info : Examination succeed\n')
      const result = await bringupOpenocd(HOST, FAST)
      expect(result.ok).toBe(true)
      expect(result.restarted).toBe(true)
      expect(fake.calls()).toContain('riscv examine')
      // The old port owner was stopped before starting (the fake listed pid 4242) and the start was detached.
      expect(fake.calls()).toContain('nohup setsid')
    } finally { fake.restore() }
  })

  it('restarts OpenOCD when examination keeps failing, and succeeds on a later attempt', async () => {
    // The second `nohup setsid` start makes the target answer `running`; until then the table is `unknown`.
    // `started` is written by the first start; the second start copies `good` over the table.
    const script = BRINGUP_SSH.replace('*"nohup setsid"*) [ -f "$S/start-exits" ] || touch "$S/running"; echo 4242 > "$S/started" ;;', '*"nohup setsid"*) [ -f "$S/start-exits" ] || touch "$S/running"; [ -f "$S/started" ] && cp "$S/good" "$S/targets.default"; echo 4242 > "$S/started" ;;')
    const fake = fakeHost(script)
    try {
      writeFileSync(join(fake.state, 'targets.default'), table('unknown'))
      writeFileSync(join(fake.state, 'good'), table('running'))
      writeFileSync(join(fake.state, 'log'), 'Error: [k3.x100.0] not examined\nExamination failed\n')
      const result = await bringupOpenocd(HOST, { ...FAST, restartAfterMs: 60, timeoutMs: 1500, attempts: 3 })
      expect(result.ok).toBe(true)
      expect(result.restarted).toBe(true)
      expect(fake.calls().match(/nohup setsid/g)?.length).toBe(2)
    } finally { fake.restore() }
  })

  it('fails with the reason and the log tail when examination never succeeds, keeping the state retryable', async () => {
    const fake = fakeHost(BRINGUP_SSH)
    try {
      writeFileSync(join(fake.state, 'targets.default'), table('unknown'))
      const log = 'Error: [k3.x100.0] not examined\nError: [k3.x100.0] Could not read dtmcontrol. Check JTAG connectivity/board power.\nExamination failed\n'
      writeFileSync(join(fake.state, 'log'), log)
      const result = await bringupOpenocd(HOST, { ...FAST, timeoutMs: 500, restartAfterMs: 120, attempts: 2 })
      expect(result.ok).toBe(false)
      expect(result.stage).toBe('examine')
      expect(result.note).toMatch(/examination 未通过/)
      expect(result.note).toMatch(/not examined|dtmcontrol|Examination failed/)
      expect(result.logTail).toContain('Examination failed')
      expect(fake.calls()).toContain('nohup setsid')
    } finally { fake.restore() }
  })

  it('reports an OpenOCD that dies at once with the tail of its own log', async () => {
    const fake = fakeHost(BRINGUP_SSH)
    try {
      writeFileSync(join(fake.state, 'start-exits'), '1')
      writeFileSync(join(fake.state, 'log'), 'Error: open failed\n')
      const result = await bringupOpenocd(HOST, FAST)
      expect(result.ok).toBe(false)
      expect(result.stage).toBe('start')
      expect(result.note).toContain('立刻退出')
      expect(result.logTail).toContain('open failed')
    } finally { fake.restore() }
  })

  it('returns the stop failure instead of hanging when an old OpenOCD will not let go of its ports', async () => {
    const fake = fakeHost(BRINGUP_SSH)
    try {
      writeFileSync(join(fake.state, 'running'), '')
      writeFileSync(join(fake.state, 'start-ignores-kill'), '')
      const result = await bringupOpenocd(HOST, { ...FAST, stopTimeoutMs: 30, timeoutMs: 500 })
      expect(result.ok).toBe(false)
      expect(result.stage).toBe('stop')
      expect(result.note).toContain('停不掉')
    } finally { fake.restore() }
  })
})

describe('gdb connection verification', () => {
  it('is connected only with Remote debugging using followed by a (gdb) prompt and no disconnect', () => {
    expect(gdbConnected('Remote debugging using 127.0.0.1:3340\n0x0 in ?? ()\n(gdb) ')).toBe(true)
    expect(gdbConnected('(gdb) ')).toBe(false)
    expect(gdbConnected('Remote debugging using 127.0.0.1:3340\nRemote communication error. Target disconnected.\n(gdb) ')).toBe(false)
    // Reconnected after a drop: the latest line is what counts.
    expect(gdbConnected('Remote communication error. Target disconnected.\nRemote debugging using 127.0.0.1:3340\n(gdb) ')).toBe(true)
  })

  it('waits for a fresh gdb to reach target remote, and reports what the screen showed on timeout', async () => {
    const state = dir()
    const ssh = join(state, 'ssh')
    writeFileSync(ssh, [
      '#!/bin/sh',
      `S='${state}'`,
      'case "$*" in',
      '  *capture-pane*) n=$(cat "$S/c" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "$S/c";',
      '    if [ "$n" -ge 3 ]; then printf "The target architecture is set.\\nRemote debugging using 127.0.0.1:3340\\n0x0 in ?? ()\\n(gdb) \\n"; else printf "GNU gdb (Debian)\\n(gdb) \\n"; fi ;;',
      'esac',
      'exit 0',
    ].join('\n'))
    chmodSync(ssh, 0o755)
    const previous = process.env.PATH
    process.env.PATH = `${state}:${previous ?? ''}`
    try {
      const ok = await waitForGdb(HOST, { gdbTimeoutMs: 600, gdbPollMs: 10 })
      expect(ok.ok).toBe(true)
      // A screen stuck at the prompt without Remote debugging times out and says so.
      writeFileSync(ssh, '#!/bin/sh\ncase "$*" in *capture-pane*) printf "GNU gdb\\n(gdb) \\n" ;; esac\nexit 0\n')
      const bad = await waitForGdb(HOST, { gdbTimeoutMs: 120, gdbPollMs: 10 })
      expect(bad.ok).toBe(false)
      expect(bad.note).toContain('Remote debugging using')
      expect(bad.screen).toContain('GNU gdb')
    } finally { process.env.PATH = previous ?? '' }
  })
})

describe('state detection: lost when the target is not examined', () => {
  it('reads OpenOCD log verdicts: a failure is lost, a later success clears it', () => {
    expect(logVerdict('Error: [k3.x100.0] not examined\nExamination failed\n').lost).toContain('not examined')
    expect(logVerdict('Info : Examination succeed\n').ok).toBe(true)
    expect(logVerdict('Error: [k3.x100.0] Could not read dtmcontrol. Check JTAG connectivity/board power.\nExamination failed\nInfo : Examination succeed\n')).toEqual({ ok: true })
    expect(logVerdict('Info : clock speed 2000 kHz\n')).toEqual({})
  })

  it('marks a snapshot of all-unknown targets as not examined, with a 1x1 hint when most harts are unavailable', async () => {
    const state = dir()
    const ssh = join(state, 'ssh')
    writeFileSync(ssh, [
      '#!/bin/sh',
      'case "$*" in',
      '  *python3*) printf "    TargetName         Type       Endian TapName            State       \\n--  ------------------ ---------- ------ ---------------- ------------\\n 0  k3.x100.0          riscv      little k3.cpu             unknown\\n 1  k3.x100.1          riscv      little k3.cpu             unavailable\\n 2  k3.x100.2          riscv      little k3.cpu             unavailable\\n 3  k3.x100.3          riscv      little k3.cpu             unavailable\\n" ;;',
      '  *"tail -n"*) printf "Error: [k3.x100.0] not examined\\nError: [k3.x100.0] Could not read dtmcontrol. Check JTAG connectivity/board power.\\nExamination failed\\n" ;;',
      'esac',
      'exit 0',
    ].join('\n'))
    chmodSync(ssh, 0o755)
    const previous = process.env.PATH
    process.env.PATH = `${state}:${previous ?? ''}`
    try {
      const snap = await snapshot({ ...HOST })
      expect(snap.reachable).toBe(true)
      expect(snap.examined).toBe(false)
      expect(snap.unavailable).toBe(4)
      expect(snap.registers).toEqual([])
      expect(snap.hint).toContain('1x1')
      // The module's read adds what the log last said about examination.
      const withLog = await readSnapshotOf(HOST)
      expect(withLog.lostReason).toContain('dtmcontrol')
    } finally { process.env.PATH = previous ?? '' }
  })

  it('marks the debugger gdb as lost from the snapshot, and returns the OpenOCD reason with it', async () => {
    const state = dir()
    const ssh = join(state, 'ssh')
    writeFileSync(ssh, [
      '#!/bin/sh',
      `printf '%s\\n' "$*" >> '${state}/calls.log'`,
      'case "$*" in',
      '  *python3*) printf "    TargetName         Type       Endian TapName            State       \\n--  ------------------ ---------- ------ ---------------- ------------\\n 0  k3.x100.0          riscv      little k3.cpu             unknown\\n" ;;',
      '  *"tail -n"*) printf "Error: [k3.x100.0] not examined\\nExamination failed\\n" ;;',
      'esac',
      'exit 0',
    ].join('\n'))
    chmodSync(ssh, 0o755)
    const previous = process.env.PATH
    process.env.PATH = `${state}:${previous ?? ''}`
    try {
      const made = new BoardLab({ db: openDatabase(join(dir(), 'lost.sqlite')), now: () => Date.parse('2026-12-03T10:00:00Z') })
      made.boards.add('user:dana', { name: 'board-1', slot: 1 } as never)
      made.use(jtagDebugger({ hosts: [{ ...HOST }] } as never))
      const attach = made.api.match('POST', '/api/jtag/attach')!
      await attach.endpoint.handle({ query: new URLSearchParams(), params: {}, body: { debugger: 'k3-75', board: 'board-1', purpose: 't' }, caller: { holder: 'user:dana', local: true } } as never)
      const list = made.api.match('GET', '/api/jtag/debuggers')!
      const answer = await list.endpoint.handle({ query: new URLSearchParams(), params: {}, body: {}, caller: { holder: 'user:dana', local: true } } as never) as any
      expect(answer.debuggers[0].gdb).toBe('lost')
      expect(answer.debuggers[0].lostReason).toContain('not examined')
      // The snapshot endpoint never answers from a cache: it asks TCL each time, and the log explains `lost`.
      const snap = made.api.match('GET', '/api/jtag/snapshot')!
      const fresh = await snap.endpoint.handle({ query: new URLSearchParams({ debugger: 'k3-75' }), params: {}, body: {}, caller: { holder: 'user:dana', local: true } } as never) as any
      expect(fresh.examined).toBe(false)
      expect(fresh.lostReason).toContain('not examined')
    } finally { process.env.PATH = previous ?? '' }
  })
})

describe('jtag reset as verified bring-up', () => {
  /** A fake host for the reset endpoint: attach + reset paths all answer success, with configurable examination. */
  function resetHost(): { state: string, log: () => string[], calls: () => string, restore: () => void } {
    const state = dir()
    const logFile = join(state, 'calls.log')
    const ssh = join(state, 'ssh')
    writeFileSync(ssh, [
      '#!/bin/sh',
      `S='${state}'`,
      `printf '%s\\n' "$*" >> '${logFile}'`,
      'case "$*" in',
      '  *capture-pane*) printf "Remote debugging using 127.0.0.1:3340\\n0x0 in ?? ()\\n(gdb) \\n" ;;',
      '  *"-tt"*sleep*) sleep 5 ;;',
      '  *"for f in"*) true ;;',
      '  *"ss -ltnp"*) [ -f "$S/running" ] && echo "LISTEN 0 128 127.0.0.1:16663 0.0.0.0:* users:((\\"openocd\\",pid=4242,fd=7))" || true ;;',
      '  *"ss -ltn"*) [ -f "$S/running" ] && echo "LISTEN 0 128 127.0.0.1:16663 0.0.0.0:*" || true ;;',
      '  *"kill -0"*) [ -f "$S/running" ] && echo yes || echo no ;;',
      '  *"nohup setsid"*) touch "$S/running"; echo 4242 > "$S/pid" ;;',
      '  *"cat "*pid*) [ -f "$S/running" ] && echo 4242 || true ;;',
      '  *kill*) rm -f "$S/running" ;;',
      '  *"tail -n"*) cat "$S/log" 2>/dev/null || true ;;',
      '  *python3*) n=$(cat "$S/tcl" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "$S/tcl";',
      '    if [ -f "$S/fail" ]; then printf "    TargetName  Type  Endian TapName  State\\n 0  k3.x100.0  riscv  little  k3.cpu  unknown\\n"; else printf "    TargetName  Type  Endian TapName  State\\n 0  k3.x100.0  riscv  little  k3.cpu  halted\\n"; fi ;;',
      '  *"stat -c %s"*) echo 0 ;;',
      'esac',
      'exit 0',
    ].join('\n'))
    chmodSync(ssh, 0o755)
    const previous = process.env.PATH
    process.env.PATH = `${state}:${previous ?? ''}`
    return {
      state,
      log: () => (existsSync(logFile) ? readFileSync(logFile, 'utf8').split('\n').filter(Boolean) : []),
      calls: () => (existsSync(logFile) ? readFileSync(logFile, 'utf8') : ''),
      restore: () => { process.env.PATH = previous ?? '' },
    }
  }

  function labWith(host: Record<string, unknown>, timings: Record<string, number>): BoardLab {
    const made = new BoardLab({ db: openDatabase(join(dir(), 'reset.sqlite')), now: () => Date.parse('2026-12-03T10:00:00Z') })
    made.boards.add('user:dana', { name: 'board-1', slot: 1 } as never)
    made.use(jtagDebugger({ hosts: [host], timings } as never))
    return made
  }
  const reset = async (made: BoardLab) => {
    const found = made.api.match('POST', '/api/jtag/shell/reset')!
    return found.endpoint.handle({ query: new URLSearchParams(), params: {}, body: { debugger: 'k3-75' }, caller: { holder: 'user:dana', local: true } } as never) as any
  }
  const attach = async (made: BoardLab) => {
    const found = made.api.match('POST', '/api/jtag/attach')!
    return found.endpoint.handle({ query: new URLSearchParams(), params: {}, body: { debugger: 'k3-75', board: 'board-1', purpose: 't' }, caller: { holder: 'user:dana', local: true } } as never)
  }
  const FAST_TIMINGS = { timeoutMs: 600, pollMs: 20, restartAfterMs: 150, attempts: 2, stopTimeoutMs: 100, gdbTimeoutMs: 300, gdbPollMs: 15 }

  it('reports success only after OpenOCD is examined and gdb connected, and returns the fresh snapshot', async () => {
    const fake = resetHost()
    try {
      const made = labWith({ ...HOST, shellOn: 'pan@build' }, FAST_TIMINGS)
      await attach(made)
      const done = await reset(made)
      expect(done.ok).toBe(true)
      expect(done.openocd).toBe(true)
      expect(done.gdb).toBe(true)
      expect(done.snapshot.targets[0]).toMatchObject({ name: 'k3.x100.0', state: 'halted' })
      // The old gdb was killed by PID/name (never a pkill pattern), then the new session was started on the shell host.
      expect(fake.calls()).toContain('tmux -L boardlab-jtag kill-session')
      expect(fake.calls()).not.toContain('pkill')
      expect(fake.calls()).toContain('new-session')
    } finally { fake.restore() }
  })

  it('fails clearly with the OpenOCD log tail when examination never passes, and a later reset can retry', async () => {
    const fake = resetHost()
    try {
      writeFileSync(join(fake.state, 'fail'), '1')
      writeFileSync(join(fake.state, 'log'), 'Error: [k3.x100.0] Could not read dtmcontrol. Check JTAG connectivity/board power.\nExamination failed\n')
      const made = labWith({ ...HOST, shellOn: 'pan@build' }, FAST_TIMINGS)
      await attach(made)
      const failed = await reset(made)
      expect(failed.ok).toBe(false)
      expect(failed.gdb).toBe(false)
      expect(failed.stage).toBe('examine')
      expect(failed.note).toContain('examination 未通过')
      expect(failed.logTail).toContain('Examination failed')
      // State stays retryable: the target now comes back, a second reset succeeds.
      rmSync(join(fake.state, 'fail'))
      writeFileSync(join(fake.state, 'log'), 'Info : Examination succeed\n')
      const again = await reset(made)
      expect(again.ok).toBe(true)
      expect(again.openocd).toBe(true)
    } finally { fake.restore() }
  })

  it('serializes concurrent resets of one debugger: one start, the same result for every caller', async () => {
    const fake = resetHost()
    try {
      const made = labWith({ ...HOST }, FAST_TIMINGS)
      await attach(made)
      // Attach starts the shell once; clear the counter so only the reset's work is counted.
      const before = fake.calls().match(/nohup setsid/g)?.length ?? 0
      const [one, two] = await Promise.all([reset(made), reset(made)])
      expect(one).toEqual(two)
      expect(one.ok).toBe(true)
      const starts = (fake.calls().match(/nohup setsid/g)?.length ?? 0) - before
      expect(starts).toBe(1)
    } finally { fake.restore() }
  })
})
