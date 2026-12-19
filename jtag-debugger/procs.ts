/**
 * Processes and ports on a debugger's machines: who listens on its ports (OpenOCD), who is a gdb / ssh relay for its
 * GDB port, and how they are ended — always by PID found through `/proc/<pid>/cmdline` or `ss -ltnp`, never with a
 * `pkill -f` pattern that would match the shell running the command (or another debugger's processes).
 *
 * Nothing here holds module state; every function is handed the host it works on and runs over the module's ssh path,
 * so tests drive it with a fake `ssh` on PATH and never touch hardware.
 */
import { gdbBinaryName, quote, relayCommand, shellHost, shellWordsOf, sshRun } from './shell.ts'
import type { HostSetting } from './settings.ts'

export interface KilledProcess { pid: number, name: string, detail?: string }
export interface OccupiedPort { port: string, pids: number[], name?: string }

export const portOf = (address: string) => address.slice(address.lastIndexOf(':') + 1)
/** The basename of a POSIX path (no Node imports: this file is pure shell text + parsing). */
const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1)
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const numericPorts = (ports: string[]) => [...new Set(ports.filter(port => /^\d+$/.test(port)))]

/** The GDB port plus any extra (e.g. isolated-instance) ports configured for this debugger. */
export function gdbPortsOf(host: HostSetting): string[] {
  return numericPorts([portOf(host.gdb), ...(host.extraPorts ?? []).map(portOf)])
}

/** Every relay command line this host's gdb may spawn: the configured `relay`, or the default `ssh -W`, per port. */
export function relayCommandsOf(host: HostSetting): string[] {
  return [...new Set(gdbPortsOf(host).map(port => relayCommand(host, port)))]
}

/** A host entry addressed at another machine (`where`), for `sshRun`. */
export const onMachine = (host: HostSetting, where: string): HostSetting => where === host.ssh ? host : { ...host, ssh: where }

/**
 * `ss -ltnp` output parsed into the ports asked for: their owner PIDs and program names. A line without PIDs (another
 * user's process, no permission) still reports the port with `pids: []` and no name — never as free.
 */
export function parseListening(text: string, ports: string[]): OccupiedPort[] {
  const wanted = new Set(numericPorts(ports))
  const found = new Map<string, OccupiedPort>()
  for (const line of text.split('\n')) {
    const words = line.trim().split(/\s+/)
    if (words.length < 4 || words[0] !== 'LISTEN') continue
    const port = /:(\d+)$/.exec(words[3] ?? '')?.[1]
    if (!port || !wanted.has(port)) continue
    const entry = found.get(port) ?? { port, pids: [] }
    for (const match of line.matchAll(/pid=(\d+)/g)) {
      const pid = Number(match[1])
      if (!entry.pids.includes(pid)) entry.pids.push(pid)
    }
    const name = /users:\(+\(?"?([^",()]+)"?,pid=/.exec(line)?.[1]
    if (name && !entry.name) entry.name = name
    found.set(port, entry)
  }
  return [...found.values()].sort((a, b) => Number(a.port) - Number(b.port))
}

/** Which of `ports` are listening on the board host, with their owner PIDs (`ss -ltnp`). Throws if ssh fails. */
export async function listeningOn(host: HostSetting, ports: string[]): Promise<OccupiedPort[]> {
  const wanted = numericPorts(ports)
  if (!wanted.length) return []
  const out = await sshRun(host, `ss -ltnp 2>/dev/null || true`, 8000)
  return parseListening(out, wanted)
}

/** Count established TCP connections whose local or peer port is one of `ports`. */
export function parseEstablished(text: string, ports: string[]): number {
  const wanted = new Set(numericPorts(ports))
  let count = 0
  for (const line of text.split('\n')) {
    const words = line.trim().split(/\s+/)
    if (words.length < 2) continue
    const seen = words.map(word => /:(\d+)$/.exec(word)?.[1]).filter((port): port is string => !!port)
    if (seen.some(port => wanted.has(port))) count++
  }
  return count
}

/** How many clients (gdb / ssh relay) are still connected to the debugger's GDB port(s), read on the board host. */
export async function establishedClients(host: HostSetting, ports: string[]): Promise<number> {
  const wanted = numericPorts(ports)
  if (!wanted.length) return 0
  const out = await sshRun(host, `ss -tn state established 2>/dev/null || true`, 8000)
  return parseEstablished(out, wanted)
}

export function parseProcRows(out: string): Array<{ pid: number, kind: string, detail: string }> {
  return out.split('\n').flatMap(line => {
    const [pid, kind, ...rest] = line.split('\t')
    if (!/^\d+$/.test(pid ?? '')) return []
    return [{ pid: Number(pid), kind: kind ?? '', detail: rest.join('\t').replace(/[\t\r\n\x1f]+/g, ' ').trim().slice(0, 240) }]
  })
}

/**
 * Parse the line `kill -0 <pid>` / `/proc/<pid>/stat` alive check. Kept here so a fake `ssh` that answers
 * `kill -0` (as the bring-up fakes do) and one that answers `/proc` both read the same.
 */
export function parseAlive(out: string): boolean {
  return out.trim() === 'yes'
}

/**
 * The shell text the /proc scans share: skip our own shell (`$$`) and init (pid 1), read argv[0] and the full argv
 * with `\x1f` between arguments (`ARGV`), so a match is against complete arguments, not a substring of the line.
 */
const PROC_SCAN_HEAD = [
  'for d in /proc/[0-9]*; do p=${d#/proc/}; [ "$p" = "$$" ] && continue; [ "$p" = "1" ] && continue;',
  // One read of the cmdline per process: a process that vanished between readdir and the read, a zombie or another
  // user's kernel thread is skipped (`continue`) — no stray `/proc/<pid>/cmdline: No such file or directory`.
  '  [ -r "$d/cmdline" ] || continue; c=$(tr "\\0" " " 2>/dev/null < "$d/cmdline") || continue; [ -n "$c" ] || continue;',
  '  a=${c%% *}; [ -n "$a" ] || continue;',
]

/**
 * gdb processes (the host's gdb binary whose argv names one of its GDB ports, e.g. `127.0.0.1:<port>` in
 * `target remote`) and ssh relays (the configured relay command as its argv, or an `ssh` whose argv has `-W` for one of
 * the ports) on one machine, by `/proc/<pid>/cmdline`. Never a pattern the shell could match against itself.
 */
export function gdbScanScript(host: HostSetting): string {
  const bin = gdbBinaryName(host)
  const name = baseName(bin)
  const ports = gdbPortsOf(host)
  // A gdb's argv has the port inside `target remote 127.0.0.1:<port>` (or `target remote | …127.0.0.1:<port>…
  // --relay`); the match is on the joined argv with spaces around, so `:334` never matches `:3340`.
  const portBits = ports.flatMap(port => [`*"127.0.0.1:${port}"*`])
  void portBits
  const relays = relayCommandsOf(host)
  // The relay's argv as gdb runs it (the setting is shell text): first word = program, plus the exact port it relays.
  // A relay for port 3340 never matches 3341: the port is matched as an argument (tokens split on spaces/$IFS).
  const relayByProgram = new Map<string, { first: string, ports: Set<string> }>()
  for (const relay of relays) {
    const words = shellWordsOf(relay)
    const first = words[0] ?? ''
    if (!first) continue
    const entry = relayByProgram.get(first) ?? { first, ports: new Set<string>() }
    const joined = words.join(' ')
    for (const match of joined.matchAll(/127\.0\.0\.1:(\d+)/g)) entry.ports.add(match[1]!)
    relayByProgram.set(first, entry)
  }
  const relayLines = [...relayByProgram.values()].map(({ first, ports: relayPorts }) => {
    const rname = baseName(first)
    const pats = [...relayPorts].map(port => `*"127.0.0.1:${port}"*`).join('|')
    return `  elif [ "$a" = ${quote(first)} ] || [ "$b" = ${quote(rname)} ]; then case " $c " in ${pats ? pats : '*__none__*'}) printf '%s\\t%s\\t%s\\n' "$p" relay "$c" ;; esac;`
  })
  const gdbPortPats = portBits.join('|') || '*__never__*'
  return [
    `bin=${quote(bin)}; name=${quote(name)};`,
    ...PROC_SCAN_HEAD,
    '  b=${a##*/};',
    `  if [ "$a" = "$bin" ] || [ "$b" = "$name" ]; then case " $c " in ${gdbPortPats}) printf '%s\\t%s\\t%s\\n' "$p" gdb "$c" ;; esac;`,
    ...relayLines,
    '  fi;',
    'done',
    'true',
  ].join('\n')
}

/** gdb and ssh-relay processes for this debugger on one machine. */
export async function scanGdbProcesses(host: HostSetting, where = shellHost(host)): Promise<KilledProcess[]> {
  const out = await sshRun(onMachine(host, where), gdbScanScript(host), 15_000).catch(() => '')
  return parseProcRows(out).map(row => ({ pid: row.pid, name: row.kind === 'gdb' ? 'gdb' : 'ssh relay', detail: row.detail }))
}

/** gdb and ssh-relay processes for this debugger on the shell host and (when different) the board host. */
export async function scanGdbProcessesEverywhere(host: HostSetting): Promise<KilledProcess[]> {
  const out: KilledProcess[] = []
  for (const where of [...new Set([shellHost(host), host.ssh])]) out.push(...await scanGdbProcesses(host, where))
  return out
}

/**
 * OpenOCD processes on the board host: argv[0] is the configured binary (or any `openocd`), and the argv names one of
 * this host's configured `-f` configs — unless `anyConfig`, which finds any OpenOCD running the configured binary (used
 * only to avoid starting a second instance beside a manual one and for an unconfigured detach).
 */
export function openocdScanScript(host: HostSetting, configs: string[], anyConfig = false): string {
  const argvFirst = (host.openocd ?? '').trim().split(/\s+/).filter(Boolean)[0] ?? 'openocd'
  const name = baseName(argvFirst)
  // One balanced `case` pattern per config (`*" <cfg> "*` in the space-padded cmdline): the previous second alternative
  // `*" ${cfg} *)` had an unbalanced quote, so `sh` rejected the whole script (`Unterminated quoted string`) and the
  // scan always came back empty — every running OpenOCD then looked foreign to `reset` and was reported as 配置不符.
  const cfgBits = configs.map(cfg => `case " $c " in *" ${cfg} "*) matched=1 ;; esac;`)
  // With the host's `openocd` configured, a process is this debugger's when it runs that binary (or a process named
  // `openocd`); without it, any `openocd`. That covers a manual instance of the same binary with another config (e.g.
  // an isolated-port k3-sleep.cfg beside the configured k3.cfg) — a different program is never matched.
  return [
    `bin=${quote(argvFirst)}; name=${quote(name)};`,
    ...PROC_SCAN_HEAD,
    '  b=${a##*/};',
    host.openocd ? `  [ "$a" = "$bin" ] || [ "$b" = "$name" ] || [ "$b" = "openocd" ] || continue;` : '  [ "$b" = "openocd" ] || continue;',
    anyConfig || !cfgBits.length ? `  printf '%s\\t%s\\t%s\\n' "$p" openocd "$c";` : `  matched=0; ${cfgBits.join(' ')} [ "$matched" = 1 ] && printf '%s\\t%s\\t%s\\n' "$p" openocd "$c";`,
    'done',
    'true',
  ].join('\n')
}

/**
 * OpenOCD processes on the board host: when `anyConfig` is false, only those running this host's configured `-f`
 * configs; when true, any OpenOCD started with the configured binary (a manual instance on another config too).
 */
export async function scanOpenocdProcesses(host: HostSetting, configs: string[], anyConfig = false): Promise<KilledProcess[]> {
  const out = await sshRun(host, openocdScanScript(host, configs, anyConfig), 15_000).catch(() => '')
  return parseProcRows(out).map(row => ({ pid: row.pid, name: 'openocd', detail: row.detail }))
}

/** Command lines (and program names) of specific PIDs on one machine, for an honest report of what was killed. */
export async function describePids(host: HostSetting, where: string, pids: number[]): Promise<Map<number, { name: string, detail: string }>> {
  const found = new Map<number, { name: string, detail: string }>()
  if (!pids.length) return found
  const script = `for p in ${pids.join(' ')}; do a=$(tr "\\0" "\\n" < "/proc/$p/cmdline" 2>/dev/null | head -1); [ -n "$a" ] || continue; c=$(tr "\\0" " " < "/proc/$p/cmdline" 2>/dev/null); printf '%s\\t%s\\t%s\\n' "$p" "\${a##*/}" "$c"; done; true`
  const out = await sshRun(onMachine(host, where), script, 8000).catch(() => '')
  for (const row of parseProcRows(out)) found.set(row.pid, { name: row.kind, detail: row.detail })
  return found
}

/** Send TERM (or KILL) to PIDs on one machine; never a pkill pattern. */
export async function signalPids(host: HostSetting, where: string, pids: number[], signal: 'TERM' | 'KILL'): Promise<void> {
  if (!pids.length) return
  const verb = signal === 'KILL' ? 'kill -9' : 'kill'
  await sshRun(onMachine(host, where), `for p in ${pids.join(' ')}; do ${verb} "$p" 2>/dev/null || true; done`, 8000).catch(() => {})
}

/** Which of `pids` are still alive (not zombies) on one machine, read from `/proc/<pid>/stat`. */
export async function alivePids(host: HostSetting, where: string, pids: number[]): Promise<number[]> {
  if (!pids.length) return []
  const alive: number[] = []
  for (const pid of pids) {
    const out = await sshRun(onMachine(host, where), `if [ -d /proc ]; then s=$(awk '{print $3}' "/proc/${pid}/stat" 2>/dev/null); [ -n "$s" ] && [ "$s" != "Z" ] && echo yes || true; else kill -0 ${pid} 2>/dev/null && echo yes || true; fi`, 8000)
    if (parseAlive(out)) alive.push(pid)
  }
  return alive
}

/** TERM the PIDs, wait up to `timeoutMs`, KILL any left, wait a little; returns the PIDs that survived. */
export async function terminatePids(host: HostSetting, where: string, pids: number[], timeoutMs: number, pollMs = 50): Promise<number[]> {
  if (!pids.length) return []
  await signalPids(host, where, pids, 'TERM')
  const started = Date.now()
  let alive = await alivePids(host, where, pids)
  while (alive.length && Date.now() - started < Math.max(1, timeoutMs)) {
    await sleep(Math.max(5, Math.min(pollMs, 250)))
    alive = await alivePids(host, where, alive)
  }
  if (alive.length) {
    await signalPids(host, where, alive, 'KILL')
    const killStart = Date.now()
    alive = await alivePids(host, where, alive)
    while (alive.length && Date.now() - killStart < 1000) {
      await sleep(Math.max(5, Math.min(pollMs, 200)))
      alive = await alivePids(host, where, alive)
    }
  }
  return alive
}
