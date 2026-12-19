/**
 * A dropped / broken debugger must never loop or flood the tmux tab (feedback: 掉线时 tmux tab 里不能死循环刷「重连」).
 *
 * These tests are against fake ssh only (no hardware, no real tmux/gdb/OpenOCD):
 *
 * - the reconnect policy is finite and backs off (pure `nextReconnect` / `readReconnect`);
 * - a shell stream whose screen drops reconnects at most `attempts` times (each notice once), then the debugger is
 *   marked `lost` and the stream goes quiet (no `closed`, no further output, no more spawns) until 「重开调试」;
 * - a fatal communication error (DM busy / E0E / LIBUSB …) or an examination failure stops at once — zero reconnects;
 * - a debugger that a previous drop stopped is `lost` for `/api/jtag/debuggers`, refuses `jtag send`/input, and does
 *   not create a new tmux session or a new ssh attach until `jtag reset` clears it;
 * - the tmux session is created once and never in a loop; a dead reconnect does not spawn new tmux sessions.
 */
import { describe, expect, it, afterEach } from 'vitest'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from 'boardlab-core/core/db.ts'
import { BoardLab } from 'boardlab-core/core/lab.ts'
import {
  MAX_RECONNECT_DELAY_MS, RECONNECT, module as jtagDebugger, nextReconnect, readReconnect, reconnectStopped, lostNotice,
} from './index.ts'

const dirs: string[] = []
function dir(): string {
  const made = mkdtempSync(join(tmpdir(), 'boardlab-jtag-reconnect-'))
  dirs.push(made)
  return made
}
afterEach(() => { for (const made of dirs.splice(0)) rmSync(made, { recursive: true, force: true }) })

const HOST = { id: 'k3-75', ssh: 'root@board-host', shellOn: 'pan@build', tcl: '127.0.0.1:16663', gdb: '127.0.0.1:3340' }

/** A fake `ssh` whose behaviour each test steers through files in its state dir. */
function fake(script: string): { state: string, calls: () => string[], spawns: () => number, restore: () => void } {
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
    calls: () => (existsSync(logFile) ? readFileSync(logFile, 'utf8').split('\n').filter(Boolean) : []),
    spawns: () => (existsSync(logFile) ? (readFileSync(logFile, 'utf8').match(/-tt.*attach -t/g) ?? []).length : 0),
    restore: () => { process.env.PATH = previous ?? '' },
  }
}

const FAST_RECONNECT = { attempts: 2, baseMs: 20, stableMs: 10_000 }

function lab(name: string, timings: Record<string, number>, reconnect: Record<string, number>): BoardLab {
  const made = new BoardLab({ db: openDatabase(join(dir(), `${name}.sqlite`)), now: () => Date.parse('2026-12-03T10:00:00Z') })
  made.boards.add('user:dana', { name: 'board-1', slot: 1 } as never)
  made.use(jtagDebugger({ hosts: [{ ...HOST }], timings, reconnect } as never))
  return made
}
const FAST_TIMINGS = { timeoutMs: 300, pollMs: 10, restartAfterMs: 100, attempts: 1, stopTimeoutMs: 60, gdbTimeoutMs: 120, gdbPollMs: 10 }

async function call(made: BoardLab, method: 'GET' | 'POST', path: string, body: Record<string, unknown> = {}, holder = 'user:dana'): Promise<any> {
  const url = new URL(path, 'http://boardd')
  const found = made.api.match(method, url.pathname)
  if (!found) throw new Error(`no ${method} ${url.pathname}`)
  return found.endpoint.handle({ query: url.searchParams, params: found.params, body, caller: { holder, local: true } } as never)
}

/**
 * The shell script the fake ssh runs: tmux probes answer, `capture-pane` answers gdb's prompt, TCL is healthy. The pty
 * attach (`-tt`) runs a case of its own, given by each test through `fake()`'s script argument.
 */
const BASE_SSH = `
case "$*" in
  *"capture-pane"*) printf "Remote debugging using 127.0.0.1:3340\\n0x0 in ?? ()\\n(gdb) \\n" ;;
  *python3*) printf "    TargetName  Type  Endian TapName  State\\n 0  k3.x100.0  riscv  little  k3.cpu  halted\\n" ;;
  *"tail -n"*) true ;;
  *"stat -c %s"*) echo 0 ;;
esac`
/** What the pty attach (`ssh -tt … attach`) does: it ends at once, as an ssh that could not attach does. */
const PTY_DIES = `
case "$*" in *"-tt"*) exit 127 ;; esac`
/** What the pty attach does when gdb prints a fatal communication error and exits. */
const PTY_FATAL = `
case "$*" in *"-tt"*) printf "Remote debugging using 127.0.0.1:3340\\nCould not read registers; remote failure reply 'E0E'\\n"; sleep 0.05 ;; esac`

describe('the reconnect policy is finite and backs off', () => {
  it('gives the default budget: three attempts with 500 / 1000 / 2000 ms, then stops', () => {
    const delays = [0, 1, 2].map(used => nextReconnect(used, RECONNECT))
    expect(delays.map(item => item.retry)).toEqual([true, true, true])
    expect(delays.map(item => item.delayMs)).toEqual([500, 1000, 2000])
    expect(nextReconnect(3, RECONNECT)).toEqual({ retry: false, attempt: 3, delayMs: 0 })
    // And it stays stopped for any larger count: no wraparound, no infinite budget.
    expect(nextReconnect(99, RECONNECT).retry).toBe(false)
    expect(RECONNECT.attempts).toBe(3)
  })

  it('caps the delay, honours attempts: 0 (never retry) and ignores bad settings', () => {
    expect(nextReconnect(10, { attempts: 20, baseMs: 4000, stableMs: 1000 })).toEqual({ retry: true, attempt: 11, delayMs: MAX_RECONNECT_DELAY_MS })
    expect(nextReconnect(0, { attempts: 0, baseMs: 100, stableMs: 1000 })).toEqual({ retry: false, attempt: 0, delayMs: 0 })
    expect(readReconnect(undefined, {})).toEqual(RECONNECT)
    expect(readReconnect({ hosts: [], reconnect: { attempts: 5, baseMs: 50, stableMs: -1 } }, {})).toEqual({ attempts: 5, baseMs: 50, stableMs: RECONNECT.stableMs })
    // attempts: 0 is a valid setting ("never reconnect"), unlike the bring-up timings where 0 is ignored.
    expect(readReconnect({ hosts: [], reconnect: { attempts: 0 } }, {})).toMatchObject({ attempts: 0 })
    expect(readReconnect({ hosts: [] }, { reconnect: { attempts: 2, baseMs: 100 } })).toMatchObject({ attempts: 2, baseMs: 100 })
  })

  it('stops with a reason and an advice when the budget is spent, and says the same thing once', () => {
    const state = reconnectStopped(3, 'ssh: exit 255')
    expect(state.reason).toContain('3 次')
    expect(state.reason).toContain('停止自动重连')
    expect(state.advice).toContain('重开调试')
    expect(state.advice).toContain('断电重上电')
    expect(lostNotice({ reason: 'not examined', advice: '请断电重上电' })).toContain('已断开：not examined；请断电重上电')
    expect(lostNotice({ reason: 'x' })).toContain('请点「重开调试」')
  })
})

/** Open the shell stream endpoint by hand, the way the HTTP layer does, recording all events. */
function openStream(made: BoardLab) {
  const found = made.api.match('GET', '/api/jtag/shell/stream')!
  const stream = found.endpoint.handle({ query: new URLSearchParams({ id: 'k3-75', rows: '30', cols: '100' }), params: found.params, body: {}, caller: { holder: 'user:dana', local: true } } as never) as { start: (emit: any, end: any, signal: AbortSignal) => void }
  const events: Array<{ name: string, data: string }> = []
  let ended = false
  const stop = new AbortController()
  const done = stream.start((name: string, data: unknown) => { events.push({ name, data: name === 'output' ? String(data) : JSON.stringify(data) }) }, () => { ended = true }, stop.signal)
  return {
    events,
    output: () => events.filter(item => item.name === 'output').map(item => item.data).join(''),
    closed: () => events.filter(item => item.name === 'closed').length,
    closedText: () => events.filter(item => item.name === 'closed').map(item => item.data),
    isEnded: () => ended,
    close: () => stop.abort(),
    done,
  }
}
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

describe('a dropped gdb screen: bounded reconnects, then lost, and silence', () => {
  it('reconnects at most the budget with backoff, marks the debugger lost, and stops spawning (no loop, no spam)', async () => {
    // Each attach ends at once (the shell prints "gdb 会话断了" and exits 0, never lived). Before the fix the module
    // retried this from the exit handler on its own AND the stream retried 1+1 times beside it; the page's stream saw
    // `closed` and reopened for ever, repeating "[…，正在重连…]" / "[…，重新打开…]" in the tmux tab.
    const host = fake(BASE_SSH + PTY_DIES)
    try {
      const made = lab('drop-bounded', FAST_TIMINGS, FAST_RECONNECT)
      await call(made, 'POST', '/api/jtag/attach', { debugger: 'k3-75', board: 'board-1', purpose: 't' })
      // The attach above started one session (`ensureSession`) but no pty attach yet (no page). Count from here.
      const before = host.spawns()
      const view = openStream(made)
      await wait(700)
      view.close(); await view.done
      const spawns = host.spawns() - before
      // One initial attach + at most `attempts` (2) reconnects: never a loop.
      expect(spawns).toBeLessThanOrEqual(1 + FAST_RECONNECT.attempts)
      expect(spawns).toBeGreaterThanOrEqual(1)
      // A losing debugger is marked lost and says so once: the notice is never repeated in the output.
      const answer = await call(made, 'GET', '/api/jtag/debuggers')
      expect(answer.debuggers[0].gdb).toBe('lost')
      expect(answer.debuggers[0].lostReason).toContain('连续断开')
      expect(answer.debuggers[0].advice).toContain('重开调试')
      const text = view.output()
      const reconnects = text.match(/正在重连/g)?.length ?? 0
      expect(reconnects).toBeLessThanOrEqual(FAST_RECONNECT.attempts)
      // No `closed` event on a lost debugger: the core terminal turns every `closed` into another "[…，重新打开…]" line and
      // another reconnect, which is the for-ever loop.
      expect(view.closed()).toBe(0)
      // The status line itself appears once (not one per retry).
      expect(text.match(/gdb 会话连续断开/g)?.length).toBe(1)
      expect(text.match(/不会再重试/g)?.length ?? 0).toBe(1)
      // No further attaches happen after the budget is spent: wait and check the count stays where it was.
      const settled = host.spawns()
      await wait(300)
      expect(host.spawns()).toBe(settled)
    } finally { host.restore() }
  }, 15_000)

  it('leaves the tmux session in one piece and never recreates it on a drop: new-session once, no loop', async () => {
    // A host with no tmux session yet: the first attach creates it (`new-session`), and a drop that is re-attached
    // finds it there and does not start another.
    const host = fake(BASE_SSH + PTY_DIES + `
case "$*" in
  *"has-session"*) [ -f "$S/session" ] || exit 1 ;;
  *"new-session"*) touch "$S/session" ;;
esac`)
    try {
      const made = lab('drop-session', FAST_TIMINGS, FAST_RECONNECT)
      await call(made, 'POST', '/api/jtag/attach', { debugger: 'k3-75', board: 'board-1', purpose: 't' })
      const view = openStream(made)
      await wait(700)
      view.close(); await view.done
      // `new-session` was not multiplied by the drop: the session exists, so the attach just re-attaches to it.
      const creates = host.calls().filter(line => line.includes('new-session')).length
      expect(creates).toBe(1)
    } finally { host.restore() }
  }, 15_000)
})

describe('a fatal communication error stops at once, with zero reconnects', () => {
  it('a gdb screen showing DM busy / E0E is marked lost and its stream does not reconnect or spawn again', async () => {
    // The fake ssh prints a fatal line on the first pty attach and then exits: the shell's output handler marks the
    // session lost (fatal), so no reconnect is attempted.
    const host = fake(BASE_SSH + PTY_FATAL)
    try {
      const made = lab('fatal-noretry', FAST_TIMINGS, { attempts: 5, baseMs: 10, stableMs: 10_000 })
      await call(made, 'POST', '/api/jtag/attach', { debugger: 'k3-75', board: 'board-1', purpose: 't' })
      const before = host.spawns()
      const view = openStream(made)
      await wait(600)
      view.close(); await view.done
      const spawns = host.spawns() - before
      // Exactly the one attach the page opened: the fatal error is not retried.
      expect(spawns).toBe(1)
      expect(view.closed()).toBe(0)
      expect(view.output().match(/正在重连/g) ?? []).toHaveLength(0)
      const answer = await call(made, 'GET', '/api/jtag/debuggers')
      expect(answer.debuggers[0].gdb).toBe('lost')
      expect(answer.debuggers[0].advice).toContain('断电重上电')
      expect(answer.debuggers[0].lostReason).toMatch(/E0E|通信/)
    } finally { host.restore() }
  }, 15_000)
})

describe('a stopped debugger is not resurrected automatically', () => {
  it('refuses jtag send/input and starts no new session until jtag reset clears the stop', async () => {
    // A host where the shell itself fails (ssh exits 127 for the attach): the stream's bounded budget runs out and the
    // debugger is marked lost. Then every automatic path must leave it alone.
    const host = fake(BASE_SSH + PTY_DIES + `
case "$*" in
  *"has-session"*) true ;;
  *"for f in"*) true ;;
  *"ss -ltnp"*) true ;;
  *"ss -ltn"*) true ;;
  *"ss -tn"*) echo 0 ;;
  *"kill -0"*) [ -f "$S/running" ] && echo yes || echo no ;;
  *"nohup setsid"*) touch "$S/running"; echo 4242 > "$S/pid" ;;
  *"cat "*pid*) echo 4242 ;;
  *kill*) rm -f "$S/running" ;;
esac`)
    try {
      const made = lab('stopped-refuses', FAST_TIMINGS, { attempts: 1, baseMs: 10, stableMs: 10_000 })
      await call(made, 'POST', '/api/jtag/attach', { debugger: 'k3-75', board: 'board-1', purpose: 't' })
      const view = openStream(made)
      await wait(500)
      const answer = await call(made, 'GET', '/api/jtag/debuggers')
      expect(answer.debuggers[0].gdb).toBe('lost')
      // A second page/stream opening on a stopped debugger gets one status line and no new ssh attach, and is not ended
      // with `closed` (the core terminal would reopen it in a loop).
      const before = host.spawns()
      const second = openStream(made)
      await wait(250)
      expect(host.spawns()).toBe(before)
      expect(second.closed()).toBe(0)
      expect(second.output()).toContain('不会再重试')
      expect(second.isEnded()).toBe(false)
      // Sending a command or typing is refused with the lost reason (no session is started behind the person's back).
      made.locks.grant('board-1', 'user:dana', 'debugging')
      await expect(call(made, 'POST', '/api/jtag/shell/command', { debugger: 'k3-75', command: 'p/x $pc' })).rejects.toThrow(/已断开|重开调试/)
      await expect(call(made, 'POST', '/api/jtag/shell/input', { id: 'k3-75', data: 'c\n' })).rejects.toThrow(/已断开|重开调试/)
      view.close(); second.close()
      await view.done; await second.done
      // 「重开调试」 clears the stop and brings the debugger back (the fake host's reset succeeds).
      const reset = await call(made, 'POST', '/api/jtag/shell/reset', { debugger: 'k3-75' })
      expect(reset.ok).toBe(true)
      const after = await call(made, 'GET', '/api/jtag/debuggers')
      expect(after.debuggers[0].gdb).not.toBe('lost')
    } finally { host.restore() }
  }, 15_000)
})

describe('a wait-for-reset stream resumes when 「重开调试」 clears the stop', () => {
  it('stays open and silent after lost, then takes the new screen once reset resumes the debugger', async () => {
    const host = fake(BASE_SSH + PTY_DIES + `
# reset path: the fake host answers everything a successful bring-up needs
case "$*" in
  *"has-session"*) true ;;
  *"for f in"*) true ;;
  *"ss -ltnp"*) true ;;
  *"ss -ltn"*) true ;;
  *"ss -tn"*) echo 0 ;;
  *"kill -0"*) [ -f "$S/running" ] && echo yes || echo no ;;
  *"nohup setsid"*) touch "$S/running"; echo 4242 > "$S/pid" ;;
  *"cat "*pid*) echo 4242 ;;
  *kill*) rm -f "$S/running" ;;
esac`)
    try {
      const made = lab('resume-stream', FAST_TIMINGS, { attempts: 1, baseMs: 10, stableMs: 10_000 })
      await call(made, 'POST', '/api/jtag/attach', { debugger: 'k3-75', board: 'board-1', purpose: 't' })
      const view = openStream(made)
      await wait(500)
      expect(view.output()).toContain('已停止自动重连')
      expect(view.isEnded()).toBe(false)
      const outputsBefore = view.events.filter(item => item.name === 'output').length
      // While waiting, no output is produced (no pings written as output, no repeated notices).
      await wait(250)
      expect(view.events.filter(item => item.name === 'output').length).toBe(outputsBefore)
      // 「重开调试」 clears the stop and the waiting stream takes the new screen.
      const reset = await call(made, 'POST', '/api/jtag/shell/reset', { debugger: 'k3-75' })
      expect(reset.ok).toBe(true)
      await wait(500)
      expect(view.isEnded()).toBe(false)
      // It resumed: a ready was emitted for the new screen.
      expect(view.events.some(item => item.name === 'ready')).toBe(true)
      view.close(); await view.done
    } finally { host.restore() }
  }, 15_000)
})
