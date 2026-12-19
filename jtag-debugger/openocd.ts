/**
 * OpenOCD on the board host: how it is launched (persistent config check, 1x1/core variables, detached from ssh), how
 * its old process is stopped by the port it owns, and the verified bring-up that `jtag reset` is — a TCL port that
 * listens is not a target that was examined, and a gdb process is not a gdb that reached `target remote`.
 *
 * Nothing here holds module state: every function is given the host it works on, and all of it runs over the module's
 * existing ssh path (`sshRun`), so a test drives it with a fake `ssh` on PATH and never touches hardware.
 */
import type { HostSetting } from './settings.ts'
import {
  EXAM_FAILURE, SESSION, TMUX_DIR, gdbBinaryName, logVerdict, parseTargets, quote, shellRun, sshRun, stripAnsi, tcl,
  targetUsable, type Target,
} from './shell.ts'
export { SESSION, shellCommand } from './shell.ts'

/** Where OpenOCD's log goes when `openocdLog` is not configured: the remote user's state dir, not `/tmp`. */
export const DEFAULT_OPENOCD_LOG = '~/.local/state/boardlab/openocd.log'

export interface BringupTimings {
  /** Total time the target has to pass examination (across restarts of OpenOCD). */
  timeoutMs: number
  /** Base poll interval; polls back off up to four times this. */
  pollMs: number
  /** Examination that still has not passed after this long makes the bring-up stop and start OpenOCD again. */
  restartAfterMs: number
  /** How many times OpenOCD is started within the timeout (examination failed → restart). */
  attempts: number
  /** How long to wait for the old process to let go of its TCL/GDB ports. */
  stopTimeoutMs: number
  /** How long a fresh gdb may take to reach `target remote` and show its prompt. */
  gdbTimeoutMs: number
  gdbPollMs: number
}

export const DEFAULT_BRINGUP: BringupTimings = {
  timeoutMs: 60_000, pollMs: 1000, restartAfterMs: 15_000, attempts: 3, stopTimeoutMs: 5000,
  gdbTimeoutMs: 25_000, gdbPollMs: 400,
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** A shell command line split into words, honouring its quotes (the host's `openocd` setting is shell text). */
export function shellWords(command: string): string[] {
  const words: string[] = []
  let current = ''
  let quoteChar: string | null = null
  let started = false
  for (let at = 0; at < command.length; at++) {
    const char = command[at]!
    if (quoteChar) {
      if (char === quoteChar) { quoteChar = null; continue }
      if (quoteChar === '"' && char === '\\' && at + 1 < command.length && /["\\$`]/.test(command[at + 1]!)) {
        current += command[++at]!
        continue
      }
      current += char
      continue
    }
    if (char === "'" || char === '"') { quoteChar = char; started = true; continue }
    if (/\s/.test(char)) { if (started) { words.push(current); current = ''; started = false } continue }
    if (char === '\\' && at + 1 < command.length) { current += command[++at]!; started = true; continue }
    current += char
    started = true
  }
  if (started) words.push(current)
  return words
}

/** `1x1` → `{ CLUSTERS: '{0}', CLUSTER0_COREIDS: '{0}' }`, `2x4` → two clusters of four cores; null if not `NxM`. */
export function coresSets(cores: string): Record<string, string> | null {
  const found = /^(\d+)x(\d+)$/.exec(cores.trim())
  if (!found) return null
  const clusters = Number(found[1])
  const perCluster = Number(found[2])
  if (!Number.isInteger(clusters) || !Number.isInteger(perCluster) || clusters < 1 || perCluster < 1 || clusters > 64 || perCluster > 64) return null
  const ids = (count: number) => `{${Array.from({ length: count }, (_, index) => index).join(' ')}}`
  const sets: Record<string, string> = { CLUSTERS: ids(clusters) }
  for (let cluster = 0; cluster < clusters; cluster++) sets[`CLUSTER${cluster}_COREIDS`] = ids(perCluster)
  return sets
}

/** The TCL variables a host sets before its OpenOCD config is sourced: `cores` first, then `openocdSets` over it. */
export function openocdSetsOf(host: HostSetting): Record<string, string> {
  const sets: Record<string, string> = {}
  if (host.cores) Object.assign(sets, coresSets(host.cores) ?? {})
  for (const [key, value] of Object.entries(host.openocdSets ?? {})) {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) sets[key] = String(value)
  }
  return sets
}

/** The host's OpenOCD command as argv, with `-c {set VAR VALUE}` injected before the first `-f` config. */
export function openocdArgv(host: HostSetting): string[] {
  if (!host.openocd) return []
  const words = shellWords(host.openocd)
  if (!words.length) return []
  const sets = openocdSetsOf(host)
  const inserts = Object.entries(sets).flatMap(([key, value]) => ['-c', `set ${key} ${value}`])
  if (inserts.length) {
    let at = words.findIndex((word, index) => index > 0 && (word === '-f' || /^-f./.test(word)))
    if (at < 0) at = 1
    words.splice(at, 0, ...inserts)
  }
  return words
}

/** The effective OpenOCD command line, shell-quoted (what is actually run and logged). */
export function openocdCommand(host: HostSetting): string {
  return openocdArgv(host).map(quote).join(' ')
}

/** Every config file an OpenOCD command line names with `-f` (or `-fFILE`). */
export function configFilesOf(command: string): string[] {
  const words = shellWords(command)
  const files: string[] = []
  for (let at = 0; at < words.length; at++) {
    const word = words[at]!
    // The value of another option (`-c "set CLUSTERS ..."`) is not a config file, even if it has a space in it.
    if (word === '-c' || word === '-s') { at++; continue }
    if (word === '-f' && words[at + 1]) { files.push(words[at + 1]!); at++ }
    else if (word.startsWith('-f') && word.length > 2) files.push(word.slice(2))
  }
  return [...new Set(files)]
}

export const openocdConfigFiles = (host: HostSetting) => configFilesOf(host.openocd ?? '')

/** Where the host's OpenOCD log lives: `openocdLog`, or the persistent default (never `/tmp`). */
export const openocdLogPath = (host: HostSetting) => host.openocdLog || DEFAULT_OPENOCD_LOG

/** A path as shell text, with a leading `~/` resolved against the remote user's home. */
export function shellPath(path: string): string {
  return path.startsWith('~/') ? `"$HOME"/${quote(path.slice(2))}` : quote(path)
}

const dirOf = (path: string) => {
  if (path.startsWith('~/')) return path.slice(0, Math.max(2, path.lastIndexOf('/'))) || '~'
  const cut = path.lastIndexOf('/')
  return cut > 0 ? path.slice(0, cut) : cut === 0 ? '/' : '.'
}

/** The config files named by the host's OpenOCD command that do not exist (or are unreadable) on the board host. */
export async function missingOpenocdConfigs(host: HostSetting): Promise<string[]> {
  const files = openocdConfigFiles(host)
  if (!files.length) return []
  const list = files.map(file => file.startsWith('~/') ? `"$HOME"/${quote(file.slice(2))}` : quote(file)).join(' ')
  const out = await sshRun(host, `for f in ${list}; do [ -f "$f" ] && [ -r "$f" ] || printf '%s\\n' "$f"; done`, 8000)
  return out.split('\n').map(line => line.trim()).filter(Boolean)
}

/** Read the last lines of OpenOCD's log; empty when the file is not there. */
export async function openocdLogTail(host: HostSetting, lines = 20): Promise<string> {
  const file = shellPath(openocdLogPath(host))
  return (await sshRun(host, `tail -n ${lines} ${file} 2>/dev/null || true`, 8000).catch(() => '')).trim()
}

/** OpenOCD's own words for a failed examination, as a page or a reset result shows them. */
export function summarizeLog(tail: string): string {
  const lines = tail.split('\n').map(line => line.trim()).filter(Boolean)
  const telling = lines.filter(line => /Examination failed|not examined|dtmcontrol|Can't find|DM didn't acknowledge|Error:|Warn :/i.test(line))
  const picked = (telling.length ? telling : lines).slice(-3)
  return picked.map(line => line.replace(/^\s*(Error|Warn|Info)\s*:\s*/i, '')).join(' / ')
}

export { EXAM_FAILURE, EXAM_SUCCESS, logVerdict } from './shell.ts'

/** gdb's output says its target went away (OpenOCD restarted, board reset). */
export const gdbLostInOutput = (text: string) => /Remote communication error|Remote connection closed|Target disconnected/i.test(text)

/** The ports OpenOCD is expected to own on the board host (TCL and GDB), so its process is found by what it holds. */
export function openocdPorts(host: HostSetting): string[] {
  const portOf = (address: string) => address.slice(address.lastIndexOf(':') + 1)
  return [...new Set([portOf(host.tcl), portOf(host.gdb)])].filter(port => /^\d+$/.test(port))
}

async function listeningAny(host: HostSetting, ports: string[]): Promise<boolean> {
  const out = await sshRun(host, `ss -ltn 2>/dev/null | awk '{print $4}' | grep -E ':(${ports.join('|')})$' || true`, 8000).catch(() => '')
  return out.trim().length > 0
}

async function ownerPids(host: HostSetting, ports: string[]): Promise<number[]> {
  const out = await sshRun(host, `ss -ltnp 2>/dev/null | grep -E ':(${ports.join('|')}) ' | grep -o 'pid=[0-9]*' | cut -d= -f2 | sort -u`, 8000).catch(() => '')
  return [...new Set(out.split(/\s+/).filter(pid => /^\d+$/.test(pid)).map(Number))]
}

/**
 * Stop the OpenOCD process that owns the debugger's TCL/GDB ports: by PID from `ss -ltnp` (never a pattern that would
 * also match the caller), TERM first, KILL if the ports are still held, and only done when the ports are released.
 */
export async function stopOpenocd(host: HostSetting, timings: Pick<BringupTimings, 'stopTimeoutMs' | 'pollMs'>): Promise<{ ok: boolean, why?: string, pids: number[] }> {
  const ports = openocdPorts(host)
  if (!ports.length) return { ok: true, pids: [] }
  const pidFile = `${openocdLogPath(host)}.pid`
  const fromPidFile = (await sshRun(host, `test -f ${shellPath(pidFile)} && cat ${shellPath(pidFile)} 2>/dev/null || true`, 8000).catch(() => '')).trim()
  const pids = [...new Set([...await ownerPids(host, ports), ...(/^\d+$/.test(fromPidFile) ? [Number(fromPidFile)] : [])])]
  if (pids.length) await sshRun(host, `for p in ${pids.join(' ')}; do kill "$p" 2>/dev/null || true; done`, 8000).catch(() => {})
  const started = Date.now()
  let forced = false
  // The ports released is the proof; a pid we recorded that is still there but holds no port is waited out too.
  const pidAlive = async () => {
    if (!/^\d+$/.test(fromPidFile)) return false
    return (await sshRun(host, `kill -0 ${fromPidFile} 2>/dev/null && echo yes || echo no`, 8000).catch(() => 'no')).trim() === 'yes'
  }
  while (await listeningAny(host, ports) || await pidAlive()) {
    const elapsed = Date.now() - started
    if (!forced && pids.length && elapsed >= timings.stopTimeoutMs) {
      forced = true
      await sshRun(host, `for p in ${pids.join(' ')}; do kill -9 "$p" 2>/dev/null || true; done`, 8000).catch(() => {})
    }
    if (elapsed > timings.stopTimeoutMs * 2 + 1000) {
      return {
        ok: false, pids,
        why: `老的 OpenOCD 还占着 ${ports.join('、')} 端口，停不掉（${pids.length ? `pid ${pids.join(', ')}` : '看不到进程 PID，可能要以有权限的用户运行'}）`,
      }
    }
    await sleep(Math.max(5, Math.min(timings.pollMs, 500)))
  }
  return { ok: true, pids }
}

/** Start OpenOCD detached from the ssh session (`nohup setsid`), its pid in `<log>.pid`, its output truncating the log. */
export async function startOpenocd(host: HostSetting): Promise<{ ok: boolean, why?: string }> {
  const argv = openocdArgv(host)
  if (!argv.length) return { ok: false, why: '没有配置 OpenOCD 的启动命令（hosts[].openocd）' }
  const log = openocdLogPath(host)
  const pidFile = `${log}.pid`
  const logShell = shellPath(log)
  const pidShell = shellPath(pidFile)
  const dir = dirOf(log)
  const command = `mkdir -p ${shellPath(dir)} 2>/dev/null || true; rm -f ${pidShell}; : > ${logShell}; ` +
    `nohup setsid sh -c 'echo $$ > "$1"; shift; exec "$@"' sh ${pidShell} ${argv.map(quote).join(' ')} >> ${logShell} 2>&1 < /dev/null &`
  try { await sshRun(host, command, 10_000) }
  catch (error) { return { ok: false, why: `OpenOCD 没有起来：${(error as Error).message}` } }
  return { ok: true }
}

/** Whether the started OpenOCD is alive, by the pid it wrote itself. */
async function processState(host: HostSetting, pidFile: string): Promise<'alive' | 'dead' | 'starting'> {
  const pid = (await sshRun(host, `cat ${shellPath(pidFile)} 2>/dev/null || true`, 8000).catch(() => '')).trim()
  if (!/^\d+$/.test(pid)) return 'starting'
  const alive = (await sshRun(host, `kill -0 ${pid} 2>/dev/null && echo yes || echo no`, 8000).catch(() => 'no')).trim()
  return alive === 'yes' ? 'alive' : 'dead'
}

const stateSummary = (targets: Target[]) => {
  const counts = new Map<string, number>()
  for (const target of targets) counts.set(target.state, (counts.get(target.state) ?? 0) + 1)
  return [...counts].map(([state, count]) => `${state} ${count}`).join(' · ')
}

const RETRY_EXAMINE = 'catch {riscv examine}\ncatch {examine}\ntargets'

export interface BringupResult {
  ok: boolean
  /** OpenOCD was started and its targets passed examination in this run. */
  restarted: boolean
  note: string
  stage?: 'config' | 'stop' | 'start' | 'examine'
  logTail?: string
}

/**
 * Verified OpenOCD bring-up: check the config exists, stop the process owning the ports, start it detached, then wait
 * until TCL reports at least one target in a real state (halted/running/debug — not `unknown` or `examination failed`).
 * While examination is failing, `riscv examine` is retried with backoff and OpenOCD is restarted (up to `attempts`);
 * the whole thing is bounded by `timeoutMs`. Only a target that answered passes; anything else returns the reason and
 * the tail of OpenOCD's log so the caller can show why and stay retryable.
 */
export async function bringupOpenocd(host: HostSetting, timings: BringupTimings): Promise<BringupResult> {
  if (!host.openocd) return { ok: true, restarted: false, note: '没有配置 OpenOCD 的启动命令（hosts[].openocd），只重开了 gdb' }
  const missing = await missingOpenocdConfigs(host).catch(() => [] as string[])
  if (missing.length) {
    const tail = await openocdLogTail(host)
    const reason = `配置缺失：${missing.join('、')}（hosts[].openocd 引用的 -f 配置不存在，建议放持久目录如 /opt/jtag/run/）`
    return { ok: false, restarted: false, stage: 'config', note: tail ? `${reason}；日志：${summarizeLog(tail)}` : reason, logTail: tail || undefined }
  }
  const ports = openocdPorts(host)
  const logFile = openocdLogPath(host)
  const pidFile = `${logFile}.pid`
  const deadline = Date.now() + Math.max(1, timings.timeoutMs)
  const maxAttempts = Math.max(1, timings.attempts)
  let lastTail = ''
  let lastReason = ''
  let startedOnce = false
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (Date.now() >= deadline) break
    // The old process is stopped before every start: the first attempt replaces a stale OpenOCD, a later attempt
    // replaces the one whose examination did not pass.
    const stop = await stopOpenocd(host, timings)
    if (!stop.ok) return { ok: false, restarted: false, stage: 'stop', note: stop.why ?? '老的 OpenOCD 停不掉', logTail: lastTail || undefined }
    const started = await startOpenocd(host)
    if (!started.ok) return { ok: false, restarted: false, stage: 'start', note: `${started.why}（看 ${logFile}）`, logTail: await openocdLogTail(host) || undefined }
    startedOnce = true
    const attemptStart = Date.now()
    let backoff = Math.max(1, timings.pollMs)
    let lastExamineTry = 0
    let failingSince = 0
    while (Date.now() < deadline) {
      await sleep(Math.max(1, Math.min(timings.pollMs, Math.max(1, deadline - Date.now()))))
      const state = await processState(host, pidFile)
      if (state === 'dead') {
        const tail = await openocdLogTail(host)
        const why = summarizeLog(tail) || '日志里没有原因'
        return {
          ok: false, restarted: false, stage: 'start',
          note: `OpenOCD 起来后立刻退出了：${why}（看 ${logFile}）`, logTail: tail || undefined,
        }
      }
      let targets: Target[] | null = null
      try {
        targets = parseTargets(await tcl(host, 'targets', 3500, 2000))
      } catch { targets = null }
      if (targets && targets.length && targets.some(target => targetUsable(target.state))) {
        return { ok: true, restarted: true, note: '' }
      }
      if (targets && targets.length) {
        lastReason = `目标 ${targets.length} 个，均未进入 halted/running（${stateSummary(targets)}）`
        if (Date.now() - lastExamineTry >= backoff) {
          lastExamineTry = Date.now()
          try { await tcl(host, RETRY_EXAMINE, 3500, 2000) } catch { /* the next poll reads the table again */ }
          backoff = Math.min(backoff * 2, Math.max(timings.pollMs * 4, 2000))
        }
      } else if (state !== 'alive' && !(await listeningAny(host, ports))) {
        // No pid yet and nothing listening: OpenOCD is still starting; keep waiting (the deadline bounds it).
        continue
      }
      const tail = await openocdLogTail(host)
      if (tail && EXAM_FAILURE.test(tail)) {
        lastTail = tail
        const match = tail.split('\n').map(line => line.trim()).reverse().find(line => EXAM_FAILURE.test(line))
        if (match) lastReason = match
        if (!failingSince) failingSince = Date.now()
      }
      // Examination keeps failing: restart OpenOCD rather than wait out the whole timeout on a dead examination.
      if (failingSince && attempt < maxAttempts && Date.now() - failingSince >= timings.restartAfterMs) break
    }
    lastTail = await openocdLogTail(host) || lastTail
    if (lastTail) lastReason = summarizeLog(lastTail) || lastReason
    if (attempt < maxAttempts && Date.now() < deadline) {
      const stopAgain = await stopOpenocd(host, timings)
      if (!stopAgain.ok) return { ok: false, restarted: false, stage: 'stop', note: stopAgain.why ?? 'OpenOCD 停不掉', logTail: lastTail || undefined }
    }
  }
  if (!startedOnce) return { ok: false, restarted: false, stage: 'examine', note: 'OpenOCD 没有启动（超时前没有时间重试）', logTail: lastTail || undefined }
  return {
    ok: false, restarted: false, stage: 'examine',
    note: `OpenOCD 已启动但 examination 未通过：${lastReason || '目标没有被识别'}（看 ${logFile}）`,
    logTail: lastTail || undefined,
  }
}

/**
 * Whether a gdb screen shows a real connection: `target remote` printed `Remote debugging using`, no disconnect
 * message came after it, and gdb is back at its `(gdb)` prompt.
 */
export function gdbConnected(screen: string): boolean {
  const text = stripAnsi(screen).replace(/\r/g, '')
  const matches = [...text.matchAll(/Remote debugging using/g)]
  const connected = matches.at(-1)
  if (!connected) return false
  const after = text.slice(connected.index)
  if (gdbLostInOutput(after)) return false
  return /\(gdb\)\s*$/.test(text.trimEnd())
}

/**
 * Kill every gdb process on the shell host that is a client of this debugger's gdb (or relay) port, plus ones running
 * the host's gdb binary with this module's probe relay, and any old tmux session for the debugger. Only PIDs other than
 * this ssh's own ancestry are killed: the command finds them by `/proc/<pid>/cmdline`, not by a pattern bash matches.
 */
export async function killLeftoverGdb(host: HostSetting): Promise<void> {
  const bin = gdbBinaryName(host)
  const name = bin.slice(bin.lastIndexOf('/') + 1)
  const port = host.gdb.slice(host.gdb.lastIndexOf(':') + 1)
  // Processes are found by their /proc cmdline (and this sh, `$$`, is skipped): never a `pkill -f` pattern, which would
  // also match the shell running it. Only a process whose argv[0] is this host's gdb binary AND whose command line
  // names this debugger's GDB port is killed (the `target remote …:<port>` it was started with), so another
  // debugger's gdb on the same host, and the relay (`ssh -W`), are left alone.
  const script = [
    'for d in /proc/[0-9]*; do p=${d#/proc/}; [ "$p" = "$$" ] && continue;',
    '  c=$(tr "\\0" " " < "$d/cmdline" 2>/dev/null) || continue;',
    '  a=$(tr "\\0" "\\n" < "$d/cmdline" 2>/dev/null | head -1);',
    `  case "$a" in "${bin}"|"${name}"|*/"${name}") case "$c" in *"127.0.0.1:${port}"*|*":${port} "*) kill "$p" 2>/dev/null || true ;; esac ;; esac;`,
    'done',
  ].join(' ')
  await shellRun(host, `tmux -L ${TMUX_DIR} kill-session -t ${SESSION(host)} 2>/dev/null; ${script}`, 8000).catch(() => {})
}

/** A new gdb session starts tmux on the shell host (`startShell` in shell.ts); this waits until it is really attached. */
export async function waitForGdb(host: HostSetting, timings: Pick<BringupTimings, 'gdbTimeoutMs' | 'gdbPollMs'>): Promise<{ ok: boolean, note: string, screen?: string }> {
  const deadline = Date.now() + Math.max(1, timings.gdbTimeoutMs)
  let screen = ''
  while (Date.now() < deadline) {
    const session = SESSION(host)
    const raw = await shellRun(host, `tmux -L ${TMUX_DIR} capture-pane -p -t ${session} -S -200 2>/dev/null || true`, 8000).catch(() => '')
    screen = stripAnsi(raw).replace(/\r/g, '').trimEnd()
    if (gdbConnected(screen)) return { ok: true, note: '' }
    await sleep(Math.max(1, Math.min(timings.gdbPollMs, Math.max(1, deadline - Date.now()))))
  }
  const tail = screen.split('\n').map(line => line.trimEnd()).filter(Boolean).slice(-4).join(' / ')
  return {
    ok: false,
    note: `gdb 没有连上目标（没看到 Remote debugging using 和 (gdb) 提示）：${tail || 'gdb 屏幕是空的'}`,
    screen,
  }
}

