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
  EXAM_FAILURE, EXAM_SUCCESS, SESSION, TMUX_DIR, isUnavailable, logVerdict, parseTargets, quote,
  shellHost, shellRun, sshRun, stripAnsi, tcl, targetUsable, type Target,
} from './shell.ts'
import { diagnoseGdbOutput, diagnoseLog, isSlowDmi, logErrors, POWER_CYCLE_ADVICE, type CommDiagnosis } from './diagnose.ts'
import {
  alivePids, establishedClients, gdbScanScript, listeningOn, onMachine, parseProcRows, portOf, scanOpenocdProcesses,
  signalPids, type KilledProcess,
} from './procs.ts'
import {
  DEFAULT_COMMAND_TIMEOUT_SEC, DEFAULT_OPENOCD_LOG, RELAXED_COMMAND_TIMEOUT_SEC, configFilesOf, coresSets, effectiveSets,
  openocdArgv as argvOf, openocdCommand as commandOf, openocdConfigPath, openocdLogPath, openocdSetsOf, shellWords,
} from './profiles.ts'
export { SESSION, shellCommand } from './shell.ts'
export { diagnoseLog, diagnoseGdbOutput, POWER_CYCLE_ADVICE } from './diagnose.ts'
export type { CommDiagnosis } from './diagnose.ts'
export {
  DEFAULT_OPENOCD_LOG, coresSets, configFilesOf, effectiveSets, openocdConfigPath, openocdLogPath, openocdSetsOf,
  shellWords, replaceConfig,
} from './profiles.ts'

/** The host's OpenOCD command as argv, with `-c set VAR VALUE` and a configured command timeout before the first `-f`. */
export const openocdArgv = (host: HostSetting): string[] => argvOf(host)
/** The effective OpenOCD command line, shell-quoted (what is actually run and logged). */
export const openocdCommand = (host: HostSetting): string => commandOf(host)

/** Where OpenOCD's log goes when `openocdLog` is not configured: the remote user's state dir, not `/tmp`. */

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
  /** What a slow-DMI timeout widens `riscv set_command_timeout_sec` to before retrying once (default 30 s). */
  relaxToSec?: number
}

export const DEFAULT_BRINGUP: BringupTimings = {
  // Examination is waited for once, not retried: a communication error (DM busy, dtmcontrol, LIBUSB, not examined)
  // stops at once and asks for a power cycle (feedback #126 §5). `restartAfterMs` / `attempts` stay for config
  // compatibility; they are not used to restart an OpenOCD that reported a communication failure.
  timeoutMs: 60_000, pollMs: 1000, restartAfterMs: 15_000, attempts: 1, stopTimeoutMs: 5000,
  gdbTimeoutMs: 25_000, gdbPollMs: 400, relaxToSec: 30,
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** Write the host's `openocdConfig` to `openocdConfigPath` on the board host (atomic: temp then mv), persistent dir. */
export async function writeOpenocdConfig(host: HostSetting): Promise<{ ok: boolean, path?: string, why?: string }> {
  if (!host.openocdConfig) return { ok: true }
  const path = openocdConfigPath(host)
  const dir = dirOf(path)
  const target = shellPath(path)
  const temp = shellPath(`${path}.tmp`)
  const encoded = Buffer.from(host.openocdConfig, 'utf8').toString('base64')
  const command = `mkdir -p ${shellPath(dir)} 2>/dev/null || true; printf '%s' ${quote(encoded)} | base64 -d > ${temp} && mv ${temp} ${target}`
  try { await sshRun(host, command, 10_000) }
  catch (error) { return { ok: false, path, why: `写不了生成的 OpenOCD 配置 ${path}：${(error as Error).message}` } }
  return { ok: true, path }
}

export const openocdConfigFiles = (host: HostSetting) => configFilesOf(host.openocd ?? '')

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
  const telling = lines.filter(line => /Examination failed|not examined|dtmcontrol|Can't find|DM didn't acknowledge|LIBUSB|abstractcs|dmstatus|dtmcs|busy to go low|Error:|Warn :/i.test(line))
  const picked = (telling.length ? telling : lines).slice(-3)
  return picked.map(line => line.replace(/^\s*(Error|Warn|Info)\s*:\s*/i, '')).join(' / ')
}

export { EXAM_FAILURE, EXAM_SUCCESS, logVerdict } from './shell.ts'

/** gdb's output says its target went away (OpenOCD restarted, board reset). */
export const gdbLostInOutput = (text: string) => /Remote communication error|Remote connection closed|Target disconnected/i.test(text)

/** The GDB port alone (the one the shell's gdb attaches to). */
export const openocdGdbPorts = (host: HostSetting): string[] => {
  const port = host.gdb.slice(host.gdb.lastIndexOf(':') + 1)
  return /^\d+$/.test(port) ? [port] : []
}

/** The ports of an OpenOCD on this host that is not ours (kept for the scan helper's signature). */
export function openocdPorts(host: HostSetting): string[] {
  const portOf = (address: string) => address.slice(address.lastIndexOf(':') + 1)
  return [...new Set([portOf(host.tcl), portOf(host.gdb)])].filter(port => /^\d+$/.test(port))
}

async function listeningAny(host: HostSetting, ports: string[]): Promise<boolean> {
  return (await listeningOn(host, ports).catch(() => [])).length > 0
}

/** TCP clients whose peer is one of these ports (e.g. a leftover gdb holding the GDB port). */
async function clientCount(host: HostSetting, ports: string[]): Promise<number> {
  return establishedClients(host, ports).catch(() => 0)
}

/**
 * The OpenOCD processes to stop on the board host: the owners of the debugger's TCL/GDB/extra ports, the pid the
 * module recorded at start (`<log>.pid`, checked to be that OpenOCD), and OpenOCD started with this host's config
 * (by `/proc` cmdline). An unknown listener on the port is left alone and reported. Never a `pkill` pattern.
 */
async function openocdOwners(host: HostSetting, ports: string[], fromPidFile: string): Promise<{ pids: number[], unknown: string[] }> {
  const configs = openocdConfigFiles(host)
  let listening = await listeningOn(host, [...new Set([...ports, ...(host.extraPorts ?? []).map(portOf)])]).catch(() => [])
  if (!listening.length && ports.length) {
    // A host whose `ss -ltnp` the caller cannot read PIDs from: fall back to the plain listing so we still report.
    const plain = await sshRun(host, `ss -ltn 2>/dev/null | awk '{print $4}' | grep -E ':(${ports.join('|')})$' || true`, 8000).catch(() => '')
    if (plain.trim()) listening = ports.filter(port => plain.includes(`:${port}`)).map(port => ({ port, pids: [], name: 'openocd' }))
  }
  const byConfig = await scanOpenocdProcesses(host, configs, configs.length === 0).catch(() => [] as KilledProcess[])
  const configPids = new Set(byConfig.map(proc => proc.pid))
  const owners = new Set<number>()
  const unknown: string[] = []
  for (const entry of listening) {
    // A listener is this debugger's OpenOCD when `ss` names it openocd, or the /proc scan found it running our
    // config; a PID only named by a config scan (no port) is still ours to stop. A PID without a name and not found
    // by the scan is never guessed at: it is left alone and reported.
    const named = entry.name?.includes('openocd') || entry.pids.some(pid => configPids.has(pid))
    if (entry.pids.length && named) for (const pid of entry.pids) owners.add(pid)
    else if (entry.pids.length) unknown.push(`${entry.name ?? '?'} pid ${entry.pids.join(',')}（端口 ${entry.port}）`)
    else if (named) unknown.push(`端口 ${entry.port}（看不到 PID）`)
  }
  for (const proc of byConfig) if (!listening.some(entry => entry.pids.includes(proc.pid))) owners.add(proc.pid)
  if (/^\d+$/.test(fromPidFile)) {
    const alive = await alivePids(host, host.ssh, [Number(fromPidFile)]).catch(() => [Number(fromPidFile)])
    if (alive.length) owners.add(Number(fromPidFile))
  }
  return { pids: [...owners], unknown }
}

/**
 * Stop the OpenOCD process that owns the debugger's TCL/GDB ports: by PID from `ss -ltnp` and the host's OpenOCD
 * configs (never a pattern that would also match the caller), TERM first, KILL if the ports are still held, and only
 * done when the ports are released.
 */
export async function stopOpenocd(host: HostSetting, timings: Pick<BringupTimings, 'stopTimeoutMs' | 'pollMs'>): Promise<{ ok: boolean, why?: string, pids: number[] }> {
  const ports = openocdPorts(host)
  if (!ports.length) return { ok: true, pids: [] }
  const pidFile = `${openocdLogPath(host)}.pid`
  const fromPidFile = (await sshRun(host, `test -f ${shellPath(pidFile)} && cat ${shellPath(pidFile)} 2>/dev/null || true`, 8000).catch(() => '')).trim()
  const { pids, unknown } = await openocdOwners(host, ports, fromPidFile)
  if (unknown.length) {
    return { ok: false, pids, why: `端口 ${ports.join('、')} 被非 OpenOCD 进程占着（${unknown.join('、')}），不杀它，请手工确认` }
  }
  await signalPids(host, host.ssh, pids, 'TERM')
  const started = Date.now()
  let forced = false
  // The ports released is the proof; a pid we recorded that is still there but holds no port is waited out too.
  const pidAlive = async () => {
    if (!/^\d+$/.test(fromPidFile)) return false
    return (await alivePids(host, host.ssh, [Number(fromPidFile)]).catch(() => [])).length > 0
  }
  while (await listeningAny(host, ports) || await pidAlive()) {
    const elapsed = Date.now() - started
    if (!forced && pids.length && elapsed >= timings.stopTimeoutMs) {
      forced = true
      await signalPids(host, host.ssh, pids, 'KILL')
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
  if (host.openocdConfig) {
    const wrote = await writeOpenocdConfig(host)
    if (!wrote.ok) return { ok: false, why: wrote.why }
  }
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

export interface BringupResult {
  ok: boolean
  /** OpenOCD was started and its targets passed examination in this run. */
  restarted: boolean
  note: string
  stage?: 'config' | 'gdb' | 'stop' | 'start' | 'examine'
  logTail?: string
  /** A fatal communication/state error: a power cycle is needed, retrying does not help. */
  needsPowerCycle?: boolean
  /** What the person should do about it (`请断电重上电…`). */
  advice?: string
  /** Machine kind from `diagnoseLog` (`dm-busy`, `probe`, `dm`, `examine`, `timeout`, `config`). */
  diagnosis?: string
  /** A slow-DMI timeout widened `riscv set_command_timeout_sec` to this many seconds and retried once. */
  relaxedTimeoutSec?: number
}

/**
 * Verified OpenOCD bring-up: make sure no old gdb holds the GDB port, check the config exists (writing a generated
 * `openocdConfig` to its persistent path), stop the process owning the ports, start it detached, then wait until TCL
 * reports at least one target in a real state (halted/running/debug — not `unknown` or `examination failed`).
 *
 * A communication error (DM busy / `abstractcs`, dmstatus/dtcmcs, LIBUSB_ERROR_NO_DEVICE, sbbusy timeout, `not
 * examined`, or the log's own `Examination failed`) **fails at once** with `needsPowerCycle` and the `请断电重上电`
 * advice: retrying examine/halt/resume only makes the Debug Module worse (feedback #126 §5). Only a slow start with no
 * error yet is waited out up to `timeoutMs`; configuration errors (`Can't find …cfg`) are reported as `配置缺失`.
 */
export async function bringupOpenocd(host: HostSetting, timings: BringupTimings, options: { relaxSlowDmi?: boolean } = {}): Promise<BringupResult> {
  if (!host.openocd) return { ok: true, restarted: false, note: '没有配置 OpenOCD 的启动命令（hosts[].openocd），只重开了 gdb' }
  const missing = await missingOpenocdConfigs(host).catch(() => [] as string[])
  if (missing.length) {
    const tail = await openocdLogTail(host)
    const reason = `配置缺失：${missing.join('、')}（hosts[].openocd 引用的 -f 配置不存在，建议放持久目录如 /opt/jtag/run/，或用 openocdConfig 由模块生成）`
    return { ok: false, restarted: false, stage: 'config', note: tail ? `${reason}；日志：${summarizeLog(tail)}` : reason, logTail: tail || undefined, diagnosis: 'config' }
  }
  const relax = options.relaxSlowDmi !== false
  const configured = host.commandTimeoutSec
  const relaxTo = typeof timings.relaxToSec === 'number' && timings.relaxToSec > 0
    ? timings.relaxToSec
    : Math.max(RELAXED_COMMAND_TIMEOUT_SEC, (configured ?? DEFAULT_COMMAND_TIMEOUT_SEC) * 2)
  // A slow DMI (deep sleep) start: wait out the first attempt, then widen `riscv set_command_timeout_sec` and retry once (#126/#129).
  const widenMs = Math.max(1, Math.min(timings.timeoutMs, Math.min(timings.restartAfterMs || 15_000, 20_000)))
  let widenedTo: number | undefined
  let relaxCount = 0
  let relaxed = false
  const ports = openocdPorts(host)
  const logFile = openocdLogPath(host)
  const pidFile = `${logFile}.pid`
  const deadline = Date.now() + Math.max(1, timings.timeoutMs)
  let lastTail = ''
  let lastReason = ''
  let startedOnce = false
  // 0. The old gdb/tmux is already killed by the caller (reset step 1); make sure nothing is still connected to the
  // GDB port before OpenOCD starts — a leftover gdb holds OpenOCD's one RSP connection (`no more connections allowed`).
  await killLeftoverGdb(host)
  const genv = openocdPorts(host).filter(port => port === host.gdb.slice(host.gdb.lastIndexOf(':') + 1))
  for (let waits = 0; genv.length && (await clientCount(host, genv)) > 0; waits++) {
    if (waits >= 10) {
      return { ok: false, restarted: false, stage: 'gdb', note: `GDB 端口 ${host.gdb} 上仍有残留客户端（旧 gdb 占用 OpenOCD 的唯一连接）：先结束残留 gdb/tmux 再重开`, diagnosis: 'gdb-client' }
    }
    await killLeftoverGdb(host)
    await sleep(Math.max(20, Math.min(timings.pollMs, 300)))
  }
  let attempt = 0
  const maxAttempts = Math.max(1, timings.attempts)
  while (attempt < maxAttempts) {
    attempt += 1
    if (Date.now() >= deadline) break
    const stop = await stopOpenocd(host, timings)
    if (!stop.ok) return { ok: false, restarted: false, stage: 'stop', note: stop.why ?? '老的 OpenOCD 停不掉', logTail: lastTail || undefined }
    const hostNow: HostSetting = widenedTo !== undefined ? { ...host, commandTimeoutSec: widenedTo } : host
    const widened = widenedTo !== undefined
    const started = await startOpenocd(hostNow)
    if (!started.ok) {
      const config = started.why?.includes('写不了生成的') || started.why?.includes('配置')
      return { ok: false, restarted: false, stage: config ? 'config' : 'start', note: `${started.why}（看 ${logFile}）`, logTail: await openocdLogTail(hostNow) || undefined, diagnosis: config ? 'config' : undefined }
    }
    startedOnce = true
    // Widen once: on a slow-DMI timeout, or when a start stays unexamined for `widenMs` without a fatal error.
    const mayRelax = relax && relaxCount < 1 && !widened
    const widen = (): boolean => {
      if (!mayRelax) return false
      relaxCount += 1
      widenedTo = relaxTo
      relaxed = true
      return true
    }
    const attemptDeadline = Date.now() + widenMs
    let again = false
    while (Date.now() < deadline) {
      await sleep(Math.max(1, Math.min(timings.pollMs, Math.max(1, deadline - Date.now()))))
      const state = await processState(hostNow, pidFile)
      if (state === 'dead') {
        const tail = await openocdLogTail(hostNow)
        const diag = diagnoseLog(tail)
        const why = summarizeLog(tail) || '日志里没有原因'
        // A slow-DMI timeout (deep sleep): widen `riscv set_command_timeout_sec` and retry once before giving up.
        if (isSlowDmi(tail) && widen()) { again = true; break }
        // OpenOCD dying on a comm error is the same "stop, power-cycle" advice; a config error is not.
        return {
          ok: false, restarted: false, stage: diag.kind === 'config' ? 'config' : 'start',
          note: `OpenOCD 起来后立刻退出了：${why}（看 ${logFile}）${diag.fatal && diag.advice ? `；${diag.advice}` : ''}`,
          logTail: tail || undefined, ...(diag.fatal ? { needsPowerCycle: diag.kind !== 'config', advice: diag.advice, diagnosis: diag.kind } : {}),
        }
      }
      let targets: Target[] | null = null
      try { targets = parseTargets(await tcl(hostNow, 'targets', 3500, 2000)) } catch { targets = null }
      if (targets && targets.length && targets.some(target => targetUsable(target.state))) {
        return { ok: true, restarted: true, note: widened ? `慢 DMI：已把 riscv set_command_timeout_sec 放宽到 ${widenedTo} 秒并重试成功` : '', ...(widened ? { relaxedTimeoutSec: widenedTo } : {}) }
      }
      const tail = await openocdLogTail(hostNow)
      if (tail) lastTail = tail
      // A fatal communication error in the log stops the bring-up at once: no examine retry, no halt/resume, no restart
      // loop — ask the operator to power-cycle the board (feedback #126 §5). A slow-DMI timeout is the one exception:
      // widen the command timeout once and try again (deep sleep, #126/#129).
      const diag = diagnoseLog(tail)
      if (diag.kind === 'config') {
        return { ok: false, restarted: false, stage: 'config', note: `配置错误：${summarizeLog(tail) || diag.reason}（看 ${logFile}）；${diag.advice}`, logTail: tail, diagnosis: 'config' }
      }
      if (diag.fatal) {
        if (isSlowDmi(tail) && widen()) { again = true; break }
        return {
          ok: false, restarted: false, stage: 'examine',
          note: `OpenOCD 起来后 examination 未通过（JTAG 通信异常）：${summarizeLog(tail) || diag.reason || '未识别'}；${diag.advice ?? POWER_CYCLE_ADVICE}`,
          logTail: tail, needsPowerCycle: true, advice: diag.advice ?? POWER_CYCLE_ADVICE, diagnosis: diag.kind,
        }
      }
      if (targets && targets.length) {
        lastReason = `目标 ${targets.length} 个，均未进入 halted/running（${stateSummary(targets)}）`
        // Several harts unavailable at once usually means the board only brings one core online: suggest 1x1.
        const unavailable = targets.filter(target => isUnavailable(target.state)).length
        if (unavailable >= 2 && targets.length >= 2) lastReason += '；若这块板只 online 一个核，hosts 项配 cores: "1x1"'
      } else if (state !== 'alive' && !(await listeningAny(hostNow, ports))) {
        // No pid yet and nothing listening: OpenOCD is still starting; keep waiting (the deadline bounds it).
        continue
      }
      // Nothing fatal and nothing examined yet: a slow DMI line, or a start that ran long without a worker, is a slow DMI.
      if ((isSlowDmi(tail) || (Date.now() >= attemptDeadline && !(targets && targets.length))) && widen()) { again = true; break }
    }
    if (again) {
      await stopOpenocd(hostNow, timings)
      // The widened retry gets one attempt of its own even if `attempts` was 1 (the default).
      if (attempt >= maxAttempts) attempt = maxAttempts - 1
      continue
    }
    lastTail = await openocdLogTail(host) || lastTail
    if (lastTail) lastReason = summarizeLog(lastTail) || lastReason
    // A test that sets attempts > 1 retries a slow start; a fatal error has already returned above.
    if (attempt < maxAttempts && Date.now() < deadline) {
      await stopOpenocd(host, timings)
    }
  }
  if (!startedOnce) return { ok: false, restarted: false, stage: 'examine', note: 'OpenOCD 没有启动（超时前没有时间重试）', logTail: lastTail || undefined }
  const diag = diagnoseLog(lastTail)
  const advice = diag.fatal && diag.advice ? diag.advice : undefined
  const relaxedNote = relaxed && widenedTo !== undefined ? `（已把 riscv set_command_timeout_sec 放宽到 ${widenedTo} 秒重试一次仍未通过）` : ''
  return {
    ok: false, restarted: false, stage: 'examine',
    note: `OpenOCD 已启动但 examination 未通过：${lastReason || '目标没有被识别'}（看 ${logFile}）${relaxedNote}${advice ? `；${advice}` : ''}`,
    logTail: lastTail || undefined,
    ...(relaxed && widenedTo !== undefined ? { relaxedTimeoutSec: widenedTo } : {}),
    ...(advice ? { needsPowerCycle: diag.kind !== 'config', advice, diagnosis: diag.kind } : {}),
  }
}

/**
 * Whether every usable target reports `running`: the halt was released and the board can run (serial, fastboot).
 * `debug` counts as not running (gdb may still hold the hart), `halted` is explicitly stopped.
 */
export function allRunning(targets: Target[]): boolean {
  const usable = targets.filter(target => targetUsable(target.state))
  return usable.length > 0 && usable.every(target => /^running$/i.test(target.state))
}

/** What TCL `targets` says about the harts as a whole: running (any running, none halted), halted, or unknown/none. */
export function runStateOf(targets: Target[]): 'running' | 'halted' | 'unknown' | 'none' {
  if (!targets.length) return 'none'
  const usable = targets.filter(target => targetUsable(target.state))
  if (!usable.length) return 'unknown'
  if (usable.some(target => /^running$/i.test(target.state))) return 'running'
  return 'halted'
}

/**
 * Wait until the target is really running again (feedback #132/#134): poll TCL `targets` until every usable hart is
 * `running`; a hart that stays `halted` (a breakpoint, or gdb holding it) or a TCL error that does not clear fails with
 * the last state and OpenOCD's log tail so the caller can say why.
 */
export async function waitForRunning(host: HostSetting, timings: Pick<BringupTimings, 'gdbTimeoutMs' | 'gdbPollMs'>, options: { timeoutMs?: number } = {}): Promise<{ ok: boolean, targets: Target[], state: string, note: string, logTail?: string }> {
  const deadline = Date.now() + Math.max(1, options.timeoutMs ?? timings.gdbTimeoutMs)
  let targets: Target[] = []
  let lastError = ''
  while (Date.now() < deadline) {
    try {
      targets = parseTargets(await tcl(host, 'targets', 3500, 2000))
      lastError = ''
    } catch (error) {
      lastError = (error as Error).message
    }
    if (allRunning(targets)) return { ok: true, targets, state: 'running', note: '' }
    await sleep(Math.max(1, Math.min(timings.gdbPollMs, Math.max(1, deadline - Date.now()))))
  }
  const state = runStateOf(targets)
  const unusable = targets.filter(target => isUnavailable(target.state))
  const tail = await openocdLogTail(host)
  const errors = logErrors(tail)
  const why = errors.length
    ? errors.slice(-3).join(' / ')
    : lastError || (unusable.length ? `目标 ${unusable.map(target => `${target.name}=${target.state}`).join('、')}` : `目标仍是 ${state}（${targets.map(target => `${target.name}=${target.state}`).join('、') || '没有目标'}）`)
  return { ok: false, targets, state, note: `目标没有进入 running：${why}`, logTail: tail || undefined }
}

/**
 * Whether a gdb screen shows a real connection: `target remote` printed `Remote debugging using`, no disconnect
 * message and no fatal communication error (`E0E`, DM busy …) came after it, and gdb is back at its `(gdb)` prompt.
 */
export function gdbConnected(screen: string): boolean {
  const text = stripAnsi(screen).replace(/\r/g, '')
  const matches = [...text.matchAll(/Remote debugging using/g)]
  const connected = matches.at(-1)
  if (!connected) return false
  const after = text.slice(connected.index)
  if (gdbLostInOutput(after)) return false
  if (diagnoseGdbOutput(after).fatal) return false
  return /\(gdb\)\s*$/.test(text.trimEnd())
}

/**
 * Kill every gdb process on the shell host that is a client of this debugger's gdb (or relay) port, plus ones running
 * the host's gdb binary with this module's probe relay, and the debugger's tmux server (`tmux -L boardlab-jtag`, which
 * holds its sessions and any gdb started by them). Only PIDs other than this ssh's own ancestry are killed: the command
 * finds them by `/proc/<pid>/cmdline`, not by a pattern bash matches (no `pkill -f`, which can match the shell itself).
 */
export async function killLeftoverGdb(host: HostSetting): Promise<void> {
  await killLeftoverGdbOn(shellHost(host), host)
  // Pre-shellOn sessions lived on the board host under the legacy name: clean those there too.
  if (shellHost(host) !== host.ssh) await killLeftoverGdbOn(host.ssh, host)
}

/**
 * On one machine: the module's tmux server (`-L boardlab-jtag`), then any gdb process running this host's gdb binary
 * with one of its GDB ports on the command line, and any ssh relay of those ports (the `-W` / configured relay line in
 * `/proc/<pid>/cmdline`) — by PID, never a `pkill -f` pattern. The relay is killed too because a leftover relay keeps
 * OpenOCD's single RSP connection open exactly as a leftover gdb does.
 */
async function killLeftoverGdbOn(where: string, host: HostSetting): Promise<void> {
  const tmux = `tmux -L ${TMUX_DIR} kill-server 2>/dev/null || true`
  const out = await sshRun(onMachine(host, where), `${tmux}; ${gdbScanScript(host)}`, 8000).catch(() => '')
  const pids = parseProcRows(out).map(row => row.pid)
  if (!pids.length) return
  await signalPids(host, where, pids, 'TERM')
  const started = Date.now()
  let alive = await alivePids(host, where, pids).catch(() => [] as number[])
  while (alive.length && Date.now() - started < 600) {
    await sleep(40)
    alive = await alivePids(host, where, alive).catch(() => [] as number[])
  }
  if (alive.length) await signalPids(host, where, alive, 'KILL')
}

/** Kill the module's tmux server on the shell host (every boardlab-jtag session, including gdb's) and the legacy one. */
export async function killTmuxServer(host: HostSetting): Promise<void> {
  await shellRun(host, `tmux -L ${TMUX_DIR} kill-server 2>/dev/null || true`, 8000).catch(() => {})
  if (shellHost(host) !== host.ssh) await sshRun(host, `tmux -L ${TMUX_DIR} kill-server 2>/dev/null || true`, 8000).catch(() => {})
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
    // gdb already said why it cannot connect (no more connections allowed / Remote communication error / E0E): fail
    // fast with that line instead of waiting out the timeout (feedback #126 §6f).
    const fatal = screen.split('\n').map(line => line.trim()).find(line => /no more connections allowed|Remote communication error|Target disconnected|Remote connection closed|Could not read registers|E0E/i.test(line))
    if (fatal) return { ok: false, note: `gdb 没有连上目标：${fatal}。${/no more connections allowed/i.test(fatal) ? '残留 gdb 占着 OpenOCD 的唯一连接，先清理旧 gdb/tmux 再重开' : '点「重开调试」重建 gdb；若 OpenOCD 日志有 DM/JTAG 异常，请断电重上电'}`, screen }
    await sleep(Math.max(1, Math.min(timings.gdbPollMs, Math.max(1, deadline - Date.now()))))
  }
  const tail = screen.split('\n').map(line => line.trimEnd()).filter(Boolean).slice(-4).join(' / ')
  return {
    ok: false,
    note: `gdb 没有连上目标（没看到 Remote debugging using 和 (gdb) 提示）：${tail || 'gdb 屏幕是空的'}`,
    screen,
  }
}

