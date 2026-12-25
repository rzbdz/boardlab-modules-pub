/**
 * The feedback #128/#129 + #132/#134 flows against a fake `ssh` on PATH (no hardware, no real OpenOCD/gdb):
 *
 * - `jtag status` / `GET /api/jtag/status`: scenario and actual OpenOCD/gdb settings, targets, gdb state, diagnosis
 *   summary, and the halted hint;
 * - scenario switch (`POST /api/jtag/settings`) stores an override, applies it to the effective host and verifies the
 *   probe (PC read + OpenOCD log without errors, benign access-size noise filtered);
 * - profiles: built-in list, save, load (switch + verify), delete;
 * - `jtag continue` / `resume` (feedback #132/#134): sends continue to the shared gdb, verifies the harts are running,
 *   fails with the target states and OpenOCD log tail when they are not; an agent needs the board's lock;
 * - segmented dump through the shared gdb session, named snapshots, txt/zip export and compare;
 * - log export (txt and zip) and the recovery actions list.
 */
import { describe, expect, it, afterEach } from 'vitest'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from 'boardlab-core/core/db.ts'
import { BoardLab } from 'boardlab-core/core/lab.ts'
import { module as jtagDebugger } from './index.ts'
import { TextReply, RawReply } from 'boardlab'

const dirs: string[] = []
function dir(): string {
  const made = mkdtempSync(join(tmpdir(), 'boardlab-jtag-flow-'))
  dirs.push(made)
  return made
}
afterEach(() => { for (const made of dirs.splice(0)) rmSync(made, { recursive: true, force: true }) })

const HOST = {
  id: 'k3-75', title: '板卡主机上的 J-Link', ssh: 'root@board-host', tcl: '127.0.0.1:16663', gdb: '127.0.0.1:3340',
  openocd: '/opt/jtag/openocd -f /opt/jtag/run/k3.cfg', openocdLog: '/var/log/openocd-k3.log',
}
const FAST = { timeoutMs: 600, pollMs: 20, restartAfterMs: 150, attempts: 1, stopTimeoutMs: 100, gdbTimeoutMs: 300, gdbPollMs: 15 }

/**
 * A fake ssh host: TCL calls answer from `$S/targets` (`halted` / `running`) and `$S/regs`; gdb commands go through
 * `tmux send-keys` into `$S/lastcmd` and come back on `capture-pane` with canned output from `$S/gdb.<cmd>`; the
 * OpenOCD log is `$S/log`; `send-keys ... continue` writes `$S/continued` unless `$S/stuck`.
 */
function flowHost(options: { log?: string } = {}): { state: string, calls: () => string, restore: () => void } {
  const state = dir()
  const logFile = join(state, 'calls.log')
  const ssh = join(state, 'ssh')
  writeFileSync(join(state, 'targets'), 'halted')
  writeFileSync(join(state, 'log'), options.log ?? 'Info : Examination succeed\n')
  writeFileSync(join(state, 'regs'), 'pc: 0x80000000\nsp: 0x80001000\n')
  writeFileSync(ssh, [
    '#!/bin/sh',
    `S='${state}'`,
    `printf '%s\\n' "$*" >> '${logFile}'`,
    'case "$*" in',
    // gdb's command path: what was typed lands in lastcmd, capture-pane answers with it plus the canned reply.
    '  *capture-pane*) c=$(cat "$S/lastcmd" 2>/dev/null || true);',
    '    if [ -z "$c" ]; then printf "Remote debugging using 127.0.0.1:3340\\n0x80000000 in ?? ()\\n(gdb) \\n";',
    '    elif [ -f "$S/dumpn" ] || [ -n "$c" ] && printf "%s" "$c" | grep -q "^x/"; then',
    '      n=$(cat "$S/dumpn" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "$S/dumpn"; printf "(gdb) %s\\n" "$c";',
    '      if [ "$n" = 1 ]; then printf "0xd428285c:\\t0x11111111\\t0x22222222\\t0x33333333\\t0x44444444\\n"; else printf "0xd428286c:\\t0x55555555\\t0x66666666\\t0x77777777\\t0x88888888\\nError: unsupported access size 0x0\\n"; fi; printf "(gdb) \\n";',
    '    else printf "(gdb) %s\\n" "$c"; cat "$S/gdb.out" 2>/dev/null || true; printf "(gdb) \\n"; fi ;;',
    '  *"send-keys"*) case "$*" in *"\'continue\'"*) if [ ! -f "$S/stuck" ]; then touch "$S/continued"; fi ;; *"-l "*) cmd=$(printf "%s" "$*" | sed -n "s/.*-l \'\\([^\']*\\)\'.*/\\1/p"); [ -n "$cmd" ] && printf "%s" "$cmd" > "$S/lastcmd" ;; esac ;;',
    '  *"has-session"*) exit 0 ;;',
    '  *"new-session"*) touch "$S/session"; rm -f "$S/lastcmd" ;;',
    '  *python3*)',
    '    case "$*" in',
    '      *"set out"*) cat "$S/regs" 2>/dev/null || true ;;',
    '      *"reg pc"*) printf "pc 0x80000000\\n" ;;',
    '      *halt*) touch "$S/continued"; echo ok ;;',
    '      *continue*) touch "$S/continued"; echo ok ;;',
    '      *resume*) touch "$S/continued"; echo ok ;;',
    '      *) st=halted; [ -f "$S/continued" ] && st=running; [ -f "$S/forced" ] && st=$(cat "$S/forced");',
    '         printf "    TargetName         Type       Endian TapName            State       \\n--  ------------------ ---------- ------ ---------------- ------------\\n 0  k3.x100.0          riscv      little k3.cpu             %s\\n" "$st" ;;',
    '    esac ;;',
    '  *"tail -n"*) cat "$S/log" 2>/dev/null || true ;;',
    '  *"for f in"*) true ;;',
    '  *"ss -ltnp"*) true ;;',
    '  *"ss -ltn"*) true ;;',
    '  *"ss -tn"*) echo 0 ;;',
    '  *"kill -0"*) [ -f "$S/running" ] && echo yes || echo no ;;',
    '  *"nohup setsid"*) touch "$S/running"; echo 4242 > "$S/pid"; echo 4242 > "$S/pidfile" ;;',
    '  *"cat "*pidfile*) [ -f "$S/running" ] && echo 4242 || true ;;',
    '  *"cat "*pid*) [ -f "$S/running" ] && echo 4242 || true ;;',
    '  *kill*) rm -f "$S/running" ;;',
    '  *"-tt"*sleep*) sleep 5 ;;',
    '  *"stat -c %s"*) echo 0 ;;',
    'esac',
    'exit 0',
  ].join('\n'))
  chmodSync(ssh, 0o755)
  const previous = process.env.PATH
  process.env.PATH = `${state}:${previous ?? ''}`
  return {
    state,
    calls: () => (existsSync(logFile) ? readFileSync(logFile, 'utf8') : ''),
    restore: () => { process.env.PATH = previous ?? '' },
  }
}

function lab(host: Record<string, unknown> = HOST): BoardLab {
  const made = new BoardLab({ db: openDatabase(join(dir(), 'flow.sqlite')), now: () => Date.parse('2026-12-03T10:00:00Z') })
  made.boards.add('user:dana', { name: 'board-1', slot: 1 } as never)
  made.use(jtagDebugger({ hosts: [host], timings: FAST } as never))
  return made
}

async function call(made: BoardLab, method: 'GET' | 'POST', path: string, body: Record<string, unknown> = {}, holder = 'user:dana', headers: Record<string, string> = {}): Promise<any> {
  const url = new URL(path, 'http://boardd')
  const found = made.api.match(method, url.pathname)
  if (!found) throw new Error(`no ${method} ${url.pathname}`)
  return found.endpoint.handle({ query: url.searchParams, params: found.params, body, caller: { holder, local: true }, headers } as never)
}

const attach = (made: BoardLab, holder = 'user:dana') => call(made, 'POST', '/api/jtag/attach', { debugger: 'k3-75', board: 'board-1', purpose: 't' }, holder)

describe('status: current mode and actual settings (#128/#129)', () => {
  it('reports the scenario, effective gdb/OpenOCD settings, targets and diagnosis', async () => {
    const fake = flowHost()
    try {
      const made = lab()
      const idle = await call(made, 'GET', '/api/jtag/status?debugger=k3-75')
      expect(idle.state).toBe('idle')
      expect(idle.targets[0]).toEqual({ name: 'k3.x100.0', state: 'halted' })
      expect(idle.settings.gdb.virt2phys).toBe('off')
      expect(idle.diagnosis.healthy).toBe(true)
      expect(idle.hint).toBeNull()
      expect(idle.lines.join('\n')).toContain('目标：1 个')
    } finally { fake.restore() }
  })

  it('says the target is halted after attach, with the continue command, and shows the applied override', async () => {
    const fake = flowHost()
    try {
      const made = lab()
      await attach(made)
      const switched = await call(made, 'POST', '/api/jtag/settings', { debugger: 'k3-75', scenario: 'linux-virtual', topology: '2x2', timeoutSec: '9', verify: true })
      expect(switched.verify.ok).toBe(true)
      expect(switched.verify.note).toContain('探针验证通过')
      expect(switched.verify.pc).toBe('0x80000000')
      const status = await call(made, 'GET', '/api/jtag/status?debugger=k3-75')
      expect(status.state).toBe('attached')
      expect(status.settings.scenario).toMatchObject({ id: 'linux-virtual' })
      expect(status.settings.gdb.virt2phys).toBe('sw')
      expect(status.settings.gdb.commandTimeoutSec).toBe(9)
      expect(status.settings.topology.name).toBe('2x2')
      expect(status.settings.openocd.sets).toMatchObject({ CLUSTERS: '{0 1}', CLUSTER0_COREIDS: '{0 1}' })
      expect(status.settings.openocd.argv).toContain('riscv set_command_timeout_sec 9')
      expect(status.targetState).toBe('halted')
      expect(status.hint).toContain('boardlab jtag continue k3-75')
      expect(status.lines.join('\n')).toContain('提示：目标处于 halted')
      // The OpenOCD argv given to OpenOCD/gdb is the effective one (with the CLI's --timeout / --mode).
      const settings = await call(made, 'GET', '/api/jtag/settings?debugger=k3-75')
      expect(settings.effective.gdb.virt2phys).toBe('sw')
      expect(settings.effective.openocd.sets.CLUSTERS).toBe('{0 1}')
      expect(settings.scenarios.map((item: { id: string }) => item.id)).toEqual(['physical', 'linux-virtual', 'firmware'])
    } finally { fake.restore() }
  })

  it('rejects an unknown scenario or topology without storing it', async () => {
    const fake = flowHost()
    try {
      const made = lab()
      await expect(call(made, 'POST', '/api/jtag/settings', { debugger: 'k3-75', scenario: 'nope' })).rejects.toThrow(/不认识的场景 nope/)
      await expect(call(made, 'POST', '/api/jtag/settings', { debugger: 'k3-75', topology: 'weird' })).rejects.toThrow(/不认识的拓扑/)
      const settings = await call(made, 'GET', '/api/jtag/settings?debugger=k3-75')
      expect(settings.override).toBeNull()
    } finally { fake.restore() }
  })

  it('verifies the probe and filters benign access-size noise from the OpenOCD log', async () => {
    const fake = flowHost({ log: 'Error: unsupported access size 0x0\nInfo : Examination succeed\n' })
    try {
      const made = lab()
      await attach(made)
      const done = await call(made, 'POST', '/api/jtag/attach/verify', { debugger: 'k3-75', verify: true })
      expect(done.verify.ok).toBe(true)
      expect(done.verify.filteredBenign).toBe(1)
      expect(done.verify.logErrors).toEqual([])
      // A real error fails the verification and carries the log tail.
      writeFileSync(join(fake.state, 'log'), 'Error: Timed out after 5s waiting for sbbusy to go low\n')
      const failed = await call(made, 'POST', '/api/jtag/attach/verify', { debugger: 'k3-75', verify: true })
      expect(failed.verify.ok).toBe(false)
      expect(failed.verify.note).toContain('日志有错误')
      expect(failed.verify.logErrors.join('\n')).toContain('Timed out after 5s')
    } finally { fake.restore() }
  })
})

describe('profiles: save, load, delete', () => {
  it('lists built-in profiles, saves a named one, loads it onto the debugger and deletes it', async () => {
    const fake = flowHost()
    try {
      const made = lab()
      const builtin = await call(made, 'GET', '/api/jtag/profiles')
      expect(builtin.profiles.map((item: { name: string }) => item.name)).toEqual(['k3-brom-1x1', 'k3-linux-virtual', 'physical-mmio'])
      const saved = await call(made, 'POST', '/api/jtag/profiles', { name: 'my-boot', scenario: 'firmware', topology: '1x1', timeoutSec: '7', cfg: '/opt/jtag/run/k3.cfg', about: 'boot' })
      expect(saved.profile).toMatchObject({ name: 'my-boot', scenario: 'firmware', topology: '1x1', timeoutSec: 7, cfg: '/opt/jtag/run/k3.cfg' })
      expect((await call(made, 'GET', '/api/jtag/profiles')).profiles.map((item: { name: string }) => item.name)).toContain('my-boot')
      // Loading a profile stores its settings as the debugger's override and applies them.
      const loaded = await call(made, 'POST', '/api/jtag/settings', { debugger: 'k3-75', profile: 'my-boot', verify: false })
      expect(loaded.profile).toBe('my-boot')
      expect(loaded.settings.scenario).toMatchObject({ id: 'firmware' })
      expect(loaded.settings.topology.name).toBe('1x1')
      expect(loaded.settings.gdb.commandTimeoutSec).toBe(7)
      expect(loaded.settings.profile).toBe('my-boot')
      // A built-in profile cannot be overwritten or deleted; a saved one can.
      await expect(call(made, 'POST', '/api/jtag/profiles', { name: 'k3-brom-1x1', scenario: 'firmware' })).rejects.toThrow(/内置 profile/)
      await expect(call(made, 'POST', '/api/jtag/profiles/delete', { name: 'k3-brom-1x1' })).rejects.toThrow(/内置 profile/)
      expect((await call(made, 'POST', '/api/jtag/profiles/delete', { name: 'my-boot' })).deleted).toBe(true)
      expect((await call(made, 'GET', '/api/jtag/profiles')).profiles.map((item: { name: string }) => item.name)).not.toContain('my-boot')
    } finally { fake.restore() }
  })

  it('loads a built-in profile (k3-linux-virtual) and clears overrides', async () => {
    const fake = flowHost()
    try {
      const made = lab()
      const loaded = await call(made, 'POST', '/api/jtag/settings', { debugger: 'k3-75', profile: 'k3-linux-virtual', verify: false })
      expect(loaded.settings.scenario).toMatchObject({ id: 'linux-virtual' })
      expect(loaded.settings.topology.name).toBe('4x4')
      expect(loaded.settings.gdb.virt2phys).toBe('sw')
      const cleared = await call(made, 'POST', '/api/jtag/settings', { debugger: 'k3-75', clear: true, verify: false })
      expect(cleared.profile).toBeNull()
      expect(cleared.settings.scenario).toBeNull()
      expect(cleared.settings.gdb.virt2phys).toBe('off')
    } finally { fake.restore() }
  })
})

describe('jtag continue / resume (feedback #132/#134)', () => {
  it('sends continue into the shared gdb and verifies the harts are running', async () => {
    const fake = flowHost()
    try {
      const made = lab()
      await attach(made)
      const done = await call(made, 'POST', '/api/jtag/continue', { debugger: 'k3-75' })
      expect(done.ok).toBe(true)
      expect(done.state).toBe('running')
      expect(done.targets[0]).toEqual({ name: 'k3.x100.0', state: 'running' })
      expect(fake.calls()).toContain("send-keys -t boardlab-jtag-k3-75-root-board-host -l 'continue'")
      // The status now says running and drops the halted hint.
      const status = await call(made, 'GET', '/api/jtag/status?debugger=k3-75')
      expect(status.targetState).toBe('running')
      expect(status.hint).toBeNull()
      // Asking again is a no-op: the target is already running.
      const again = await call(made, 'POST', '/api/jtag/continue', { debugger: 'k3-75' })
      expect(again.ok).toBe(true)
      expect(again.note).toContain('已经在运行')
    } finally { fake.restore() }
  })

  it('attach/verify with running: true releases the halt and verifies the target runs', async () => {
    const fake = flowHost()
    try {
      const made = lab()
      await attach(made)
      const done = await call(made, 'POST', '/api/jtag/attach/verify', { debugger: 'k3-75', verify: true, running: true })
      expect(done.reset.ok).toBe(true)
      expect(done.reset.running).toBe(true)
      expect(done.verify.ok).toBe(true)
      const status = await call(made, 'GET', '/api/jtag/status?debugger=k3-75')
      expect(status.targetState).toBe('running')
      expect(status.hint).toBeNull()
    } finally { fake.restore() }
  })

  it('loading a profile with running: true keeps the target running after the switch', async () => {
    const fake = flowHost()
    try {
      const made = lab()
      await attach(made)
      await call(made, 'POST', '/api/jtag/settings', { debugger: 'k3-75', scenario: 'firmware', running: true, verify: true })
      const status = await call(made, 'GET', '/api/jtag/status?debugger=k3-75')
      expect(status.targetState).toBe('running')
    } finally { fake.restore() }
  })

  it('fails with the target state and OpenOCD log tail when the target stays halted', async () => {
    const fake = flowHost({ log: 'Error: Failed to read memory (addr=0x0) progbuf=failed\n' })
    try {
      const made = lab({ ...HOST, timings: { gdbTimeoutMs: 80, gdbPollMs: 10 } })
      await attach(made)
      writeFileSync(join(fake.state, 'stuck'), '1')
      const done = await call(made, 'POST', '/api/jtag/continue', { debugger: 'k3-75' })
      expect(done.ok).toBe(false)
      expect(done.state).toBe('halted')
      expect(done.note).toContain('没有进入 running')
      expect(done.logTail).toContain('Failed to read memory')
    } finally { fake.restore() }
  })

  it('requires the board lock for an agent and refuses a debugger that is not attached', async () => {
    const fake = flowHost()
    try {
      const made = lab()
      await expect(call(made, 'POST', '/api/jtag/continue', { debugger: 'k3-75' }, 'user:dana')).rejects.toThrow(/没有接在板子上/)
      await attach(made)
      await expect(call(made, 'POST', '/api/jtag/continue', { debugger: 'k3-75' }, 'claude:someone')).rejects.toThrow(/请先拿 board-1 的锁/)
      // Someone else's lock is not theirs either; the holder's own token lets the continue run.
      made.locks.grant('board-1', 'claude:other', 'debug')
      await expect(call(made, 'POST', '/api/jtag/continue', { debugger: 'k3-75' }, 'claude:someone')).rejects.toThrow(/正被 claude:other 使用/)
      const done = await call(made, 'POST', '/api/jtag/shell/input', { id: 'k3-75', data: 'c\n' }, 'user:dana')
      expect(done.ok).toBe(true)
    } finally { fake.restore() }
  })
})

describe('segmented dump, named snapshots, export and compare (#128/#129 §5)', () => {
  it('dumps in segments through the shared gdb, stops on a real error, and saves a named snapshot', async () => {
    const fake = flowHost()
    try {
      const made = lab()
      await attach(made)
      const result = await call(made, 'POST', '/api/jtag/dump', { debugger: 'k3-75', start: '0xd428285c', length: '32', segmentBytes: '16', name: 'gpio-before' })
      expect(result.ok).toBe(true)
      expect(result.segments).toHaveLength(2)
      expect(result.bytesRead).toBe(32)
      expect(result.filteredBenign).toBe(1)
      expect(result.saved).toBe('gpio-before')
      const list = await call(made, 'GET', '/api/jtag/snapshots?debugger=k3-75')
      expect(list.snapshots.map((item: { name: string }) => item.name)).toContain('gpio-before')
      // Export as text and as zip (JSON caller gets base64).
      const txt = await call(made, 'GET', '/api/jtag/snapshots/export?debugger=k3-75&name=gpio-before&format=txt')
      expect(txt).toBeInstanceOf(TextReply)
      expect(txt.text).toContain('0xd428285c')
      expect(txt.text).toContain('0x11111111')
      const zip = await call(made, 'GET', '/api/jtag/snapshots/export?debugger=k3-75&name=gpio-before&format=zip', {}, 'user:dana', { accept: 'application/json' })
      expect(zip.format).toBe('zip')
      const bytes = Buffer.from(zip.base64, 'base64')
      expect(bytes.readUInt32LE(0)).toBe(0x04034b50)
      expect(bytes.includes(Buffer.from('gpio-before.txt'))).toBe(true)
      // A browser download gets real zip bytes (RawReply), not base64 text.
      const raw = await call(made, 'GET', '/api/jtag/snapshots/export?debugger=k3-75&name=gpio-before&format=zip', {}, 'user:dana', { accept: 'application/zip' })
      expect(raw).toBeInstanceOf(RawReply)
      const chunks: Buffer[] = []
      for await (const chunk of raw.body as AsyncIterable<Buffer>) chunks.push(Buffer.from(chunk))
      expect(Buffer.concat(chunks).readUInt32LE(0)).toBe(0x04034b50)
    } finally { fake.restore() }
  })

  it('saves register snapshots, compares them by label and deletes them', async () => {
    const fake = flowHost()
    try {
      const made = lab()
      await attach(made)
      const a = await call(made, 'POST', '/api/jtag/snapshots', { debugger: 'k3-75', name: 'before' })
      expect(a.snapshot.kind).toBe('registers')
      writeFileSync(join(fake.state, 'regs'), 'pc: 0x80000004\nsp: 0x80001000\n')
      await call(made, 'POST', '/api/jtag/snapshots', { debugger: 'k3-75', name: 'after' })
      const diff = await call(made, 'GET', '/api/jtag/snapshots/compare?debugger=k3-75&a=before&b=after')
      expect(diff.kind).toBe('registers')
      expect(diff.same).toBe(1)
      expect(diff.changed).toEqual([{ address: 'pc', a: '0x80000000', b: '0x80000004' }])
      expect((await call(made, 'POST', '/api/jtag/snapshots/delete', { debugger: 'k3-75', name: 'before' })).deleted).toBe(true)
      expect((await call(made, 'GET', '/api/jtag/snapshots?debugger=k3-75')).snapshots.map((item: { name: string }) => item.name)).toEqual(['after'])
    } finally { fake.restore() }
  })

  it('rejects a malformed dump request and a target that is not examined', async () => {
    const fake = flowHost()
    try {
      const made = lab()
      await attach(made)
      await expect(call(made, 'POST', '/api/jtag/dump', { debugger: 'k3-75', start: 'nope', length: '16' })).rejects.toThrow(/起始地址无效/)
      await expect(call(made, 'POST', '/api/jtag/dump', { debugger: 'k3-75', start: '0x1000', length: '0' })).rejects.toThrow(/长度无效/)
      writeFileSync(join(fake.state, 'forced'), 'unknown')
      await expect(call(made, 'POST', '/api/jtag/dump', { debugger: 'k3-75', start: '0x1000', length: '16' })).rejects.toThrow(/没有通过 examination/)
    } finally { fake.restore() }
  })
})

describe('log export and recovery actions', () => {
  it('exports the OpenOCD log as text and as a zip', async () => {
    const fake = flowHost({ log: 'Info : Examination succeed\nError: unsupported access size 0x0\n' })
    try {
      const made = lab()
      const txt = await call(made, 'GET', '/api/jtag/logs?debugger=k3-75&kind=openocd&format=txt')
      expect(txt).toBeInstanceOf(TextReply)
      expect(txt.text).toContain('Examination succeed')
      expect(txt.filename).toContain('k3-75-openocd')
      const zip = await call(made, 'GET', '/api/jtag/logs?debugger=k3-75&kind=openocd&format=zip', {}, 'user:dana', { accept: 'application/json' })
      expect(Buffer.from(zip.base64, 'base64').readUInt32LE(0)).toBe(0x04034b50)
      // The gdb log export reads the shared screen; an empty screen says so instead of failing.
      const gdb = await call(made, 'GET', '/api/jtag/logs?debugger=k3-75&kind=gdb&format=txt')
      expect(gdb.text).toContain('(gdb)')
    } finally { fake.restore() }
  })
})
