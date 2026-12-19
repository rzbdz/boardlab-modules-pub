/**
 * The `jtag-debugger` module: a board host's JTAG debugger, attached to a board, used from the page as a real GDB shell.
 *
 * A **debugger** is one host's OpenOCD — a scarce resource, not a slot. Marking it attached to a board records a
 * physical fact (the probe is wired there) and needs no lock; anything that *acts* on the core (a gdb command, a key
 * typed into it, a restart of OpenOCD) needs the board's lock, checked here and not only promised in the docs.
 *
 * The shell is the console's shape, and nothing more: a `tmux` session on the host runs one `gdb`; boardd holds **one
 * ssh** to it (`tmux attach`), and the page reads that stream (SSE) and writes keys into it (POST). One process, one
 * connection, the same for a person and an agent, so nobody fights over OpenOCD's single GDB client. The tmux session
 * outlives the page, boardd and the ssh: gdb is where it was left until the debugger is detached.
 *
 * The entry is TypeScript run directly by boardd (Node 24 strips types), so copying the directory into a market and
 * naming it in `market.json` is the whole deployment.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { join } from 'node:path'
import { BoardError, EventStream, isHuman, type Module } from 'boardlab'
import {
  LEGACY, SESSION, SSH, TMUX_DIR, quote, readSnapshotOf, replyOf, sendKeys, shellCommand, shellHost, shellRun,
  sshRun, stripAnsi, useControl, type Shell, type Snapshot,
} from './shell.ts'
import {
  bringupOpenocd, diagnoseGdbOutput, diagnoseLog, gdbLostInOutput, killLeftoverGdb, logVerdict, openocdLogPath, openocdLogTail, waitForGdb,
  type BringupResult, type BringupTimings,
} from './openocd.ts'
import { readHosts, readTimings, type HostSetting, type JtagSettings } from './settings.ts'

export { parseTargets, sendKeys, shellCommand, shellHost, shellRun, sshRun, tcl, useControl, DEFAULT_TIMEOUT } from './shell.ts'
export type { Snapshot, SnapshotOptions } from './shell.ts'
export {
  DEFAULT_OPENOCD_LOG, DEFAULT_BRINGUP, bringupOpenocd, configFilesOf, coresSets, diagnoseGdbOutput, diagnoseLog,
  gdbConnected, killLeftoverGdb, killTmuxServer, logVerdict, missingOpenocdConfigs, openocdArgv, openocdCommand,
  openocdConfigFiles, openocdConfigPath, openocdLogPath, openocdLogTail, openocdPorts, openocdSetsOf, shellWords,
  stopOpenocd, summarizeLog, waitForGdb, writeOpenocdConfig, POWER_CYCLE_ADVICE,
} from './openocd.ts'
export type { BringupTimings } from './openocd.ts'
export type { HostSetting, JtagSettings, JtagTimings } from './settings.ts'
export { addressOk } from './settings.ts'

/** Where a debugger stands: being carried around, or strapped to a board. */
export interface Attachment {
  debuggerId: string
  board: string
  /** Who marked it: the person at the bench. */
  holder: string
  since: string
}

export function module(settings: JtagSettings = { hosts: [] }): Module {
  return {
    id: 'jtag-debugger',
    title: 'JTAG 调试',
    about: '板卡主机上的 JTAG 调试器：标记接上一块板子，开一个共享的 GDB shell（人和 agent 同一会话）',
    tags: ['debug', 'jtag'],
    setup(lab, ctx) {
      const hosts = readHosts(settings, ctx.config, ctx.log)
      /** The bring-up timings: the module settings' `timings` (a test shrinks them) over the defaults. */
      const configRecord = (ctx.config ?? {}) as Record<string, unknown>
      const timings = readTimings(settings, configRecord)
      /** Per-host overrides of the timings: a test host is faster (or fails sooner) than the bench's board. */
      const timingsOf = (host: HostSetting): BringupTimings => ({ ...timings, ...(host.timings ?? {}) })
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
      // person is looking for. A forced read bumps the host's generation, so a poll's answer that lands after it (a
      // read started before the board was reset) is dropped rather than overwriting the fresh one.
      const cache = new Map<string, { at: number, snap: Snapshot }>()
      const SNAP_TTL = 2500
      const reading = new Set<string>()
      const generation = new Map<string, number>()
      /**
       * Hosts whose TCL polling is paused right now: OpenOCD is being restarted (`jtag reset`), and TCL traffic in that
       * window disturbs examination (`not examined`, even OpenOCD's `riscv_reg_get` assertion — feedback #126 §3).
       * Snapshots during the pause answer from the last known state (or a `tclPaused` snapshot), never TCL.
       */
      const paused = new Set<string>()
      /** Whether a gdb session (a live screen) is open for this host: the periodic snapshot then reads no registers. */
      const sessionOpen = (hostId: string) => {
        const made = shells.get(hostId)
        return !!made && made.child.exitCode === null && !made.detaching
      }
      const snapshotOptions = (host: HostSetting) => ({ registers: !sessionOpen(host.id) })
      /**
       * A snapshot plus what OpenOCD's log last said about examination when TCL could not name a healthy target: the
       * log is the only place `Examination failed` / `not examined` appears; the `targets` table alone may still carry
       * a stale `running` for a hart whose examination has since failed.
       */
      const readSnapshot = (host: HostSetting): Promise<Snapshot> => readSnapshotOf(host, snapshotOptions(host))
      const requery = (host: HostSetting) => {
        if (reading.has(host.id) || paused.has(host.id)) return
        const seen = generation.get(host.id) ?? 0
        reading.add(host.id)
        readSnapshot(host)
          .then(snap => { if ((generation.get(host.id) ?? 0) === seen) cache.set(host.id, { at: Date.now(), snap }) })
          .catch(() => {})
          .finally(() => reading.delete(host.id))
      }
      const pausedSnapshot = (host: HostSetting): Snapshot => {
        const known = cache.get(host.id)?.snap
        return { ...(known ?? { host: host.id, reachable: true, targets: [], registers: [], halts: 0 }), tclPaused: true, at: new Date().toISOString() }
      }
      const snapshots = async (list: HostSetting[], force = false): Promise<Snapshot[]> => Promise.all(list.map(async host => {
        if (paused.has(host.id)) return pausedSnapshot(host)
        if (force) {
          generation.set(host.id, (generation.get(host.id) ?? 0) + 1)
          const snap = await readSnapshot(host)
          cache.set(host.id, { at: Date.now(), snap })
          return snap
        }
        const known = cache.get(host.id)
        // Nothing yet (the first draw after a start, or just after an attach): read once, so the window is not empty.
        if (!known) {
          requery(host)
          return { host: host.id, reachable: true, halts: 0, targets: [], registers: [], at: new Date().toISOString(), reading: true } as Snapshot
        }
        if (Date.now() - known.at >= SNAP_TTL) requery(host)
        return known.snap
      }))
      const attachments = (): Attachment[] => (lab.kernel.db.prepare('SELECT * FROM jtag_attachments ORDER BY since').all() as Array<Record<string, unknown>>)
        .map(row => ({ debuggerId: String(row.debugger), board: String(row.board), holder: String(row.holder), since: String(row.since) }))
      const attachmentOf = (id: string) => attachments().find(item => item.debuggerId === id) ?? null
      /**
       * The attachment an action on this debugger's shell runs under, and the caller's right to run it. A person at the
       * bench drives the debugger directly — a probe is a fixture, like a scope's probe, and whoever is standing at it
       * is the person looking at the board (typing into gdb can halt cores, which is exactly what they came for). An
       * agent shares the bench with everyone else and proves the board's lock: a token, or its holder stepped in.
       * Reading a shell needs no lock either way.
       */
      const attachedTo = (host: HostSetting) => {
        const attachment = attachmentOf(host.id)
        if (!attachment) throw new BoardError('conflict', `${host.id} 没有接在板子上：先标记接上`)
        return attachment
      }
      const acting = (host: HostSetting, caller: { holder: string }, token?: unknown) => {
        const attachment = attachedTo(host)
        if (!isHuman(caller.holder)) lab.locks.authorize(attachment.board, { holder: caller.holder, token: typeof token === 'string' ? token : null })
        return attachment
      }

      // ---- the shell: one ssh running `tmux attach`, with the tmux session (gdb) staying on the host ----
      const shells = new Map<string, Shell>()
      /** Pending retries of an attach that ended at once: cleared when boardd stops, so nothing outlives it. */
      const timers = new Set<NodeJS.Timeout>()
      /** A restart in flight for a debugger: a page that lost its screen waits for it instead of taking the old one. */
      const restarts = new Map<string, Promise<unknown>>()
      /**
       * One shell per debugger while a start is in flight: two pages opening the screen at once (or a page opening
       * while `command` starts the session) must not race two ssh attaches on the same tmux session.
       */
      const picking = new Map<string, Promise<Shell>>()
      const pick = async (host: HostSetting, rows: number, cols: number): Promise<Shell> => {
        const known = shells.get(host.id)
        if (known && known.child.exitCode === null) return known
        const flight = picking.get(host.id)
        if (flight) return flight
        const run = Promise.resolve().then(() => shell(host, rows, cols)).finally(() => picking.delete(host.id))
        picking.set(host.id, run)
        return run
      }
      /**
       * Watch a host's OpenOCD log file for new text, polling it (no ssh held open). Returns a stop function. Used
       * where the gdb screen cannot say what happened (a `lost` session whose target was unexamined, a snapshot that
       * should not answer from a cache an examination failure has invalidated).
       */
      const watchLog = (host: HostSetting, onText: (text: string) => void) => {
        let seen = -1
        let stopped = false
        let timer: NodeJS.Timeout | undefined
        const poll = async () => {
          if (stopped) return
          try {
            if (seen < 0) {
              seen = (await logTail(host, 0)).size
            } else {
              const next = await logTail(host, seen)
              if (next.reset) { seen = next.size; if (next.text) onText(next.text) }
              else { seen = next.size; if (next.text) onText(next.text) }
            }
          } catch { /* the next tick tries again */ }
          if (!stopped) timer = setTimeout(poll, 1500)
        }
        void poll()
        return () => { stopped = true; if (timer) clearTimeout(timer) }
      }
      const sessionAlive = async (host: HostSetting) => {
        try { await shellRun(host, `tmux -L ${TMUX_DIR} has-session -t ${SESSION(host)} 2>/dev/null`); return true } catch { return false }
      }
      /** End a debugger's tmux sessions (its own, and the pre-`shellOn` name on both machines): no gdb holds the probe. */
      const killSessions = async (host: HostSetting) => {
        await shellRun(host, `tmux -L ${TMUX_DIR} kill-session -t ${SESSION(host)} 2>/dev/null; tmux -L ${TMUX_DIR} kill-session -t ${LEGACY(host)} 2>/dev/null`).catch(() => {})
        if (shellHost(host) !== host.ssh) await sshRun(host, `tmux -L ${TMUX_DIR} kill-session -t ${LEGACY(host)} 2>/dev/null`).catch(() => {})
      }
      const startShell = async (host: HostSetting) => {
        await killSessions(host)
        await shellRun(host, `tmux -L ${TMUX_DIR} new-session -d -s ${SESSION(host)} -x 200 -y 50 ${quote(shellCommand(host))}; tmux -L ${TMUX_DIR} set-option -t ${SESSION(host)} status off`)
      }
      /**
       * The session, started if the host lost it (reboot, a tmux server that went away). Idempotent and serialized per
       * host: two debuggers are two machines and must not wait on each other's ssh. A restart in flight is waited for,
       * so a page that lost its screen cannot reattach to the session the restart is about to replace.
       */
      const starting = new Map<string, Promise<void>>()
      const ensureSession = async (host: HostSetting) => {
        const restart = restarts.get(host.id)
        if (restart) await restart.catch(() => {})
        if (await sessionAlive(host)) return
        const known = starting.get(host.id)
        if (known) return known
        const run = startShell(host).finally(() => starting.delete(host.id))
        starting.set(host.id, run)
        return run
      }
      /**
       * Give a host's gdb a fresh session and wait until it has really connected (`Remote debugging using` and a
       * prompt): a session that is merely started is not a debugger. Returns what the session said when it did not
       * connect within the timeout.
       */
      const startConnected = async (host: HostSetting) => {
        await killLeftoverGdb(host)
        await startShell(host)
        const waited = await waitForGdb(host, timingsOf(host))
        if (waited.ok) return { ok: true as const, session: true, note: '' }
        // A screen that is up but failed to attach is still a session a page can look at (and see the reason in).
        const alive = await sessionAlive(host).catch(() => false)
        return { ok: false as const, session: alive, note: waited.note }
      }
      /**
       * A page's size, as tmux's: the session's window is this size, so gdb wraps and draws for the page that is open.
       * A later page resizes it again; the session's own attach (`script` gives it a pty) does not decide it. The size
       * is remembered only once the host took it: a resize that failed is tried again rather than silently skipped.
       */
      const resize = async (made: Shell, rows: number, cols: number) => {
        if (made.rows === rows && made.cols === cols) return
        // `window-size manual`: a page says how big gdb is; an attached client's own pty size does not. The attach ssh
        // is then told the size too, so its own drawing is not clipped at the size it attached with.
        // tmux (3.0) has no "resize this client" command for a normal client, but its pts is reachable: setting that
        // terminal's size is what makes the client report the new size to the server. Then the window follows it.
        await shellRun(made.host,
          `C=$(tmux -L ${TMUX_DIR} list-clients -t ${SESSION(made.host)} -F '#{client_name}' 2>/dev/null | head -1); ` +
          `if [ -n "$C" ]; then stty -F "$C" rows ${rows} cols ${cols} 2>/dev/null || true; fi; ` +
          `tmux -L ${TMUX_DIR} set-option -w -t ${SESSION(made.host)} window-size manual; ` +
          `tmux -L ${TMUX_DIR} resize-window -t ${SESSION(made.host)} -x ${cols} -y ${rows}`
        )
        made.rows = rows; made.cols = cols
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
        // The attached pty's bytes go to the page as they come. A chunk boundary can fall inside a character, so each
        // screen has its own decoder: a Chinese character split across two reads still reaches the page whole.
        const decoder = new StringDecoder('utf8')
        child.stdout!.on('data', (data: Buffer) => {
          const text = decoder.write(data)
          if (text) for (const fn of made.outputs) fn(text)
        })
        child.stdout!.on('end', () => { if (process.env.JTAG_DEBUG) process.stderr.write(`[jtag ${host.id}] stdout ended, exit=${child.exitCode}\n`) })
        child.stderr!.on('data', data => { if (process.env.JTAG_DEBUG) process.stderr.write(`[jtag ${host.id}] stderr: ${data.toString()}`) })
        child.on('exit', code => {
          clearTimeout(alive); timers.delete(alive); made.stopLog?.()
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
        child.stdout!.on('data', (data: Buffer) => {
          const text = stripAnsi(data.toString('utf8'))
          if (gdbLostInOutput(text)) made.lost = true
          const gdbDiag = diagnoseGdbOutput(text)
          if (gdbDiag.fatal && gdbDiag.kind !== 'gdb-lost') { made.lost = true; made.lostReason = gdbDiag.reason; made.advice = gdbDiag.advice }
          // Only a re-established connection clears it: a prompt after a failed read is still a dead target.
          else if (/Remote debugging using|Reading symbols from/i.test(text)) made.lost = false
        })
        // OpenOCD's own log is watched too while a session is up: examination failed / not examined is the target gone,
        // which the gdb screen may not say until the next command. Only gdb's own `Remote debugging using` clears it
        // (a log `Examination succeed` alone does not mean the gdb's RSP connection survived).
        made.stopLog = host.openocd ? watchLog(host, text => {
          const verdict = logVerdict(text)
          if (verdict.lost) {
            made.lost = true; made.lostReason = verdict.lost
            const diag = diagnoseLog(text)
            if (diag.fatal && diag.advice) made.advice = diag.advice
          }
        }) : undefined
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
          if (piece === '\x03') shellRun(host, sendKeysForKey(SESSION(host))).catch(() => {})
          else type(host, piece)
        }
      }
      /**
       * Send commands to gdb and read what it printed back, through tmux itself: `send-keys` a line, wait for gdb's
       * prompt, `capture-pane` the screen. Each line is sent and answered in turn — a second Enter typed with the line
       * (from text that ends in a newline) used to run the command twice. Only for `boardlab jtag send`; the page types
       * straight into the stream.
       */
      const command = async (host: HostSetting, text: string, timeoutMs = 15_000) => {
        // An agent sends into the session too, possibly when the host was rebooted since the page last looked: the
        // session is put back first, so `send-keys` does not fail with "no server running" instead of starting gdb.
        await ensureSession(host).catch(() => {})
        const session = SESSION(host)
        const replies: string[] = []
        for (const line of text.split('\n').map(part => part.replace(/\r$/, '')).filter(part => part.length)) {
          await shellRun(host, `${sendKeys(session, line)}; tmux -L ${TMUX_DIR} send-keys -t ${session} Enter`)
          const started = Date.now()
          let screen = ''
          while (Date.now() - started < timeoutMs) {
            await new Promise(resolve => setTimeout(resolve, 400))
            screen = await shellRun(host, `tmux -L ${TMUX_DIR} capture-pane -p -t ${session} -S -200`)
            if (/\(gdb\)\s*$/.test(screen.trimEnd())) break
          }
          replies.push(replyOf(screen, line))
        }
        const output = replies.join('\n').trim()
        // A reply carrying DM busy / E0E / a lost target: mark the session lost with the advice, and never retry it
        // automatically (feedback #126 §8: retrying after DM busy hangs the Debug Module).
        const bad = diagnoseGdbOutput(output)
        if (bad.fatal) {
          const made = shells.get(host.id)
          if (made) { made.lost = true; made.lostReason = bad.reason ?? 'JTAG 通信异常'; made.advice = bad.advice }
          generation.set(host.id, (generation.get(host.id) ?? 0) + 1)
          cache.delete(host.id)
        }
        return output
      }
      const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

      /**
       * OpenOCD's own log, as lines for the page: read from the file OpenOCD's output is redirected to on the board host
       * (the configured `openocdLog`, or the same default a restart uses). Read-only — nothing is typed into it, so no
       * pty or tmux is involved. A page gets the tail it has not seen yet, then polls the file's growth; a restart of
       * OpenOCD (a shorter file, or one starting over) replays it from the top.
       */
      const logFile = (host: HostSetting) => host.openocdLog || openocdLogPath(host)
      const logTail = async (host: HostSetting, last: number) => {
        const file = openocdLogPath(host).startsWith('~/') ? `"$HOME"/${quote(openocdLogPath(host).slice(2))}` : quote(openocdLogPath(host))
        const size = Number((await sshRun(host, `stat -c %s ${file} 2>/dev/null || echo 0`, 8000).catch(() => '0')).trim()) || 0
        // Started over (a restart truncates it): read from the beginning again, and say so rather than dropping the gap.
        const from = size < last ? 0 : last
        const text = size > from ? await sshRun(host, `tail -c +${from + 1} ${file} 2>/dev/null || true`, 15_000).catch(() => '') : ''
        return { size, text, reset: from === 0 && last > 0 }
      }

      const attach = async (debuggerId: string, boardRef: string, purpose: string, caller: { holder: string }) => {
        const host = find(debuggerId)
        // A slot (`slot:3`, `host/s3`, `lab/host/s3`) names a board as it does for lock, console and flash: resolved
        // once and stored under the board's own name.
        const board = lab.boards.resolve(boardRef)
        if (!lab.boards.exists(board)) throw new BoardError('not-found', `没有板子 ${boardRef}`)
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
        // A person at the bench may pull it (the probe is theirs to move); an agent only if it marked the wiring or
        // holds the board's lock.
        const held = lab.locks.held(attachment.board)
        if (!isHuman(caller.holder) && caller.holder !== attachment.holder && caller.holder !== held?.holder) {
          throw new BoardError('locked', `${debuggerId} 是 ${attachment.holder} 接上的（${attachment.board}）：要拔下，先拿到这块板子的锁`)
        }
        // Dropped on purpose: a page watching it hears the session end and must not take it as a lost screen to
        // reopen (that would restart gdb on a probe nobody is attached to).
        const before = shells.get(host.id)
        if (before) { before.detaching = true; shells.delete(host.id); before.child.kill() }
        await killSessions(host)
        lab.kernel.db.prepare('DELETE FROM jtag_attachments WHERE debugger=?').run(debuggerId)
        lab.kernel.record(caller.holder, attachment.board, 'jtag-detach', debuggerId, true, null)
        lab.kernel.changed(attachment.board)
        return attachment
      }

      lab.api.add('jtag-debugger', [
        {
          method: 'GET', path: '/api/jtag/debuggers',
          about: '调试器（一台主机上的 OpenOCD）：接在哪块板、谁标的、有没有在跑的 gdb，以及各自的目标与寄存器',
          handle: async () => {
            const list = await snapshots(hosts)
            return {
            debuggers: await Promise.all(hosts.map(async host => {
              const attachment = attachmentOf(host.id)
              const running = attachment ? shells.get(host.id) : undefined
              const usable = attachment ? await sessionAlive(host) : false
              const snap = list.find(item => item.host === host.id)
              // A target OpenOCD could not examine (board reset, examination failed): the debugger is lost even if
              // its gdb screen is still up, and the reason OpenOCD said is handed along to the page.
              const lostReason = running?.lost && running.lostReason ? running.lostReason : snap?.examined === false ? snap.lostReason ?? '目标 Examination failed / 未识别' : undefined
              const advice = running?.lost && running.advice ? running.advice : snap?.examined === false && snap.advice ? snap.advice : undefined
              const diagnosis = snap?.examined === false ? snap.diagnosis : undefined
              return {
                id: host.id, title: host.title ?? host.id, ssh: host.ssh, shellOn: shellHost(host),
                state: attachment ? 'attached' : 'idle',
                attached: attachment?.board ?? null, holder: attachment?.holder ?? null, since: attachment?.since ?? null,
                shell: usable,
                // `live` is a gdb screen that is really there: an attached debugger whose shell nobody opened yet is
                // `starting`, not `live`, so the page does not offer `重开` for a session that is only not started.
                gdb: !attachment ? 'idle' : running?.lost || snap?.examined === false ? 'lost' : running && usable ? 'live' : 'starting',
                ...(lostReason ? { lostReason } : {}),
                ...(advice ? { advice } : {}),
                ...(diagnosis ? { diagnosis } : {}),
              }
            })),
            snapshots: list,
            }
          },
        },
        {
          method: 'GET', path: '/api/jtag/snapshot',
          about: '一台主机的目标与寄存器（?debugger=）',
          // Always asked of TCL, never the cache: a caller that asks for the snapshot wants the state now (the page
          // polls `/debuggers`, which is cached; a `lost` answer must not be papered over with a cached `running`).
          handle: ({ query }) => readSnapshot(find(String(query.get('debugger') ?? ''))),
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
                const now: Snapshot = paused.has(host.id) ? pausedSnapshot(host) : await readSnapshot(host).catch(error => ({ host: host.id, reachable: false, reason: String((error as Error).message ?? error), targets: [], halts: 0, registers: [], at: new Date().toISOString() }))
                const key = JSON.stringify({ t: now.targets, r: now.registers, e: 'reason' in now ? now.reason : null, l: now.lostReason ?? null, x: now.examined ?? null })
                if (key !== last) {
                  last = key
                  const counts = new Map<string, number>()
                  for (const target of now.targets) counts.set(target.state, (counts.get(target.state) ?? 0) + 1)
                  const summary = now.tclPaused
                    ? (paused.has(host.id) ? '正在重开调试（暂停 TCL 轮询）' : '调试会话占用中（只读目标表，不读寄存器）')
                    : now.reachable
                    ? ('probe' in now && now.probe === 'gone'
                      ? `调试器已掉线：${now.targets.length} 个目标全部 tap-disabled（探针被拔下或断电了）`
                      : now.lostReason
                        ? `目标未通过 examination：${now.lostReason}（板子复位后请点「重开调试」）`
                        : now.targets.length
                        ? `目标 ${now.targets.length} 个（${[...counts].map(([state, n]) => `${state} ${n}`).join(' · ')}）${now.registers.length ? ' · ' + now.registers.map(r => `${r.label}=${r.value}`).join(' ') : ''}`
                        : '没有目标（板子还没进入可调试状态？）')
                    : `连不上：${'reason' in now ? now.reason : ''}`
                  emit('state', { host: now.host, text: `${now.at.slice(11, 19)} ${summary}` })
                }
                await delay(3000)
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
            // Reading a shell takes no lock (watching a board is not driving it): only an attached debugger has a screen.
            const attached = attachmentOf(host.id)
            if (!attached) throw new BoardError('conflict', `${host.id} 没有接在板子上：先标记接上`)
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
              let counted = false
              const out = (text: string) => emit('output', text)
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
              /** This page stops watching a screen: one viewer fewer, and the ssh goes when the last page looking at it does. */
              const release = () => {
                const made = watching
                if (!made || !counted) return
                counted = false
                made.outputs.delete(out); made.ended.delete(gone)
                made.viewers = Math.max(0, made.viewers - 1)
                if (made.viewers === 0) {
                  made.detaching = true; made.child.kill()
                  if (shells.get(host.id) === made) shells.delete(host.id)
                }
              }
              const watch = (made: Shell) => {
                made.outputs.add(out); made.ended.add(gone); made.viewers++
                watching = made; counted = true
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
                release()
                // The screen is taken again (a few times, then left to the page's own reconnect): a shell that came
                // back without a screen would show nothing until the page happened to open it again.
                const reopen = async (tries: number) => {
                  try {
                    await ensureSession(host)
                    // Checked again after every await: the page may have gone while this was in flight, and a screen
                    // taken for it would then have no one to release it.
                    if (signal.aborted) return
                    watch(await pick(host, rows, cols))
                    await replay()
                  } catch (error) {
                    if (signal.aborted) return
                    if (tries > 0) { await new Promise(resolve => setTimeout(resolve, 1500)); return reopen(tries - 1) }
                    emit('closed', error instanceof Error ? error.message : String(error)); end()
                  }
                }
                void reopen(1)
              }
              const ping = setInterval(() => emit('ping', Date.now()), 20_000)
              // Registered before the first replay: a page that leaves while the first draw is in flight is still its
              // viewer, and the ssh it opened must be let go (a listener added after an abort never runs).
              const stop = () => { clearInterval(ping); release() }
              signal.addEventListener('abort', stop, { once: true })
              watch(await pick(host, rows, cols))
              if (signal.aborted) { stop(); return }
              emit('ready', { debugger: host.id, board: attached.board })
              await replay()
              if (signal.aborted) stop()
            })
          },
        },
        {
          method: 'GET', path: '/api/jtag/openocd/log',
          about: 'OpenOCD 自己的日志（?debugger=，事件流）：只读，按行推给页面（OpenOCD 报的错只有它有）',
          handle: ({ query }) => {
            const host = find(String(query.get('debugger') ?? ''))
            return new EventStream(async (emit, end, signal) => {
              let seen = 0
              let pending = ''
              const file = logFile(host)
              const say = (text: string) => {
                pending += text.replace(/\r\n/g, '\n')
                const lines = pending.split('\n')
                pending = lines.pop() ?? ''
                for (const line of lines) emit('line', line)
              }
              // The last few hundred lines say where OpenOCD stands; then only what is new.
              const head = await sshRun(host, `tail -n 300 ${quote(file)} 2>/dev/null || true`, 15_000).catch(() => '')
              if (signal.aborted) return
              seen = head ? (Number((await sshRun(host, `stat -c %s ${quote(file)} 2>/dev/null || echo 0`, 8000).catch(() => '0')).trim()) || 0) : 0
              if (head) say(head.endsWith('\n') ? head : `${head}\n`)
              emit('where', { file })
              if (!head) emit('line', `（${file} 还是空的：OpenOCD 没有起，或者它的输出没有重定向到这个文件）`)
              let missing = !head
              while (!signal.aborted) {
                await new Promise(resolve => setTimeout(resolve, 2500))
                if (signal.aborted) break
                const next = await logTail(host, seen).catch(() => null)
                if (!next) continue
                if (next.reset) { emit('line', `—— ${file} 被重写了（OpenOCD 重开过），从头读 ——`); pending = '' }
                seen = next.size
                if (next.text) { missing = false; say(next.text) }
                else if (!next.size && !missing) { missing = true; emit('line', `（读不到 ${file}：OpenOCD 没有起，或者日志不在这个文件）`) }
              }
              if (pending) emit('line', pending)
              end()
            })
          },
        },
        {
          method: 'POST', path: '/api/jtag/shell/command',
          about: '发一句 gdb 命令并读回输出（body: {debugger, command, token?}）；命令会停核、改寄存器，要先拿板子锁',
          handle: async ({ body, caller }) => {
            const host = find(String(body.debugger ?? ''))
            acting(host, caller as unknown as { holder: string }, body.token)
            const text = String(body.command ?? '')
            if (!text.trim()) throw new BoardError('invalid', '要发一句命令')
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
          about: '重开调试（body: {debugger}）：板子复位后旧 gdb 连不上、OpenOCD 也不再认目标，这里都重开一次（探针是夹具，不占板子锁）',
          handle: async ({ body, caller }) => {
            const host = find(String(body.debugger ?? ''))
            const attachment = attachedTo(host)
            // Concurrent resets of one debugger share one run: the page's click, a CLI `jtag reset` and a second click
            // all wait for the same bring-up and get the same verified result.
            const known = restarts.get(host.id)
            if (known) return known
            const run = (async () => {
              // 0. Pause TCL polling of this host for the whole bring-up: TCL `targets`/`reg` traffic while OpenOCD
              // starts or the target is unexamined disturbs examination and can trip OpenOCD's riscv_reg_get
              // assertion (feedback #126 §3). Snapshots answer `tclPaused` from the last known state meanwhile.
              paused.add(host.id)
              try {
              // 1. The old gdb goes first, completely: its tmux server/sessions on the shell host, any leftover gdb
              // process holding this debugger's RSP port, and the screen boardd was attached to. Its pages hear it
              // ended and are taken to the new screen (they wait for this restart) instead of keeping a dead gdb.
              const before = shells.get(host.id)
              shells.delete(host.id)
              before?.child.kill()
              await killSessions(host)
              await killLeftoverGdb(host)
              // 2–3. OpenOCD: config checked, old process stopped by the PID owning its ports, new one started detached
              // from this ssh into a persistent log, then examination verified (with retry/backoff and restarts).
              const openocd = await bringupOpenocd(host, timingsOf(host))
                .catch((error: Error): BringupResult => ({ ok: false, restarted: false, note: `OpenOCD 重启失败：${error.message}`, logTail: '' }))
              if (!openocd.ok) {
                // OpenOCD did not come up examined: no fresh gdb can reach it. Say why, with OpenOCD's log tail, and
                // leave the debugger retryable (nothing marks it live). The snapshot is read as it is now, so the page
                // shows the unexamined/lost state (not an old cached `running`).
                generation.set(host.id, (generation.get(host.id) ?? 0) + 1)
                cache.delete(host.id)
                const snap = await readSnapshot(host).catch(() => undefined)
                if (snap) cache.set(host.id, { at: Date.now(), snap })
                lab.kernel.record(caller.holder, attachment.board, 'jtag-reset', `${host.id} 重开失败：${openocd.note}`, false, null)
                const done = {
                  ok: false, openocd: false, gdb: false, stage: openocd.stage ?? 'examine', note: openocd.note,
                  logTail: openocd.logTail ?? '', ...(snap ? { snapshot: snap } : {}),
                  ...(openocd.needsPowerCycle ? { needsPowerCycle: true } : {}),
                  ...(openocd.advice ? { advice: openocd.advice } : {}),
                  ...(openocd.diagnosis ? { diagnosis: openocd.diagnosis } : {}),
                }
                return done
              }
              // 4–5. A fresh gdb, and only `live` once `target remote` really connected; if OpenOCD was not configured
              // (restarted: false) the old gdb is still replaced, as before — `重开 gdb`.
              const started = await startConnected(host).catch((error: Error) => ({ ok: false as const, session: false, note: `gdb 没有起来：${error.message}` }))
              const gdb = started.ok
              // 6. Snapshots of this host are cleared (not left to a TTL) and read afresh; only the real state is returned.
              generation.set(host.id, (generation.get(host.id) ?? 0) + 1)
              cache.delete(host.id)
              const snap = await readSnapshot(host).catch(() => undefined)
              if (snap) cache.set(host.id, { at: Date.now(), snap })
              const targetsOk = snap ? snap.examined !== false : false
              const ok = gdb && targetsOk
              const note = !gdb
                ? started.note
                : !targetsOk
                  ? `OpenOCD 已重开、gdb 已起来，但目标仍未识别：${snap?.lostReason ?? 'examination 未通过'}`
                  : ''
              lab.kernel.record(caller.holder, attachment.board, 'jtag-reset', `${host.id} 重开（${openocd.restarted ? '含 OpenOCD' : '只 gdb'}）：${ok ? '已连上' : note}`, ok, null)
              const done = {
                ok, openocd: openocd.restarted, gdb,
                note,
                ...(snap ? { snapshot: snap } : {}),
              }
              return done
              } finally { paused.delete(host.id) }
            })()
            restarts.set(host.id, run)
            try { return await run } finally { restarts.delete(host.id) }
          },
        },
        {
          method: 'POST', path: '/api/jtag/shell/input',
          about: '往 gdb shell 打字（body: {id, data, token?}）：会停核、改寄存器，要先拿板子锁',
          handle: ({ body, caller }) => {
            const host = find(String(body.id ?? ''))
            acting(host, caller as unknown as { holder: string }, body.token)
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
          killSessions(host).catch(() => {})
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

/** Ctrl-C as the one key tmux turns into an interrupt. */
const sendKeysForKey = (session: string) => sendKeys(session, '\x03')

export { readHosts, readTimings } from './settings.ts'

/** The module boardd loads: `jtag-debugger`, made with its defaults. */
export default module()
