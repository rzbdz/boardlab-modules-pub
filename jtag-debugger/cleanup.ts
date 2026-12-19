/**
 * `jtag detach` (拔下): release the whole chain a debugger owns, not only its record and gdb screen — its tmux server
 * and gdb sessions, leftover gdb / ssh-relay processes, and the OpenOCD listening on its TCL/GDB ports (also one a
 * person started by hand, e.g. on an isolated port of this host), then wait until the ports are really free. Every
 * step reports what was killed and what is still held, so the page / CLI can say the truth rather than "已拔下".
 *
 * Killing is always by PID found from `ss -ltnp` or `/proc/<pid>/cmdline` (procs.ts), never a `pkill -f` pattern that
 * could match the shell running the command or another debugger's processes.
 */
import type { HostSetting } from './settings.ts'
import { SESSION, TMUX_DIR, closeControl, controlDirectory, shellHost, shellRun, sshRun, type Shell } from './shell.ts'
import {
  describePids, establishedClients, gdbPortsOf, gdbScanScript, listeningOn, onMachine, parseProcRows, scanOpenocdProcesses,
  signalPids, terminatePids, type KilledProcess, type OccupiedPort,
} from './procs.ts'
import { openocdConfigFiles, openocdPorts } from './openocd.ts'

export interface CleanupReport {
  /** Processes that were sent a signal (and, by the verdict, ended). */
  killed: KilledProcess[]
  /** Places that were asked to stop (tmux sessions/server, ssh control master). */
  stopped: string[]
  /** Ports still occupied after the wait, with their PIDs and program. */
  occupied: OccupiedPort[]
  /** Clients still connected to the GDB port(s). */
  clients: number
  /** What could not be done, in plain words. */
  failures: string[]
  /** OpenOCD was actually listening on one of this debugger's ports when cleanup began. */
  openocd: boolean
  /** Residual was cleaned successfully (no occupied ports, no clients, no failures). */
  ok: boolean
}

export interface CleanupOptions {
  /** 'detach': kill this debugger's OpenOCD + gdb. 'reset': kill gdb and, when `openocd` is configured and no manual
   *  OpenOCD with a different config holds the port, kill OpenOCD so a fresh one starts. */
  mode: 'detach' | 'reset'
  stopTimeoutMs: number
  pollMs: number
}

const errText = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** Is a manual OpenOCD with a different config still listening on our ports (so `reset` should leave it alone)? */
async function foreignOpenocd(host: HostSetting, listening: OccupiedPort[], configs: string[]): Promise<{ pids: number[], names: string[] }> {
  const pids = [...new Set(listening.flatMap(entry => entry.pids))]
  if (!pids.length) return { pids: [], names: [] }
  // OpenOCDs running the host's configured command/config are ours to restart; any other OpenOCD on the port (a
  // manual instance with a different cfg, e.g. k3-sleep.cfg on an isolated port) is left alone by reset.
  const own = new Set((await scanOpenocdProcesses(host, openocdConfigFiles(host))).map(item => item.pid))
  const foreign = pids.filter(pid => !own.has(pid))
  const outside = listening.filter(entry => entry.pids.some(pid => foreign.includes(pid)))
  return { pids: foreign, names: [...new Set(outside.map(entry => (`${entry.name ?? 'process'} pid ${entry.pids.join(',')} 占着 ${entry.port}`)))] }
}

/**
 * Clean one debugger's chain. Order: the tmux sessions/server and the gdb screen being watched (they hold the GDB
 * port's only RSP connection), leftover gdb/relay processes, the OpenOCD owning the ports, then wait for the ports
 * and the clients to clear. Never throws for a failed kill — the failure is reported.
 */
export async function cleanupDebugger(host: HostSetting, options: CleanupOptions): Promise<CleanupReport> {
  const killed: KilledProcess[] = []
  const stopped: string[] = []
  const failures: string[] = []
  const gdbPorts = gdbPortsOf(host)
  const allPorts = [...new Set([...openocdPorts(host), ...gdbPorts])]
  const configs = openocdConfigFiles(host)
  const shellOn = shellHost(host)

  let listening: OccupiedPort[] = []
  try { listening = await listeningOn(host, allPorts) } catch (error) { failures.push(`查端口占用失败（${host.ssh}）：${errText(error)}`) }
  const openocd = listening.some(entry => entry.pids.length > 0 || entry.name?.includes('openocd') === true)
  // A reset must not kill a manual OpenOCD that runs a different config on the same ports: leave it, and say so.
  // Without a configured OpenOCD command, reset does not touch OpenOCD at all (only `detach` cleans it by port).
  const resetWithOpenocd = options.mode === 'reset' && configs.length > 0
  const foreign = resetWithOpenocd && openocd ? await foreignOpenocd(host, listening, configs) : { pids: [] as number[], names: [] as string[] }
  if (foreign.pids.length) failures.push(`端口上有配置不符的 OpenOCD（${foreign.names.join('；')}），reset 不杀它，请先手工确认`)

  // 1. tmux: this debugger's own sessions on the shell host, and the legacy name on the board host. Then the server if
  //    nothing else is using it (a session of another debugger is not ours to kill).
  try {
    await shellRun(host, `tmux -L ${TMUX_DIR} kill-session -t ${SESSION(host)} 2>/dev/null; tmux -L ${TMUX_DIR} kill-session -t boardlab-jtag-${host.id.replace(/[^A-Za-z0-9_-]/g, '-')} 2>/dev/null; true`).catch(() => {})
    if (shellOn !== host.ssh) await sshRun(host, `tmux -L ${TMUX_DIR} kill-session -t boardlab-jtag-${host.id.replace(/[^A-Za-z0-9_-]/g, '-')} 2>/dev/null; true`).catch(() => {})
    stopped.push('tmux 会话')
  } catch { /* the ssh itself would have failed below */ }

  // 2. Scan gdb / relay processes on both machines before the tmux server goes (so the gdb's parent is still visible).
  const machines = [...new Set([shellOn, host.ssh])]
  const gdbByMachine = new Map<string, KilledProcess[]>()
  for (const where of machines) {
    try {
      const out = await sshRun(onMachine(host, where), gdbScanScript(host), 8000).catch(() => '')
      gdbByMachine.set(where, parseProcRows(out).map(row => ({ pid: row.pid, name: row.kind === 'gdb' ? 'gdb' : 'ssh relay', detail: row.detail })))
    } catch (error) { failures.push(`查 ${where} 上的 gdb/relay 失败：${errText(error)}`) }
  }
  try {
    await shellRun(host, `tmux -L ${TMUX_DIR} kill-server 2>/dev/null || true`).catch(() => {})
    if (shellOn !== host.ssh) await sshRun(host, `tmux -L ${TMUX_DIR} kill-server 2>/dev/null || true`).catch(() => {})
  } catch { /* reported via the process / port checks */ }

  // 3. Kill leftover gdb / relays on whichever machine they were found (each host's own PIDs, never across hosts).
  const aliveGdb: Array<{ where: string, pid: number }> = []
  for (const where of machines) {
    const found = gdbByMachine.get(where) ?? []
    if (!found.length) continue
    const left = await terminatePids(host, where, found.map(proc => proc.pid), options.stopTimeoutMs, options.pollMs)
    for (const proc of found) if (!left.includes(proc.pid)) killed.push({ pid: proc.pid, name: proc.name, detail: `${where} ${proc.detail ?? ''}`.trim() })
    if (left.length) { aliveGdb.push(...left.map(pid => ({ where, pid }))); failures.push(`${where} 上 gdb/relay 还在：pid ${left.join(', ')}`) }
  }

  // 4. OpenOCD: by owner PID of the configured TCL/GDB/extra ports, plus the configured binary's process running this
  //    host's OpenOCD configs (e.g. an isolated-port instance started by hand with the same cfg). Nothing is signalled
  //    while anything unknown (not an OpenOCD and not one of our gdb/relay PIDs) holds the port.
  let openocdPids: number[] = []
  if (options.mode === 'detach' || resetWithOpenocd) {
    const portPids = [...new Set(listening.flatMap(entry => entry.pids))].filter(pid => !foreign.pids.includes(pid))
    let byConfig: KilledProcess[] = []
    // detach: any OpenOCD (by name/config/binary, also a manual instance on another config such as an isolated port).
    // reset: only the host's own config (a different config on the port was put in `foreign` and is left alone).
    const scanAll = options.mode === 'detach'
    try { byConfig = await scanOpenocdProcesses(host, configs, scanAll) } catch (error) { failures.push(`查 ${host.ssh} 上的 OpenOCD 进程失败：${errText(error)}`) }
    const namedOnPort = new Set(listening.flatMap(entry => entry.pids.filter(() => entry.name?.includes('openocd') === true)))
    const candidates = [...new Set([...portPids, ...byConfig.map(proc => proc.pid)])]
      // A PID the port owner lists is only killed when we know it is OpenOCD: named by `ss`, or found by our `/proc`
      // scan as an OpenOCD with this host's binary (detach) or config (reset). An unknown listener is left alone and
      // reported: never a guessed kill.
      .filter(pid => byConfig.some(proc => proc.pid === pid) || namedOnPort.has(pid))
    const unknown = listening.filter(entry => entry.pids.length && !entry.pids.some(pid => candidates.includes(pid)) && !entry.pids.every(pid => foreign.pids.includes(pid)))
    for (const entry of unknown) failures.push(`端口 ${entry.port} 被未知进程占着（${entry.name ?? '?'} pid ${entry.pids.join(',')}），不杀它，请手工确认`)
    openocdPids = candidates
    const described = await describePids(host, host.ssh, openocdPids)
    const left = await terminatePids(host, host.ssh, openocdPids, options.stopTimeoutMs, options.pollMs)
    for (const pid of openocdPids) if (!left.includes(pid)) {
      const info = described.get(pid)
      killed.push({ pid, name: info?.name || 'openocd', detail: info?.detail })
    }
  }

  // 5. Wait for the ports to be really released (TERM already sent; KILL was sent by terminatePids for survivors).
  const started = Date.now()
  let occupied: OccupiedPort[] = []
  let clients = 0
  let pushedNine = new Set<number>()
  for (;;) {
    try { occupied = await listeningOn(host, allPorts) } catch (error) { failures.push(`复查端口失败：${errText(error)}`); occupied = [] }
    try { clients = await establishedClients(host, gdbPorts) } catch { clients = 0 }
    if (!occupied.length && !clients && !aliveGdb.length) break
    // A port owner that survived TERM gets KILL once, after the first grace period.
    const elapsed = Date.now() - started
    if (elapsed >= options.stopTimeoutMs && !pushedNine.size) {
      // Only processes we identified as this debugger's OpenOCD are escalated: an unknown listener is reported, never
      // killed. (Nothing is signalled before the loop either, since only identified PIDs were sent TERM.)
      const ours = new Set(openocdPids)
      const survivors = occupied.flatMap(entry => entry.pids).filter(pid => ours.has(pid) && !pushedNine.has(pid))
      if (survivors.length) {
        pushedNine = new Set(survivors)
        await signalPids(host, host.ssh, survivors, 'KILL')
      }
    }
    if (elapsed > options.stopTimeoutMs * 2 + 1500) break
    await new Promise(resolve => setTimeout(resolve, Math.max(10, Math.min(options.pollMs, 300))))
  }

  // 6. Close this machine's ssh control master: a reused connection (and any relay riding on it) must not linger.
  for (const where of [...new Set([shellOn, host.ssh])]) {
    if (!controlDirectory()) break
    await closeControl(where)
    stopped.push(`ssh control ${where}`)
  }

  if (occupied.length) {
    failures.push(`端口仍被占用：${occupied.map(entry => `${entry.port}（${entry.name ?? '?'} pid ${entry.pids.join(',') || '未知'}）`).join('、')}`)
  }
  if (clients > 0) failures.push(`GDB 端口 ${host.gdb} 上仍有 ${clients} 个客户端连接`)
  for (const item of aliveGdb) if (!failures.some(line => line.includes(`pid ${item.pid}`))) failures.push(`${item.where} 上残留 pid ${item.pid}`)
  return { killed, stopped, occupied, clients, failures, openocd, ok: !occupied.length && clients === 0 && failures.length === 0 }
}

/** One human-readable line of what a cleanup did: killed PIDs, stopped things, and anything still held. */
export function cleanupReportLine(report: CleanupReport): string {
  const killed = report.killed.length
    ? report.killed.map(item => `${item.name} pid ${item.pid}`).join('、')
    : '没有残留进程'
  const stopped = report.stopped.length ? `；已停：${report.stopped.join('、')}` : ''
  const failed = report.failures.length ? `；未清干净：${report.failures.join('；')}` : ''
  return `${killed}${stopped}${failed}`
}

