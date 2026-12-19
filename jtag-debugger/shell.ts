/**
 * The debugger's gdb shell: the ssh, the tmux session on the machine the shell runs on, the OpenOCD TCL client, and the
 * small pieces those are built from (the shell command gdb is started with, keys for `tmux send-keys`, the targets
 * table). The module's entry (`index.ts`) sets it up; nothing here holds module state.
 */
import { execFile, type ChildProcess } from 'node:child_process'
import { chmodSync, mkdirSync } from 'node:fs'
import { BoardError } from 'boardlab'
import type { HostSetting } from './settings.ts'
import { diagnoseLog } from './diagnose.ts'

export const DEFAULT_TIMEOUT = 12_000
export const quote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`
/** gdb's own words, without the terminal's escape sequences. */
export const stripAnsi = (text: string) => text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07]*\x07/g, '')

/** One host's gdb: the ssh running `tmux attach`, its screen, and everyone watching or typing. */
export interface Shell {
  host: HostSetting
  child: ChildProcess
  /** What the screen printed, decoded (a chunk boundary never splits a character in two). */
  outputs: Set<(text: string) => void>
  ended: Set<(why: string) => void>
  rows: number
  cols: number
  /** Set when this attach is dropped on purpose (a new one for the same debugger replaces it, or 「重开调试」 replaces it). */
  detaching?: boolean
  /** Set when 「重开调试」 is killing this screen to make a new gdb: pages wait for the restart, not a reconnect. */
  restarting?: boolean
  /** Set when the attach failed in a way that retrying cannot fix (a fatal communication error, a missing session, …). */
  fatal?: boolean
  /** gdb has lost its target (`Remote communication error` …) and has not come back since: offer 「重开 gdb」. */
  lost?: boolean
  /** Why, in the tool's own words (a gdb line, or OpenOCD's `not examined`), for the page to show. */
  lostReason?: string
  /** What the person should do about a lost target / fatal communication error (`请断电重上电…`). */
  advice?: string
  /** Stops the watcher of OpenOCD's log bound to this session, when the session ends. */
  stopLog?: () => void
  /**
   * How many streams are watching this screen. The ssh is shared by every page: while one is still open it is not
   * killed and replaced (that closes the other page's view of the session), and when the last one closes it is.
   */
  viewers: number
}

/** A small python client for OpenOCD's TCL port: `\x1a` ends a command and each reply. */
function tclScript(address: string, command: string, connectTimeout = 6): string {
  // `[addr]:port` (an IPv6 literal) and `host:port`; a value without a colon is a bare port on loopback.
  const found = /^(\[[0-9A-Fa-f:.]+\]|[^\s:[\]/]*):(\d+)$/.exec(address)
  const host = found ? (found[1]!.replace(/^\[(.*)\]$/, '$1')) : '127.0.0.1'
  const port = found ? Number(found[2]) : Number(address)
  return [
    'import socket,sys',
    `s=socket.create_connection((${JSON.stringify(host)}, ${port}),timeout=${Math.max(0.2, connectTimeout)})`,
    `s.sendall(${JSON.stringify(command)}.encode()+b'\\x1a')`,
    'buf=b""',
    'while True:',
    '    d=s.recv(65536)',
    '    if not d: break',
    '    buf+=d',
    '    if b"\\x1a" in buf: break',
    's.close()',
    'sys.stdout.write(buf.decode("utf-8","replace").replace("\\x1a",""))',
  ].join('\n')
}

export const SSH = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=8']

/**
 * A connection reused across commands to the same machine, when the module was given a place for its sockets
 * (`ctx.stateDir`): every page draw otherwise pays a fresh ssh handshake — a few hundred milliseconds each, and the
 * debuggers endpoint runs several — while the poll runs every few seconds. `%C` is ssh's hash of the destination, so
 * different hosts never share one. `ControlPersist` keeps it open between draws; ssh drops it by itself if it goes
 * stale, and the next command makes a new one.
 */
let control: string[] = []
let controlDir = ''
export function useControl(dir: string) {
  // The directory is this user's own (0700, under boardd's state): an ssh master's socket must not sit where others
  // can reach it, and it must not be a path `/tmp`-style sharing refuses.
  if (dir) { try { mkdirSync(dir, { recursive: true, mode: 0o700 }); chmodSync(dir, 0o700) } catch { /* boardd will say so on the first command */ } }
  controlDir = dir
  control = dir ? ['-o', 'ControlMaster=auto', '-o', `ControlPath=${dir.replace(/%/g, '%%')}/%C`, '-o', 'ControlPersist=120'] : []
}

/** Where the persistent ssh control sockets live (empty when the module was given no state dir). */
export const controlDirectory = () => controlDir

/**
 * End the persistent ssh master connection to one machine, so no ssh relay / control socket for a detached debugger
 * lingers. `ssh -O exit` asks the master owning the socket to stop; a machine with no master is a harmless no-op.
 */
export function closeControl(where: string): Promise<void> {
  if (!control.length) return Promise.resolve()
  return new Promise(resolve => {
    execFile('ssh', [...SSH, ...control, '-O', 'exit', where], { timeout: 5000 }, () => resolve())
  })
}

/** Run something on a machine over ssh, its stdout back. */
function sshTo(where: string, command: string, timeoutMs = DEFAULT_TIMEOUT): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('ssh', [...SSH, ...control, where, command], { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) return reject(new BoardError('hardware', `${where}：${stderr.trim() || (error as Error).message}`))
      resolve(stdout)
    })
  })
}

/** Run something on the board host over ssh. */
export function sshRun(host: HostSetting, command: string, timeoutMs = DEFAULT_TIMEOUT): Promise<string> {
  return sshTo(host.ssh, command, timeoutMs)
}

/**
 * The machine a debugger's gdb shell runs on: the board host unless the settings name another (`shellOn`), the one
 * that has the kernel's symbols and source.
 */
export const shellHost = (host: HostSetting) => host.shellOn ?? host.ssh

/** Run something on the machine the shell runs on. */
export const shellRun = (host: HostSetting, command: string, timeoutMs = DEFAULT_TIMEOUT) => sshTo(shellHost(host), command, timeoutMs)

/** One TCL command on the host's OpenOCD, its reply with the framing removed. */
export const tcl = (host: HostSetting, command: string, timeoutMs = DEFAULT_TIMEOUT, connectTimeout = 6) =>
  sshRun(host, `python3 -c ${quote(tclScript(host.tcl, command, connectTimeout))}`, timeoutMs + 4000)

export interface Target { name: string, state: string }

/**
 * Whether a target is in a state that means it is there: halted, running or debugging. `unknown` and `examination
 * failed` are a target OpenOCD could not examine; `tap-disabled` is a probe that went away.
 */
export const targetUsable = (state: string) => /^(halted|running|debug)$/i.test(state)

/** Targets OpenOCD lists that it could not examine (unknown, examination failed, unavailable, tap-disabled). */
export const isUnavailable = (state: string) => !targetUsable(state) && state !== 'reset'

/** `targets`' table as names and states. */
export function parseTargets(text: string): Target[] {
  return text.split('\n').flatMap(line => {
    const found = line.match(/^\s*\d+\*?\s+(\S+)\s+\S+\s+\S+\s+\S+\s+(\S+)/)
    return found ? [{ name: found[1]!, state: found[2]! }] : []
  })
}

export interface Snapshot {
  host: string
  /** The first read for this host has not come back yet: the lists are empty because they are not known, not because
   *  the target has none. */
  reading?: boolean
  reachable: boolean
  reason?: string | null
  targets: Target[]
  /**
   * The probe itself is gone: OpenOCD still answers, but every target it lists is disabled — the JTAG device was
   * unplugged (or lost power) while OpenOCD kept running and its target list is the one it cached.
   */
  probe?: 'gone' | null
  /** Why the probe is gone, in OpenOCD's own words (`tap-disabled`): what the page shows a person at the bench. */
  probeReason?: string | null
  /** Targets OpenOCD lists but could not examine: the board is reset, unpowered, or too many harts are offline. */
  examined?: boolean
  unavailable?: number
  /** What OpenOCD's log last said about a failed examination (the target is not examined), for `lost`. */
  lostReason?: string | null
  /** What the person should do (`请断电重上电…`), from the log's error class; null when healthy. */
  advice?: string | null
  /** Hint shown when several targets are unavailable: a 1x1 host may be what this board needs. */
  hint?: string | null
  /** Error class from the log (`dm-busy`, `probe`, `dm`, `examine`, `timeout`, `config`). */
  diagnosis?: string
  /** How many targets this snapshot halted to read (and restarted after it): a board that was running when it was asked. */
  halts: number
  registers: Array<{ label: string, value: string }>
  /** TCL register reads were skipped: a debug session (gdb screen) is open, or OpenOCD is being restarted. */
  tclPaused?: boolean
  at: string
}

export interface SnapshotOptions {
  /**
   * Read registers (halting a running target for it). False while a debug session is open: the periodic snapshot then
   * reads only `targets`, never `halt`/`reg`/`resume` against a target gdb or OpenOCD is using (feedback #126 §3).
   */
  registers?: boolean
}

/**
 * What a host's debugger is doing now: its targets and, while one is stopped, that target's registers. The first
 * *halted* target is the one read — on a board with sixteen harts the lowest-numbered one is often running while another
 * is stopped, and a stopped hart is what a person asked to look at. When every target is running, the first is halted
 * for the read and started again afterwards (`halts` counts what the snapshot itself stopped): a snapshot of a running
 * board is a register set, not an empty answer.
 *
 * Every register is read as `reg <name>` and collected into one string. Two things about OpenOCD's TCL server shaped
 * this: it answers a script with the **last** line's value (so a plain run of `reg` lines returns only the final
 * register), and it reads a bare word (`mcause`) as a command that does not exist, failing the whole reply. Each
 * register is caught on its own, so a target that does not know one CSR still answers for the others.
 */
export async function snapshot(host: HostSetting, options: SnapshotOptions = {}): Promise<Snapshot> {
  const at = new Date().toISOString()
  const readRegisters = options.registers !== false
  try {
    const targets = parseTargets(await tcl(host, 'targets'))
    // OpenOCD keeps listing the targets of a probe that was unplugged: every one of them is disabled, and nothing can be
    // halted or read. That is the probe, not the board — say so rather than as sixteen broken harts.
    const gone = targets.length > 0 && targets.every(target => target.state === 'tap-disabled')
    if (!targets.length || gone) return { host: host.id, reachable: true, targets, ...(gone ? { probe: 'gone' as const, probeReason: 'tap-disabled' } : {}), halts: 0, registers: [], at }
    // A board OpenOCD could not examine (reset in progress, not powered, `not examined` / `examination failed`): say
    // so instead of a table of `unknown`, and read no registers from a target that is not there.
    const unavailable = targets.filter(target => isUnavailable(target.state)).length
    const multipleUnavailable = targets.length >= 2 && unavailable >= 2
    const hint = multipleUnavailable
      ? `多数目标未识别（${unavailable}/${targets.length}）：板子可能还没上电/复位完；若这块板只 online 一个核，hosts 项配 cores: "1x1" 可避免其余 hart examination failed`
      : null
    if (unavailable === targets.length) {
      return { host: host.id, reachable: true, targets, examined: false, unavailable, hint, halts: 0, registers: [], at }
    }
    // Only a target that is really examined is halted or has its registers read: sending `halt`/`reg` to an unexamined
    // target is what produced `not examined` spam and OpenOCD's `riscv_reg_get` assertion (feedback #126 §3). A usable
    // target (halted/running) is the one to look at; an `unknown`/`examination failed` one is skipped, never poked.
    const usable = targets.filter(target => targetUsable(target.state))
    if (!usable.length) {
      return { host: host.id, reachable: true, targets, examined: false, unavailable, hint, halts: 0, registers: [], at }
    }
    // A debug session is occupying the target (gdb screen open): only the target table was read, never halt/reg.
    if (!readRegisters) {
      return { host: host.id, reachable: true, targets, examined: true, unavailable, hint, halts: 0, registers: [], tclPaused: true, at }
    }
    // A board that is running is halted for the read: an empty register set reads as a debugger that found nothing, and
    // what a person asking for a snapshot wants to see is where the board is. It is started again afterwards, so the
    // snapshot leaves a running board running.
    let halts = 0
    let stopped = usable.find(target => target.state === 'halted')
    if (!stopped && usable[0]) {
      try { await tcl(host, `targets ${usable[0].name}\nhalt`); halts = 1; stopped = { ...usable[0], state: 'halted' } } catch { stopped = undefined }
    }
    const registers: Array<{ label: string, value: string }> = []
    if (stopped) {
      const script = [
        `targets ${stopped.name}`,
        'set out ""',
        ...REGISTERS.map(name => `if {[catch {reg ${name}} v]} { set v "" }; append out $v "\n"`),
        'set out',
      ]
      for (const line of (await tcl(host, script.join('\n'))).split('\n')) {
        const found = line.match(/^(\S+(?: \(\/\d+\))?):\s+(0x[0-9a-f]+|\d+)/)
        if (found) registers.push({ label: found[1]!, value: found[2]! })
      }
    }
    if (halts && stopped) { try { await tcl(host, `targets ${stopped.name}\nresume`) } catch {} }
    return { host: host.id, reachable: true, targets, examined: true, unavailable, hint, halts, registers, at }
  } catch (error) {
    return { host: host.id, reachable: false, reason: (error as Error).message, targets: [], halts: 0, registers: [], at }
  }
}

/** OpenOCD's own words for a failed examination, and for a success that supersedes them. */
export const EXAM_FAILURE = /Examination failed|not examined|Could not read dtmcontrol|Polling failed, trying to reexamine|DM didn't acknowledge reset|LIBUSB_ERROR_NO_DEVICE|abstractcs=0x|waiting for busy to go low|OpenOCD only supports Debug Module version|dtmcs\.version changed|Failed to send data to device|E0E|riscv_reg_get/i
export const EXAM_SUCCESS = /Examination succeed/i
/** A bare `Examination failed` says less than the line that explains it (`not examined`, `dtmcontrol`). */
const EXAM_GENERIC = /^\s*(?:Error:\s*)?Examination failed\s*$/i

/**
 * What OpenOCD's log last said about examination: a failure to surface as `lost`, or a success that clears it. A
 * generic `Examination failed` does not replace a more specific failure line before it, so the reason a person sees
 * stays `not examined` / `Could not read dtmcontrol` rather than the summary.
 */
export function logVerdict(text: string): { lost?: string, ok?: boolean } {
  let lost: string | undefined
  let ok = false
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    if (EXAM_FAILURE.test(trimmed)) {
      if (!(EXAM_GENERIC.test(trimmed) && lost)) lost = trimmed
      ok = false
    } else if (EXAM_SUCCESS.test(trimmed)) { lost = undefined; ok = true }
  }
  return lost ? { lost } : ok ? { ok: true } : {}
}

/**
 * A snapshot that also consults OpenOCD's log when TCL cannot name a healthy target: `Examination failed` / `not
 * examined` is the target gone even if the table still carries a stale state, and a later `Examination succeed` clears
 * it. The log tail read here is the host's OpenOCD log file (the default or `openocdLog`).
 */
export async function readSnapshotOf(host: HostSetting, options: SnapshotOptions = {}): Promise<Snapshot> {
  const snap = await snapshot(host, options)
  if (!host.openocd) return snap
  // OpenOCD's log is the authority on examination: a stale TCL table may still say `running` after
  // `Examination failed`, and a later `Examination succeed` says the target came back.
  const path = host.openocdLog || '~/.local/state/boardlab/openocd.log'
  const file = path.startsWith('~/') ? `"$HOME"/${quote(path.slice(2))}` : quote(path)
  const tail = (await sshRun(host, `tail -n 30 ${file} 2>/dev/null || true`, 8000).catch(() => '')).trim()
  if (!tail) return snap
  const verdict = logVerdict(tail)
  if (verdict.lost) {
    snap.lostReason = verdict.lost
    // A failed examination is the target gone even if the table still carries a state for it.
    if (snap.targets.length > 0) snap.examined = false
    // Classify the log's failure: DM busy / dmstatus / LIBUSB / not examined get the "power cycle" advice, a config
    // error gets the config advice (feedback #126 §4–5).
    const diag = diagnoseLog(tail)
    if (diag.fatal) { snap.advice = diag.advice ?? null; (snap as Snapshot & { diagnosis?: string }).diagnosis = diag.kind }
  } else if (verdict.ok && snap.examined === false) {
    // The log says a target was examined: clear the log's lost mark, but the TCL table still has to show a usable
    // target — an old success does not make an all-`unknown` table healthy.
    snap.lostReason = null
    snap.advice = null
  }
  return snap
}

/** The registers a stopped hart is shown with: where it is, and the trap it is in. */
const REGISTERS = ['pc', 'sp', 'ra', 'mcause', 'mstatus']

/**
 * The gdb the shell's tmux session runs: attach to OpenOCD, pick the target, hand over the terminal.
 *
 * When the shell is on another machine than the probe, gdb reaches the probe's GDB server through a **remote pipe**
 * (`target remote | ssh -W 127.0.0.1 <port> <board host>`): RSP travels inside ssh, nothing listens beyond loopback,
 * and OpenOCD still sees one GDB client. `set width 0` (unlimited) keeps a long command's echo on one line, which is
 * what lets a reply be read back from the pane.
 */
/**
 * The relay command gdb's `target remote | …` runs for a given GDB port: the host's configured `relay` with `{port}`
 * substituted, or the default `ssh -W`. Also the exact command line a leftover relay process carries.
 */
/** A shell command line split into words, honouring its quotes (a host's setting is shell text). */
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
export const shellWordsOf = shellWords

export function relayCommand(host: HostSetting, port: string): string {
  return (host.relay ?? `ssh -o BatchMode=yes -o ConnectTimeout=8 -W 127.0.0.1:{port} ${host.ssh}`).replaceAll('{port}', port)
}

export function shellCommand(host: HostSetting): string {
  const port = host.gdb.slice(host.gdb.lastIndexOf(':') + 1)
  const gdb = host.gdbBin ?? 'gdb-multiarch'
  const select = host.target ? ` -ex ${quote(`thread ${host.target}`)}` : ''
  const remote = host.shellOn
    ? `target remote | ${relayCommand(host, port)}`
    : `target remote 127.0.0.1:${port}`
  // Peripheral registers / BROM by default: virtual-to-physical translation off, memory access through the DM's system
  // bus rather than the program buffer (progbuf). Writing an MMIO register through progbuf hangs the DM (`abstractcs`
  // busy → target not examined → gdb E0E); `sysbus` writes 32-bit MMIO reliably (feedback #126 §8). A kernel-debug host
  // can set `gdbVirt2Phys: 'on'` / `gdbMemAccess: 'progbuf'` to get the other behaviour back.
  const monitors: string[] = []
  if (host.gdbVirt2Phys !== 'none') monitors.push(`monitor riscv virt2phys_mode ${host.gdbVirt2Phys ?? 'off'}`)
  if (host.gdbMemAccess !== 'none') monitors.push(`monitor riscv set_mem_access ${host.gdbMemAccess ?? 'sysbus'}`)
  const init = monitors.map(item => ` -ex ${quote(item)}`).join('')
  return `${gdb} -q -nx -ex ${quote('set pagination off')} -ex ${quote('set confirm off')} -ex ${quote('set width 0')} ` +
    `-ex ${quote(`set architecture ${host.arch ?? 'riscv:rv64'}`)} -ex ${quote(remote)}${init}${select}`
}

/**
 * A burst of keys for `tmux send-keys`: plain text goes literally, a control byte goes as the key name tmux knows
 * (`\x03` -> `C-c`). Without this, Ctrl-C is written as a raw byte and tmux does not treat it as the interrupt key.
 */
export function sendKeys(session: string, data: string): string {
  const names: Record<number, string> = { 3: 'C-c', 4: 'C-d', 26: 'C-z', 27: 'Escape', 9: 'Tab', 13: 'Enter', 10: 'Enter', 127: 'BSpace' }
  const out = `tmux -L ${TMUX_DIR} send-keys -t ${session}`
  let literal = ''
  const parts: string[] = []
  const flush = () => { if (literal) { parts.push(`-l ${quote(literal)}`); literal = '' } }
  for (const char of data) {
    const code = char.charCodeAt(0)
    if (code < 32 || code === 127) { flush(); parts.push(names[code] ?? `-l ${quote(char)}`) }
    else literal += char
  }
  flush()
  return `${out} ${parts.join(' ')}`
}

/**
 * The tmux server this module uses, on the machine the shell runs on: a directory of its own (`-L`), never the default
 * server a person's own sessions live on. Killing or listing this module's sessions must not touch anyone else's.
 */
export const TMUX_DIR = 'boardlab-jtag'

/**
 * The tmux session that holds a debugger's gdb: named for the debugger **and the machine its gdb runs on**, because two
 * machines' tmux servers are different worlds — moving `shellOn` from the board host to a build server must not make the
 * page attach to an empty session of the same name left on the other one. No `.` in a name: tmux reads `a.b` as window
 * `.` pane, and an address in the name made every `-t` fail with "can't find window".
 */
export const SESSION = (host: HostSetting) =>
  `boardlab-jtag-${host.id.replace(/[^A-Za-z0-9_-]/g, '-')}-${shellHost(host).replace(/[^A-Za-z0-9_-]/g, '-')}`

/** The name the sessions had before `shellOn`: killed on both machines so its gdb stops holding the probe. */
export const LEGACY = (host: HostSetting) => `boardlab-jtag-${host.id.replace(/[^A-Za-z0-9_-]/g, '-')}`

/** `LEGACY` under another name (a caller naming what it kills, not the history). */
export const legacySession = LEGACY

/** The gdb binary a host's session runs, without the `-ex` options. */
export const gdbBinaryName = (host: HostSetting) => (shellCommand(host).trim().split(/\s+/)[0] ?? 'gdb-multiarch')

/**
 * What gdb's line for one command in the pane says: the reply is between the echoed command and the prompt after it. The
 * last line that carries the echo is the one to read after; every line after it up to a bare `(gdb)` is the answer.
 * gdb is started with `set width 0`, so its echo is never wrapped.
 */
export function replyOf(screen: string, command: string): string {
  const lines = screen.split('\n')
  const wanted = command.split('\n')[0]!.trim()
  let first = -1
  for (let at = 0; at < lines.length; at++) if (lines[at]!.trimEnd().endsWith(wanted)) first = at
  if (first < 0) return lines.slice(-6).join('\n').trim()
  const reply: string[] = []
  for (let at = first + 1; at < lines.length; at++) {
    if (/^\(gdb\)\s*$/.test(lines[at]!.trim())) break
    reply.push(lines[at]!)
  }
  return reply.join('\n').trim()
}
