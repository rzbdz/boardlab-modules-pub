/**
 * The `jtag-debugger` module: a board host's JTAG debugger, attached to a board, used from the page as a real GDB shell.
 *
 * A **debugger** is one host's OpenOCD — a scarce resource, not a slot. Marking it attached to a board records a
 * physical fact (the probe is wired there) and needs no lock; anything that *acts* on the core still needs the board's
 * lock.
 *
 * The shell is the console's shape, and nothing more: a `tmux` session on the host runs one `gdb`; boardd holds **one
 * ssh** to it (`tmux attach`), and the page reads that stream (SSE) and writes keys into it (POST). One process, one
 * connection, the same for a person and an agent, so nobody fights over OpenOCD's single GDB client. The tmux session
 * outlives the page, boardd and the ssh: gdb is where it was left until the debugger is detached.
 *
 * The entry is TypeScript run directly by boardd (Node 24 strips types), so copying the directory into a market and
 * naming it in `market.json` is the whole deployment.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { BoardError, EventStream, type Module } from 'boardlab'

/** One host's OpenOCD, as the settings name it. */
export interface HostSetting {
  /** What the page calls it (`k3-75`); also the debugger's id. */
  id: string
  /** `user@host` for `ssh`. */
  ssh: string
  /** A name the page shows (`10.0.0.75 上的 J-Link`). */
  title?: string
  /** The OpenOCD TCL port on that machine (`127.0.0.1:16663`), for the state snapshot. */
  tcl: string
  /** The OpenOCD GDB port on that machine (`127.0.0.1:3340`), where the shell's gdb attaches. */
  gdb: string
  /**
   * Where the gdb shell runs, when it is not on the board host: `user@host` with the kernel's symbols and source (a
   * build server). Its gdb reaches the probe's GDB server over a remote pipe (`ssh -W`, see `relay`), so no
   * port is opened anywhere. Unset: the shell runs on the board host, beside OpenOCD.
   */
  shellOn?: string
  /** The gdb binary on the shell's machine (`gdb-multiarch`; `gdb` on a build server whose gdb speaks RISC-V). */
  gdbBin?: string
  /**
   * The command gdb pipes the probe's RSP through on the shell's machine, `{port}` standing for the GDB port
   * (`ssh -o BatchMode=yes -W 127.0.0.1:{port} root@10.0.0.75`). Unset: `ssh -o BatchMode=yes -W 127.0.0.1:{port} <ssh>`,
   * which needs nothing installed on the board host.
   */
  relay?: string
  /** The target to select when the shell starts (`k3.x100.0`); the hwthread composite when unset. */
  target?: string
  /**
   * How to start OpenOCD on the board host, e.g. `/opt/jtag/openocd -f /tmp/k3.cfg`. Set, and `重开 gdb` also restarts
   * OpenOCD — a board that was reset leaves the running OpenOCD unexamined for good, and only a fresh process recovers.
   */
  openocd?: string
  /** Where OpenOCD's own log goes on the board host (default `/tmp/boardlab-openocd.log`). */
  openocdLog?: string
}

export interface JtagSettings { hosts: HostSetting[], timeoutMs?: number }

/** Where a debugger stands: being carried around, or strapped to a board. */
export interface Attachment {
  debuggerId: string
  board: string
  /** Who marked it: the person at the bench. */
  holder: string
  since: string
}

const DEFAULT_TIMEOUT = 12_000
const quote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`
/** gdb's own words, without the terminal's escape sequences. */
const stripAnsi = (text: string) => text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07]*\x07/g, '')

/** One host's gdb: the ssh running `tmux attach`, its screen, and everyone watching or typing. */
interface Shell {
  host: HostSetting
  child: ChildProcess
  outputs: Set<(data: Buffer) => void>
  ended: Set<(why: string) => void>
  rows: number
  cols: number
  /** How many times an attach that ended at once has been retried, and whether it ever stayed up. */
  retries: number
  lived: boolean
  /** Set when this attach is dropped on purpose (a new one for the same debugger replaces it). */
  detaching?: boolean
  /** gdb has lost its target (`Remote communication error` …) and has not come back since: offer 「重开 gdb」. */
  lost?: boolean
  /**
   * How many streams are watching this screen. The ssh is shared by every page: while one is still open it is not
   * killed and replaced (that closes the other page's view of the session), and when the last one closes it is.
   */
  viewers: number
}

/** A small python client for OpenOCD's TCL port: `\x1a` ends a command and each reply. */
function tclScript(address: string, command: string): string {
  const at = address.lastIndexOf(':')
  const host = at < 0 ? '127.0.0.1' : address.slice(0, at)
  const port = at < 0 ? Number(address) : Number(address.slice(at + 1))
  return [
    'import socket,sys',
    `s=socket.create_connection((${JSON.stringify(host)}, ${port}),timeout=6)`,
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

const SSH = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=8']

/**
 * A connection reused across commands to the same machine, when the module was given a place for its sockets
 * (`ctx.stateDir`): every page draw otherwise pays a fresh ssh handshake — a few hundred milliseconds each, and the
 * debuggers endpoint runs several — while the poll runs every few seconds. `%C` is ssh's hash of the destination, so
 * different hosts never share one. `ControlPersist` keeps it open between draws; ssh drops it by itself if it goes
 * stale, and the next command makes a new one.
 */
let control: string[] = []
export function useControl(dir: string) {
  if (dir) { try { mkdirSync(dir, { recursive: true, mode: 0o700 }) } catch { /* boardd will say so on the first command */ } }
  control = dir ? ['-o', 'ControlMaster=auto', '-o', `ControlPath=${dir.replace(/%/g, '%%')}/%C`, '-o', 'ControlPersist=120'] : []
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
export const tcl = (host: HostSetting, command: string, timeoutMs = DEFAULT_TIMEOUT) =>
  sshRun(host, `python3 -c ${quote(tclScript(host.tcl, command))}`, timeoutMs + 4000)

export interface Target { name: string, state: string }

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
  registers: Array<{ label: string, value: string }>
  at: string
}

/** What a host's debugger is doing now: its targets and, while stopped, the first target's registers. */
export async function snapshot(host: HostSetting): Promise<Snapshot> {
  const at = new Date().toISOString()
  try {
    const targets = parseTargets(await tcl(host, 'targets'))
    if (!targets.length) return { host: host.id, reachable: true, targets, registers: [], at }
    const first = targets[0]!
    const registers: Array<{ label: string, value: string }> = []
    if (first.state === 'halted') {
      for (const line of (await tcl(host, `targets ${first.name}\nreg pc\nreg sp\nreg ra\nmcause\nmstatus`)).split('\n')) {
        const found = line.match(/^(\S+(?: \(\/\d+\))?):\s+(0x[0-9a-f]+|\d+)/)
        if (found) registers.push({ label: found[1]!, value: found[2]! })
      }
    }
    return { host: host.id, reachable: true, targets, registers, at }
  } catch (error) {
    return { host: host.id, reachable: false, reason: (error as Error).message, targets: [], registers: [], at }
  }
}

/**
 * The gdb the shell's tmux session runs: attach to OpenOCD, pick the target, hand over the terminal.
 *
 * When the shell is on another machine than the probe, gdb reaches the probe's GDB server through a **remote pipe**
 * (`target remote | ssh <board host> nc 127.0.0.1 <port>`): RSP travels inside ssh, nothing listens beyond loopback,
 * and OpenOCD still sees one GDB client.
 */
export function shellCommand(host: HostSetting): string {
  const port = host.gdb.slice(host.gdb.lastIndexOf(':') + 1)
  const gdb = host.gdbBin ?? 'gdb-multiarch'
  const select = host.target ? ` -ex ${quote(`thread ${host.target}`)}` : ''
  const remote = host.shellOn
    // The probe's RSP over ssh's own stdio (`-W`), in both directions, with nothing installed on the board host.
    ? `target remote | ${(host.relay ?? `ssh -o BatchMode=yes -o ConnectTimeout=8 -W 127.0.0.1:{port} ${host.ssh}`).replace('{port}', port)}`
    : `target remote 127.0.0.1:${port}`
  return `${gdb} -q -nx -ex ${quote('set pagination off')} -ex ${quote('set confirm off')} ` +
    `-ex ${quote('set architecture riscv:rv64')} -ex ${quote(remote)}${select}`
}

/**
 * A burst of keys for `tmux send-keys`: plain text goes literally, a control byte goes as the key name tmux knows
 * (`\x03` -> `C-c`). Without this, Ctrl-C is written as a raw byte and tmux does not treat it as the interrupt key.
 */
export function sendKeys(session: string, data: string): string {
  const names: Record<number, string> = { 3: 'C-c', 4: 'C-d', 26: 'C-z', 27: 'Escape', 9: 'Tab', 13: 'Enter', 10: 'Enter', 127: 'BSpace' }
  let out = `tmux -L ${TMUX_DIR} send-keys -t ${session}`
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
 * The tmux session that holds a debugger's gdb: named for the debugger **and the machine its gdb runs on**, because two
 * machines' tmux servers are different worlds — moving `shellOn` from the board host to a build server must not make the
 * page attach to an empty session of the same name left on the other one. No `.` in a name: tmux reads `a.b` as window
 * `.` pane, and an address in the name made every `-t` fail with "can't find window".
 */
/**
 * The tmux server this module uses, on the machine the shell runs on: a directory of its own (`-L`), never the default
 * server a person's own sessions live on. Killing or listing this module's sessions must not touch anyone else's.
 */
const TMUX_DIR = 'boardlab-jtag'

const SESSION = (host: HostSetting) =>
  `boardlab-jtag-${host.id.replace(/[^A-Za-z0-9_-]/g, '-')}-${shellHost(host).replace(/[^A-Za-z0-9_-]/g, '-')}`

/** The name the sessions had before `shellOn`: killed on both machines so its gdb stops holding the probe. */
const LEGACY = (host: HostSetting) => `boardlab-jtag-${host.id.replace(/[^A-Za-z0-9_-]/g, '-')}`

export function module(settings: JtagSettings = { hosts: [] }): Module {
  return {
    id: 'jtag-debugger',
    title: 'JTAG 调试',
    about: '板卡主机上的 JTAG 调试器：标记接上一块板子，开一个共享的 GDB shell（人和 agent 同一会话）',
    tags: ['debug', 'jtag'],
    setup(lab, ctx) {
      const hosts = readHosts(settings, ctx.config, ctx.log)
      // One ssh connection per machine, reused: the page polls every few seconds and each draw runs several commands.
      useControl(ctx.stateDir ? join(ctx.stateDir, 'jtag-ssh') : '')
      const find = (id: string) => {
        const host = hosts.find(item => item.id === id)
        if (!host) throw new BoardError('not-found', `没有调试器 ${id}（有：${hosts.map(item => item.id).join('、') || '无'}）`)
        return host
      }
      lab.kernel.schema(`CREATE TABLE IF NOT EXISTS jtag_attachments (
        debugger TEXT PRIMARY KEY, board TEXT NOT NULL, holder TEXT NOT NULL, since TEXT NOT NULL)`)
      // The last snapshot per debugger: the page asks every 4 s and the panel is opened often, while `targets` over
      // ssh is a round trip each time. A read answers from what it has at once — however old — and refreshes behind it,
      // so a draw never waits on the host; a forced read (attach, reset, the state watch) waits, because it is what a
      // person is looking for.
      const cache = new Map<string, { at: number, snap: Snapshot }>()
      const SNAP_TTL = 2500
      const reading = new Set<string>()
      /** Ask the host again unless a read is already under way; the answer lands in the cache for the next draw. */
      const requery = (host: HostSetting) => {
        if (reading.has(host.id)) return
        reading.add(host.id)
        snapshot(host)
          .then(snap => cache.set(host.id, { at: Date.now(), snap }))
          .catch(() => {})
          .finally(() => reading.delete(host.id))
      }
      const snapshots = async (hosts: HostSetting[], force = false): Promise<Snapshot[]> => Promise.all(hosts.map(async host => {
        const known = cache.get(host.id)
        if (force) {
          const snap = await snapshot(host)
          cache.set(host.id, { at: Date.now(), snap })
          return snap
        }
        // Nothing yet (the first draw after a start, or just after an attach): read once, so the window is not empty.
        if (!known) {
          requery(host)
          return { host: host.id, reachable: true, targets: [], registers: [], at: new Date().toISOString(), reading: true } as Snapshot
        }
        if (Date.now() - known.at >= SNAP_TTL) requery(host)
        return known.snap
      }))
      const attachments = (): Attachment[] => (lab.kernel.db.prepare('SELECT * FROM jtag_attachments ORDER BY since').all() as Array<Record<string, unknown>>)
        .map(row => ({ debuggerId: String(row.debugger), board: String(row.board), holder: String(row.holder), since: String(row.since) }))
      const attachmentOf = (id: string) => attachments().find(item => item.debuggerId === id) ?? null

      // ---- the shell: one ssh running `tmux attach`, with the tmux session (gdb) staying on the host ----
      const shells = new Map<string, Shell>()
      /** Pending retries of an attach that ended at once: cleared when boardd stops, so nothing outlives it. */
      const timers = new Set<NodeJS.Timeout>()
      const sessionAlive = async (host: HostSetting) => {
        try { await shellRun(host, `tmux -L ${TMUX_DIR} has-session -t ${SESSION(host)} 2>/dev/null`); return true } catch { return false }
      }
      const startShell = async (host: HostSetting) => {
        // A session of an older naming (or the board host's, from before `shellOn`) would keep a second gdb on the
        // probe, which OpenOCD refuses to give to a second client: it goes first.
        await sshRun(host, `tmux -L ${TMUX_DIR} kill-session -t ${LEGACY(host)} 2>/dev/null || true`).catch(() => {})
        if (shellHost(host) !== host.ssh) await shellRun(host, `tmux -L ${TMUX_DIR} kill-session -t ${LEGACY(host)} 2>/dev/null || true`).catch(() => {})
        await shellRun(host, `tmux -L ${TMUX_DIR} kill-session -t ${SESSION(host)} 2>/dev/null; tmux -L ${TMUX_DIR} new-session -d -s ${SESSION(host)} -x 200 -y 50 ${quote(shellCommand(host))}; tmux -L ${TMUX_DIR} set-option -t ${SESSION(host)} status off`)
      }
      /**
       * Restart OpenOCD on the board host: the process listening on the debugger's GDB/TCL ports is stopped by its PID
       * (never by a command-line pattern, which would also match the caller), then the configured command starts a new
       * one, and we wait for the TCL port to answer. Without `openocd` configured there is nothing to restart, and the
       * caller hears so.
       */
      const restartOpenocd = async (host: HostSetting) => {
        if (!host.openocd) return { restarted: false as const, why: '没有配置 OpenOCD 的启动命令（hosts[].openocd），只重开了 gdb' }
        const port = host.tcl.slice(host.tcl.lastIndexOf(':') + 1)
        // The listener's own PID, from the port: precise, and never a `pkill -f`.
        await sshRun(host, `for p in $(ss -ltnp 2>/dev/null | grep -o ':${port} .*' | grep -o 'pid=[0-9]*' | cut -d= -f2 | sort -u); do kill "$p" 2>/dev/null || true; done; sleep 1`).catch(() => {})
        const log = host.openocdLog ?? '/tmp/boardlab-openocd.log'
        await sshRun(host, `nohup ${host.openocd} >${log} 2>&1 &`).catch(() => {})
        // Wait for the TCL port to listen again: starting OpenOCD examines the whole tap chain, which takes seconds.
        const started = Date.now()
        while (Date.now() - started < 40_000) {
          await new Promise(resolve => setTimeout(resolve, 1000))
          const listening = await sshRun(host, `if ss -ltn 2>/dev/null | grep -q ':${port} '; then echo yes; else echo no; fi`, 8000).catch(() => 'no')
          if (listening.trim() === 'yes') return { restarted: true as const, why: '' }
        }
        return { restarted: true as const, why: `OpenOCD 起了，但 ${port} 端口 40 秒内没有开始监听（看 ${log}）` }
      }

      /**
       * The session, started if the host lost it (reboot, a tmux server that went away). Idempotent and serialized per
       * host: two debuggers are two machines and must not wait on each other's ssh.
       */
      const starting = new Map<string, Promise<void>>()
      const ensureSession = async (host: HostSetting) => {
        if (await sessionAlive(host)) return
        const known = starting.get(host.id)
        if (known) return known
        const run = startShell(host).finally(() => starting.delete(host.id))
        starting.set(host.id, run)
        return run
      }
      /**
       * A page's size, as tmux's: the session's window is this size, so gdb wraps and draws for the page that is open.
       * A later page resizes it again; the session's own attach (`script` gives it a pty) does not decide it.
       */
      const resize = async (made: Shell, rows: number, cols: number) => {
        if (made.rows === rows && made.cols === cols) return
        made.rows = rows; made.cols = cols
        // `window-size manual`: a page says how big gdb is; an attached client's own pty size does not. The attach ssh
        // is then told the size too, so its own drawing is not clipped at the size it attached with.
        // tmux (3.0) has no "resize this client" command for a normal client, but its pts is reachable: setting that
        // terminal's size is what makes the client report the new size to the server. Then the window follows it.
        await shellRun(made.host,
          `C=$(tmux -L ${TMUX_DIR} list-clients -t ${SESSION(made.host)} -F '#{client_name}' 2>/dev/null | head -1); ` +
          `if [ -n "$C" ]; then stty -F "$C" rows ${rows} cols ${cols} 2>/dev/null || true; fi; ` +
          `tmux -L ${TMUX_DIR} set-option -w -t ${SESSION(made.host)} window-size manual; ` +
          `tmux -L ${TMUX_DIR} resize-window -t ${SESSION(made.host)} -x ${cols} -y ${rows}`
        ).catch(() => {})
      }
      /** The one ssh that carries a debugger's screen; every page shares it. */
      function shell(host: HostSetting, rows = 40, cols = 120): Shell {
        const known = shells.get(host.id)
        if (known && known.child.exitCode === null) return known
        // A live attach is not kept while another one is made — unless it is still being watched by a page, which the
        // sharing above is exactly for.
        if (known && known.viewers === 0) { known.detaching = true; known.child.kill() }
        // A pty on the shell's machine (`script`), so tmux draws a screen: `ssh -tt` alone gives `tmux attach` no termios.
        // One attached client only: a client left over from a boardd that went away would keep its own size and
        // prompt tmux to draw a smaller pane than the window. It is dropped before this one attaches.
        const attach = `tmux -L ${TMUX_DIR} list-clients -t ${SESSION(host)} -F '#{client_pid}' | xargs -r kill 2>/dev/null; ` +
          `stty rows ${rows} cols ${cols}; exec tmux -L ${TMUX_DIR} attach -t ${SESSION(host)}`
        const remote = `TERM=xterm-256color exec script -q -e -c ${quote(attach)} /dev/null`
        const child = spawn('ssh', ['-tt', ...SSH, shellHost(host), remote], { stdio: ['pipe', 'pipe', 'pipe'] })
        if (process.env.JTAG_DEBUG) process.stderr.write(`[jtag ${host.id}] attach: ssh ${['-tt', ...SSH, shellHost(host), remote].join(' ')}\n`)
        const made: Shell = { host, child, outputs: new Set(), ended: new Set(), rows, cols, retries: 0, lived: false, viewers: 0 }
        shells.set(host.id, made)
        // "It lived": it was up long enough that its end is a real event, not a first-attach race.
        const alive = setTimeout(() => { made.lived = true }, 2000)
        timers.add(alive)
        // The attached pty's raw bytes go to the page as they come. What a page replays on (re)connecting is tmux's
        // own drawing of the pane (`capture-pane -e`: text and colours only): the raw bytes carry answers to terminal
        // queries (`\e]10;rgb:…`, `\eOB`), and replaying those typed the noise into gdb.
        child.stdout!.on('data', data => { for (const fn of made.outputs) fn(data) })
        child.stdout!.on('end', () => { if (process.env.JTAG_DEBUG) process.stderr.write(`[jtag ${host.id}] stdout ended, exit=${child.exitCode}\n`) })
        child.stderr!.on('data', data => { if (process.env.JTAG_DEBUG) process.stderr.write(`[jtag ${host.id}] stderr: ${data.toString()}`) })
        child.on('exit', code => {
          clearTimeout(alive); timers.delete(alive)
          if (shells.get(host.id) === made) shells.delete(host.id)
          // What was watching this screen hears it ended: a page whose shell was killed from under it (a reset, a host
          // reboot) is taken to a new screen, rather than left on the old one's last frame with a dead input. Not when
          // the end was deliberate (a detach): there is no session to go back to, and reopening one would be a gdb on
          // a probe nobody is attached to. The page says the debugger is gone and offers it again.
          for (const fn of made.ended) { try { fn(made.detaching ? '调试器已拔下' : 'gdb 会话断了') } catch { /* a listener that throws must not hold up the rest */ } }
          // An attach that ended at once (the session was not there yet, tmux refused, the ssh could not land) is
          // retried a moment later instead of leaving the page on "reconnecting" for good. One that lived is not
          // put back from here: the page asks for its stream again, which is what may reopen it.
          if (made.detaching || made.lived || made.retries >= 4) return
          made.retries++
          const backoff = 400 * 2 ** (made.retries - 1)
          const timer = setTimeout(() => {
            if (shells.has(host.id)) return
            ensureSession(host).catch(() => {}).then(() => { if (!shells.has(host.id)) shell(host, made.rows, made.cols) })
          }, backoff)
          timers.add(timer)
        })
        child.stdin!.on('error', () => {})
        // A probe's GDB server that went away (board reset, OpenOCD restarted) leaves gdb reading a dead pipe. gdb says
        // so itself; the session is NOT replaced behind the person's back (that is where a shell goes wrong), it is
        // marked `lost` and the page offers 「重开 gdb」. A marker back to `live` on any gdb prompt.
        child.stdout!.on('data', data => {
          const text = stripAnsi(data.toString('utf8'))
          if (/Remote communication error|Remote connection closed|Target disconnected/i.test(text)) made.lost = true
          // Only a re-established connection clears it: a prompt after a failed read is still a dead target.
          else if (/Remote debugging using|Reading symbols from/i.test(text)) made.lost = false
        })
        return made
      }
      const type = (host: HostSetting, data: string) => {
        try { shell(host).child.stdin!.write(data) } catch { /* the shell ended */ }
      }
      /**
       * Keys from a page, into the pty as typed — every byte, escape sequences included: an arrow key is a sequence
       * the terminal sends, not a tmux key name, and rewriting the rest of it typed the tail into gdb. The one
       * exception is Ctrl-C: tmux only turns it into an interrupt for the shell's foreground job when it arrives as
       * the key itself, so that byte goes through `send-keys`.
       */
      const keys = (host: HostSetting, data: string) => {
        if (!data.includes('\x03')) return type(host, data)
        for (const piece of data.split(/(\x03)/)) {
          if (!piece) continue
          if (piece === '\x03') shellRun(host, sendKeys(SESSION(host), piece)).catch(() => {})
          else type(host, piece)
        }
      }
      /**
       * Send one command to gdb and read what it printed back, through tmux itself: `send-keys` the command, wait for
       * gdb, `capture-pane` the screen. Control bytes pass through as keys (`\x03` is Ctrl-C), so a runaway `continue`
       * can be interrupted. Two ssh calls, only for `boardlab jtag send` — the page types straight into the stream.
       */
      const command = async (host: HostSetting, text: string, timeoutMs = 15_000) => {
        // An agent sends into the session too, possibly when the host was rebooted since the page last looked: the
        // session is put back first, so `send-keys` does not fail with "no server running" instead of starting gdb.
        await ensureSession(host).catch(() => {})
        const session = SESSION(host)
        await shellRun(host, `${sendKeys(session, text)}; tmux -L ${TMUX_DIR} send-keys -t ${session} Enter`)
        // Give gdb a moment to answer, then read the pane it drew. The last prompt line is the one to keep after.
        const started = Date.now()
        let screen = ''
        while (Date.now() - started < timeoutMs) {
          await new Promise(resolve => setTimeout(resolve, 400))
          screen = await shellRun(host, `tmux -L ${TMUX_DIR} capture-pane -p -t ${session} -S -200`)
          // gdb prints its prompt when it is ready for the next command.
          if (/\(gdb\)\s*$/.test(screen.trimEnd())) break
        }
        // The reply is between the last echo of this command and the prompt that follows it. gdb echoes on one line
        // (`(gdb) p/x $pc`) and answers on the next; old commands stay in the pane's scrollback, so take the last echo.
        const lines = screen.split('\n')
        const wanted = text.split('\n')[0]!.trim()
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

      // ---- attach / detach: a wiring record, no lock ----
      const attach = async (debuggerId: string, board: string, purpose: string, caller: { holder: string }) => {
        const host = find(debuggerId)
        if (!lab.boards.list().some(item => item.name === board)) throw new BoardError('not-found', `没有板子 ${board}`)
        const other = attachmentOf(debuggerId)
        if (other && other.board !== board) throw new BoardError('conflict', `调试器 ${debuggerId} 已经接在 ${other.board} 上（${other.holder}）：先拔下来`)
        await ensureSession(host)
        const attachment: Attachment = { debuggerId, board, holder: caller.holder, since: new Date().toISOString() }
        lab.kernel.db.prepare('INSERT INTO jtag_attachments(debugger, board, holder, since) VALUES(?,?,?,?) ON CONFLICT(debugger) DO UPDATE SET board=excluded.board, holder=excluded.holder, since=excluded.since')
          .run(attachment.debuggerId, attachment.board, attachment.holder, attachment.since)
        lab.kernel.record(caller.holder, board, 'jtag-attach', `${debuggerId}（${purpose}）`, true, null)
        await snapshots([host], true).catch(() => {})
        lab.kernel.changed(board)
        return attachment
      }
      const detach = async (debuggerId: string, caller: { holder: string }) => {
        const host = find(debuggerId)
        const attachment = attachmentOf(debuggerId)
        if (!attachment) return null
        // Dropped on purpose: a page watching it hears the session end and must not take it as a lost screen to
        // reopen (that would restart gdb on a probe nobody is attached to).
        const before = shells.get(host.id)
        if (before) { before.detaching = true; shells.delete(host.id); before.child.kill() }
        await shellRun(host, `tmux -L ${TMUX_DIR} kill-session -t ${SESSION(host)} 2>/dev/null || true`).catch(() => {})
        await sshRun(host, `tmux -L ${TMUX_DIR} kill-session -t ${LEGACY(host)} 2>/dev/null || true`).catch(() => {})
        lab.kernel.db.prepare('DELETE FROM jtag_attachments WHERE debugger=?').run(debuggerId)
        lab.kernel.record(caller.holder, attachment.board, 'jtag-detach', debuggerId, true, null)
        lab.kernel.changed(attachment.board)
        return attachment
      }

      lab.api.add('jtag-debugger', [
        {
          method: 'GET', path: '/api/jtag/debuggers',
          about: '调试器（一台主机上的 OpenOCD）：接在哪块板、谁标的、有没有在跑的 gdb，以及各自的目标与寄存器',
          handle: async () => ({
            debuggers: await Promise.all(hosts.map(async host => {
              const attachment = attachmentOf(host.id)
              return {
                id: host.id, title: host.title ?? host.id, ssh: host.ssh, shellOn: shellHost(host),
                state: attachment ? 'attached' : 'idle',
                attached: attachment?.board ?? null, holder: attachment?.holder ?? null, since: attachment?.since ?? null,
                shell: attachment ? await sessionAlive(host) : false,
                gdb: attachment ? (shells.get(host.id)?.lost ? 'lost' : 'live') : 'idle',
              }
            })),
            snapshots: await snapshots(hosts),
          }),
        },
        {
          method: 'GET', path: '/api/jtag/snapshot',
          about: '一台主机的目标与寄存器（?debugger=）',
          handle: ({ query }) => snapshot(find(String(query.get('debugger') ?? ''))),
        },
        {
          method: 'POST', path: '/api/jtag/attach',
          about: '把调试器标记接到一块板子上（body: {debugger, board, purpose}）：不占锁，开一个 gdb shell',
          handle: async ({ body, caller }) => ({ attachment: await attach(String(body.debugger ?? ''), String(body.board ?? ''), String(body.purpose ?? ''), caller as unknown as { holder: string }) }),
        },
        {
          method: 'POST', path: '/api/jtag/detach',
          about: '把调试器从板子上拔下来（body: {debugger}）：结束它的 gdb shell',
          handle: async ({ body, caller }) => ({ detached: await detach(String(body.debugger ?? ''), caller as unknown as { holder: string }) }),
        },
        {
          method: 'GET', path: '/api/jtag/watch',
          about: '一台主机的调试状态，变化时推送（?debugger=，事件流）',
          handle: ({ query, signal }) => {
            const host = find(String(query.get('debugger') ?? ''))
            return new EventStream(async (emit, end) => {
              let last = ''
              while (!signal.aborted) {
                const now = await snapshot(host).catch(error => ({ host: host.id, reachable: false, reason: (error as Error).message, targets: [], registers: [], at: new Date().toISOString() }))
                const key = JSON.stringify({ t: now.targets, r: now.registers, e: 'reason' in now ? now.reason : null })
                if (key !== last) {
                  last = key
                  const counts = new Map<string, number>()
                  for (const target of now.targets) counts.set(target.state, (counts.get(target.state) ?? 0) + 1)
                  const summary = now.reachable
                    ? (now.targets.length
                      ? `目标 ${now.targets.length} 个（${[...counts].map(([state, n]) => `${state} ${n}`).join(' · ')}）${now.registers.length ? ' · ' + now.registers.map(r => `${r.label}=${r.value}`).join(' ') : ''}`
                      : '没有目标（板子还没进入可调试状态？）')
                    : `连不上：${'reason' in now ? now.reason : ''}`
                  emit('state', { host: now.host, text: `${now.at.slice(11, 19)} ${summary}` })
                }
                await new Promise(resolve => setTimeout(resolve, 3000))
              }
              end()
            })
          },
        },
        {
          method: 'GET', path: '/api/jtag/shell/stream',
          about: 'gdb shell 的输出（?id=，rows，cols）：先重画整屏，再实时推送；页面断开后输出仍留在面板里，重连即补上',
          handle: ({ query }) => {
            const host = find(String(query.get('id') ?? ''))
            if (!attachmentOf(host.id)) throw new BoardError('conflict', `${host.id} 没有接在板子上：先标记接上`)
            const rows = Math.max(5, Math.min(400, Number(query.get('rows')) || 40))
            const cols = Math.max(20, Math.min(500, Number(query.get('cols')) || 120))
            return new EventStream(async (emit, end, signal) => {
              // The record says the probe is wired to the board: if the host lost the shell, put it back.
              await ensureSession(host).catch(() => {})
              if (signal.aborted) return
              /**
               * This page's view of the debugger's screen. Exactly one ssh is watched at a time; when the session is
               * lost and taken again, the page watches the new one, and the old one is counted out. The count is what
               * lets two pages share one ssh instead of one closing the other's screen.
               */
              let watching: Shell | null = null
              const out = (data: Buffer) => emit('output', data.toString('utf8'))
              /** gdb is drawn at the page's own width: tmux's window is the size of this page. */
              const fit = () => watching ? resize(watching, rows, cols) : Promise.resolve()
              /**
               * A page that (re)opens gets the whole screen redrawn by tmux itself, at the page's own size: a capture
               * replayed as text keeps the column moves of the width it was drawn at, which land wrong in another
               * window. Nudging the client's pts one row makes tmux redraw the whole pane at the new size.
               */
              const replay = async () => {
                await fit().catch(() => {})
                await shellRun(host,
                  `C=$(tmux -L ${TMUX_DIR} list-clients -t ${SESSION(host)} -F '#{client_name}' 2>/dev/null | head -1); ` +
                  `if [ -n "$C" ]; then stty -F "$C" rows ${Math.max(2, rows - 1)} cols ${cols} 2>/dev/null || true; fi; sleep 0.15; ` +
                  `if [ -n "$C" ]; then stty -F "$C" rows ${rows} cols ${cols} 2>/dev/null || true; fi; ` +
                  `tmux -L ${TMUX_DIR} refresh-client -t ${SESSION(host)} -S 2>/dev/null || true`).catch(() => {})
              }
              /** Stop watching one screen: one viewer fewer, and the ssh goes when the last page looking at it does. */
              const release = (made: Shell) => {
                made.outputs.delete(out); made.ended.delete(gone)
                made.viewers = Math.max(0, made.viewers - 1)
                if (made.viewers === 0) {
                  made.detaching = true; made.child.kill()
                  if (shells.get(host.id) === made) shells.delete(host.id)
                }
              }
              const gone = (why: string) => {
                // The debugger was detached from its board: there is no session to come back to, and opening one would
                // be a gdb on a probe nobody is attached to. The page is told it ended and offers the debugger again.
                if (!attachmentOf(host.id) || why === '调试器已拔下') {
                  emit('output', `\r\n\x1b[2m[${why}]\x1b[0m\r\n`)
                  emit('closed', why); end()
                  return
                }
                emit('output', `\r\n\x1b[2m[${why}，正在重连…]\x1b[0m\r\n`)
                // The screen is taken again (a few times, then left to the page's own reconnect): a shell that came
                // back without a screen would show nothing until the page happened to open it again.
                const reopen = async (tries: number) => {
                  try {
                    await ensureSession(host)
                    // Checked again after every await: the page may have gone while this was in flight, and a screen
                    // taken for it would then have no one to release it.
                    if (signal.aborted) return
                    const next = shell(host, rows, cols)
                    next.outputs.add(out); next.ended.add(gone); next.viewers++
                    if (watching && watching !== next) release(watching)
                    watching = next
                    await replay()
                  } catch (error) {
                    if (signal.aborted) return
                    if (tries > 0) { await new Promise(resolve => setTimeout(resolve, 1500)); return reopen(tries - 1) }
                    emit('closed', error instanceof Error ? error.message : String(error)); end()
                  }
                }
                void reopen(1)
              }
              const made = shell(host, rows, cols)
              made.outputs.add(out); made.ended.add(gone); made.viewers++
              watching = made
              emit('ready', { debugger: host.id, board: attachmentOf(host.id)!.board })
              await replay()
              const ping = setInterval(() => emit('ping', Date.now()), 20_000)
              signal.addEventListener('abort', () => {
                clearInterval(ping)
                // The page is gone: so is its viewer, and the ssh if it was the last one.
                if (watching) release(watching)
                watching = null
              }, { once: true })
            })
          },
        },
        {
          method: 'POST', path: '/api/jtag/shell/command',
          about: '发一句 gdb 命令并读回输出（body: {debugger, command}）；command 里可以有控制字节（\u0003 是 Ctrl-C）',
          handle: async ({ body }) => {
            const host = find(String(body.debugger ?? ''))
            if (!attachmentOf(host.id)) throw new BoardError('conflict', `${host.id} 没有接在板子上：先标记接上`)
            const text = String(body.command ?? '')
            if (!text) throw new BoardError('invalid', '要发一句命令')
            return { output: await command(host, text) }
          },
        },
        {
          method: 'POST', path: '/api/jtag/shell/resize',
          about: 'gdb shell 的屏幕大小（body: {id, rows, cols}）：窗口拖大时 gdb 按它排版',
          handle: async ({ body }) => {
            const host = find(String(body.id ?? ''))
            const made = shells.get(host.id)
            if (made) await resize(made, Math.max(5, Math.min(400, Number(body.rows) || made.rows)), Math.max(20, Math.min(500, Number(body.cols) || made.cols)))
            return { ok: true }
          },
        },
        {
          method: 'POST', path: '/api/jtag/shell/reset',
          about: '重开调试（body: {debugger}）：板子复位后旧 gdb 连不上、OpenOCD 也不再认目标，这里都重开一次',
          handle: async ({ body, caller }) => {
            const host = find(String(body.debugger ?? ''))
            if (!attachmentOf(host.id)) throw new BoardError('conflict', `${host.id} 没有接在板子上：先标记接上`)
            // The gdb holding OpenOCD's single RSP client must go first: a new session is a new gdb. Its pages hear
            // it ended and are taken to the new screen (`startShell` below) rather than left on the old one.
            const before = shells.get(host.id)
            shells.delete(host.id)
            before?.child.kill()
            const openocd = await restartOpenocd(host).catch((error: Error) => ({ restarted: true as const, why: `OpenOCD 重启失败：${error.message}` }))
            await startShell(host)
            await snapshots([host], true).catch(() => {})
            lab.kernel.record(caller.holder, attachmentOf(host.id)!.board, 'jtag-reset', `${host.id} 重开（${openocd.restarted ? '含 OpenOCD' : '只 gdb'}）`, true, null)
            return { ok: true, openocd: openocd.restarted, note: openocd.why }
          },
        },
        {
          method: 'POST', path: '/api/jtag/shell/input',
          about: '往 gdb shell 打字（body: {id, data}）',
          handle: ({ body }) => {
            const host = find(String(body.id ?? ''))
            if (!attachmentOf(host.id)) throw new BoardError('conflict', `${host.id} 没有接在板子上：先标记接上`)
            const data = String(body.data ?? '')
            if (data.length > 64 * 1024) throw new BoardError('invalid', '一次输入太多')
            keys(host, data)
            return { ok: true }
          },
        },
      ])

      // A restart must not forget the wiring; a debugger whose board is gone goes back to idle. Its gdb goes too: a
      // session left behind holds OpenOCD's one RSP client, so the next attach would fail against a probe nobody is on.
      const reap = () => {
        const present = new Set(lab.boards.list().map(item => item.name))
        for (const attachment of attachments()) {
          if (present.has(attachment.board)) continue
          const host = hosts.find(item => item.id === attachment.debuggerId)
          lab.kernel.db.prepare('DELETE FROM jtag_attachments WHERE debugger=?').run(attachment.debuggerId)
          if (!host) continue
          shells.get(host.id)?.child.kill(); shells.delete(host.id)
          shellRun(host, `tmux -L ${TMUX_DIR} kill-session -t ${SESSION(host)} 2>/dev/null || true`).catch(() => {})
          ctx.log(`jtag-debugger：${host.id} 接的板子 ${attachment.board} 不在了，已拔下并结束它的 gdb`)
        }
      }
      reap()
      ctx.log(hosts.length
        ? `jtag-debugger：${hosts.length} 台调试器（${hosts.map(item => `${item.id} ${item.ssh}${item.shellOn ? `，shell 在 ${item.shellOn}` : ''}`).join('、')}）`
        : 'jtag-debugger：还没有调试器。在 boardd.json 里给 jtag-debugger 加上 hosts（id、ssh、tcl、gdb）')
      lab.addService(() => () => {
        for (const timer of timers) clearTimeout(timer)
        for (const made of shells.values()) made.child.kill()
      })
      return {}
    },
  }
}

/** Settings may come from `boardd.json` or from the module's own defaults. */
export function readHosts(settings: JtagSettings | undefined, config: Record<string, unknown>, warn: (line: string) => void = () => {}): HostSetting[] {
  // The market loader calls a module's factory with no argument (`typeof exported === 'function' ? exported() : …`), so
  // this may arrive undefined; the configuration is then the only source. Defaulting here keeps that ordinary path —
  // a market installed and not yet configured — from failing setup and taking the page's instructions with it.
  const raw = (Array.isArray(config.hosts) ? config.hosts : settings?.hosts ?? []) as Array<Record<string, unknown>>
  // An entry without a name or an address cannot be reached or chosen: it is left out, and said so, rather than made
  // into a debugger the page offers and every action on which fails with a puzzling ssh error.
  const usable = raw.filter((item, index) => {
    const missing = ['id', 'ssh'].filter(key => !String((item as Record<string, unknown> | null)?.[key] ?? '').trim())
    if (!missing.length) return true
    warn(`jtag-debugger：第 ${index + 1} 个 hosts 项没有 ${missing.join('、')}，跳过`)
    return false
  })
  const hosts = usable.map(item => ({
    id: String(item.id ?? ''), ssh: String(item.ssh ?? ''), title: item.title ? String(item.title) : undefined,
    tcl: String(item.tcl || '127.0.0.1:16663'), gdb: String(item.gdb || '127.0.0.1:3340'),
    shellOn: item.shellOn ? String(item.shellOn) : undefined,
    gdbBin: item.gdbBin ? String(item.gdbBin) : undefined,
    relay: item.relay ? String(item.relay) : undefined,
    openocd: item.openocd ? String(item.openocd) : undefined,
    openocdLog: item.openocdLog ? String(item.openocdLog) : undefined,
    target: item.target ? String(item.target) : undefined,
  }))
  // No hosts is not an error: the module still loads, and its page says what to add. Throwing here would make a
  // market that was installed but not yet configured disappear altogether, taking the instructions with it.
  return hosts
}
