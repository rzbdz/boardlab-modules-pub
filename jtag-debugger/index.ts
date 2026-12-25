/**
 * The `jtag-debugger` module: a board host's JTAG debugger, attached to a board, used from the page as a real GDB shell.
 * A debugger is one host's OpenOCD — a resource, not a slot: attach records a wiring fact and takes no lock; anything
 * that acts on the core (a gdb command, a key, an OpenOCD restart) checks the board's lock. One tmux session on the
 * host runs one gdb; boardd holds one ssh to it and the page shares that stream (SSE / POST). The entry is TypeScript
 * run directly by boardd (Node 24 strips types); copying the directory into a market and naming it in `market.json` is
 * the whole deployment.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { join } from 'node:path'
import { BoardError, EventStream, isHuman, type Module } from 'boardlab'
import { LEGACY, SESSION, SSH, TMUX_DIR, quote, readSnapshotOf, replyOf, sendKeys, shellCommand, shellHost, shellRun,
  sshRun, stripAnsi, tcl, useControl, type Shell, type Snapshot } from './shell.ts'
import {
  bringupOpenocd, diagnoseGdbOutput, diagnoseLog, gdbLostInOutput, logVerdict, waitForRunning, type BringupTimings,
} from './openocd.ts'
import { lostNotice, type LostState, type ReconnectPolicy } from './reconnect.ts'
import { readHosts, readReconnect, readTimings, type HostSetting, type JtagSettings } from './settings.ts'
import { shellStreamOf } from './stream.ts'
import { resetOf } from './reset.ts'
import { cleanupDebugger, type CleanupReport } from './cleanup.ts'
import { detachAuthorizer, detachOf, reapGoneBoards } from './detach.ts'
import { applyOverride, describeSettings, targetStateOf } from './profiles.ts'
import { ensureSchema, readOverride } from './store.ts'
import * as opsModule from './ops.ts'
import { extraEndpoints } from './api-extra.ts'
import { logFile, logTail, watchLog } from './logview.ts'

export * from './public-api.ts'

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
      /** How many bounded reconnects a dropped gdb screen gets before the debugger stays lost until 「重开调试」. */
      const reconnectBase = readReconnect(settings, configRecord)
      const reconnectOf = (_host: HostSetting): ReconnectPolicy => reconnectBase
      // One ssh connection per machine, reused: the page polls every few seconds and each draw runs several commands.
      useControl(ctx.stateDir ? join(ctx.stateDir, 'jtag-ssh') : '')
      const rawFind = (id: string) => {
        const host = hosts.find(item => item.id === id)
        if (!host) throw new BoardError('not-found', `没有调试器 ${id}（有：${hosts.map(item => item.id).join('、') || '无'}）`)
        return host
      }
      lab.kernel.schema(`CREATE TABLE IF NOT EXISTS jtag_attachments (
        debugger TEXT PRIMARY KEY, board TEXT NOT NULL, holder TEXT NOT NULL, since TEXT NOT NULL)`)
      const db = lab.kernel.db as never as import('./store.ts').DbLike
      ensureSchema(db)
      // `find` answers the effective host: the boardd.json entry with this debugger's stored override (scenario,
      // topology, timeout, cfg, log) applied — what OpenOCD/gdb actually run and `jtag status` shows.
      const find = (id: string) => applyOverride(rawFind(id), readOverride(db, id))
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
      /** Whether a gdb screen is open for this host: the periodic snapshot then reads no registers. */
      const sessionOpen = (hostId: string) => {
        const made = shells.get(hostId)
        return !!made && made.child.exitCode === null && !made.detaching
      }
      /** A gdb alive on the shell host (watched screen or the tmux session attach/reset/send start): background snapshots
       *  must not halt a running target or read registers underneath it (feedback #126 §3). */
      const gdbSessionOpen = async (host: HostSetting) => sessionOpen(host.id) || await sessionAlive(host)
      /** A snapshot plus what OpenOCD's log last said about examination when TCL could not name a healthy target.
       *  `background` reads (polls, watch, reset refresh) skip halt/reg while a gdb session exists. */
      const readSnapshot = async (host: HostSetting, options: { background?: boolean } = {}): Promise<Snapshot> =>
        readSnapshotOf(host, { registers: options.background ? !(await gdbSessionOpen(host)) : !sessionOpen(host.id) })
      const requery = (host: HostSetting) => {
        if (reading.has(host.id) || paused.has(host.id)) return
        const seen = generation.get(host.id) ?? 0
        reading.add(host.id)
        readSnapshot(host, { background: true })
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
          const snap = await readSnapshot(host, { background: true })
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
       * A stopped debugger per host: its gdb screen dropped and the bounded reconnects ran out (or a fatal error stopped
       * it at once). It is marked `lost` with this reason and advice, and nothing reconnects it automatically again
       * until 「重开调试」/`jtag reset` clears it (feedback: 任何地方不能死循环刷屏).
       */
      const stopped = new Map<string, LostState>()
      /** How many reconnects a host has used since a screen was last stable; cleared when a screen has lived long enough. */
      const reconnects = new Map<string, number>()
      /** When a screen lived long enough to count as stable, its reconnect budget is reset (once). */
      const armedStable = new WeakSet<Shell>()
      const armStable = (made: Shell) => {
        if (armedStable.has(made) || stopped.has(made.host.id)) return
        armedStable.add(made)
        const host = made.host
        const policy = reconnectOf(host)
        const timer = setTimeout(() => {
          timers.delete(timer)
          // A screen still up after `stableMs` is a working debugger again: a later drop starts the budget afresh, but the
          // debugger that was stopped earlier stays stopped until 「重开调试」 (it is not resurrected by a stale timer).
          if (shells.get(host.id) === made && made.child.exitCode === null && !made.detaching && !made.lost && !made.fatal && !stopped.has(host.id)) reconnects.delete(host.id)
        }, Math.max(10, policy.stableMs))
        timers.add(timer)
      }
      /**
       * One shell per debugger while a start is in flight: two pages opening the screen at once (or a page opening
       * while `command` starts the session) must not race two ssh attaches on the same tmux session.
       */
      const picking = new Map<string, Promise<Shell>>()
      const pick = async (host: HostSetting, rows: number, cols: number): Promise<Shell> => {
        const halt = stoppedError(host)
        if (halt) throw halt
        const known = shells.get(host.id)
        if (known && known.child.exitCode === null) return known
        const flight = picking.get(host.id)
        if (flight) return flight
        const run = Promise.resolve().then(() => shell(host, rows, cols)).finally(() => picking.delete(host.id))
        picking.set(host.id, run)
        return run
      }
      /**
       * Mark a debugger lost and STOP all automatic recovery for it: its gdb screen is not reopened (`ensureSession`
       * and `pick` refuse while it is stopped), and the reason/advice are what `/api/jtag/debuggers` and the page show
       * until a person runs 「重开调试」. This is the one place that ends the retry loop (fatal error or budget spent).
       */
      const stopLost = (host: HostSetting, state: LostState) => {
        const was = stopped.get(host.id)
        stopped.set(host.id, state)
        const made = shells.get(host.id)
        if (made && made.child.exitCode === null) {
          made.lost = true
          made.lostReason = state.reason
          if (state.advice) made.advice = state.advice
          if (!made.detaching && made.viewers === 0) { made.detaching = true; made.child.kill() }
        }
        // A state already recorded for this debugger changed nothing: no extra cache invalidation / change notice.
        if (was?.reason === state.reason && was?.advice === state.advice) return
        generation.set(host.id, (generation.get(host.id) ?? 0) + 1)
        cache.delete(host.id)
      }
      const resume = (host: HostSetting) => {
        stopped.delete(host.id)
        reconnects.delete(host.id)
        // Streams waiting on a stopped debugger hear it (a 「重开调试」 or a detach clears the stop and they take the
        // new screen; nothing else wakes them).
        for (const listener of resumes.get(host.id) ?? []) { try { listener() } catch { /* a listener that throws must not hold up the rest */ } }
      }
      /** Listeners told when a stopped debugger is resumed (or detached), for streams waiting on it. */
      const resumes = new Map<string, Set<() => void>>()
      const onResume = (host: HostSetting, listener: () => void) => {
        const set = resumes.get(host.id) ?? new Set()
        resumes.set(host.id, set)
        set.add(listener)
        return () => { set.delete(listener); if (!set.size && resumes.get(host.id) === set) resumes.delete(host.id) }
      }
      /**
       * Watch a host's OpenOCD log file for new text, polling it (no ssh held open). Returns a stop function. Used
       * where the gdb screen cannot say what happened (a `lost` session whose target was unexamined, a snapshot that
       * should not answer from a cache an examination failure has invalidated). The caller stops it when the session
       * ends (`stopLog`), and it stops itself once that session has gone, so it never polls for a dead screen.
       */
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
       * A debugger whose reconnects were stopped (`stopped`) is never recreated behind the person's back: only
       * 「重开调试」/`jtag reset` clears the stop and starts a fresh gdb.
       */
      const stoppedError = (host: HostSetting) => {
        const state = stopped.get(host.id)
        return state ? new BoardError('conflict', `${host.id} ${lostNotice(state)}`) : null
      }
      const starting = new Map<string, Promise<void>>()
      const ensureSession = async (host: HostSetting) => {
        const halt = stoppedError(host)
        if (halt) throw halt
        const restart = restarts.get(host.id)
        if (restart) await restart.catch(() => {})
        // A restart that failed fatally marks the debugger stopped: never start a fresh gdb behind it.
        const halted = stoppedError(host)
        if (halted) throw halted
        if (await sessionAlive(host)) return
        const known = starting.get(host.id)
        if (known) return known
        const run = startShell(host).finally(() => starting.delete(host.id))
        starting.set(host.id, run)
        return run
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
      /** Stop a debugger for good after a fatal error: mark it lost and do not reconnect it until 「重开调试」. */
      const stopOnFatal = (host: HostSetting, state: LostState, made?: Shell) => {
        const already = made?.fatal && made.lostReason === state.reason
        stopLost(host, state)
        if (!made) return
        made.fatal = true; made.lost = true; made.lostReason = state.reason; if (state.advice) made.advice = state.advice
        // Tell whoever is watching the screen once (its stream ends with the reason/advice; no reconnect is attempted).
        if (already) return
        for (const fn of made.ended) { try { fn(lostNotice(state)) } catch { /* a listener that throws must not hold up the rest */ } }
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
        const made: Shell = { host, child, outputs: new Set(), ended: new Set(), rows, cols, viewers: 0 }
        shells.set(host.id, made)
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
          made.stopLog?.()
          if (shells.get(host.id) === made) shells.delete(host.id)
          // What was watching this screen hears it ended: a page whose shell was killed from under it (a reset, a host
          // reboot) is taken to a new screen, rather than left on the old one's last frame with a dead input. Not when
          // the end was deliberate (a detach): there is no session to go back to, and reopening one would be a gdb on
          // a probe nobody is attached to. The page says the debugger is gone and offers it again.
          // An ended screen is NOT replaced from here: retrying in this module is what multiplied new tmux sessions and
          // re-attach screens; the shell stream applies the bounded reconnect budget (or stops the debugger as lost).
          const why = made.detaching ? '调试器已拔下'
            : made.restarting ? '正在重开调试'
              : made.lost ? lostNotice({ reason: made.lostReason ?? '目标已断开', advice: made.advice })
                : 'gdb 会话断了'
          for (const fn of made.ended) { try { fn(why) } catch { /* a listener that throws must not hold up the rest */ } }
        })
        child.stdin!.on('error', () => {})
        // A probe's GDB server that went away (board reset, OpenOCD restarted) leaves gdb reading a dead pipe. gdb says
        // so itself; the session is NOT replaced behind the person's back (that is where a shell goes wrong), it is
        // marked `lost` and the page offers 「重开调试」. A marker back to `live` on any gdb prompt.
        // Only what gdb printed after its last `Remote debugging using` is judged: a reattached pane redraws its
        // scrollback and an old error line before a later connection must not mark a working session fatal again.
        child.stdout!.on('data', (data: Buffer) => {
          const text = stripAnsi(data.toString('utf8'))
          const freshAt = Math.max(text.lastIndexOf('Remote debugging using'), text.lastIndexOf('Reading symbols from'))
          const tail = freshAt >= 0 ? text.slice(freshAt) : text
          const gdbDiag = diagnoseGdbOutput(tail)
          if (gdbDiag.fatal && gdbDiag.kind !== 'gdb-lost') {
            // Fatal communication error (DM busy / E0E / dmstatus / dtmcs / LIBUSB …): stop at once, never retry.
            const state: LostState = { reason: gdbDiag.reason ?? 'JTAG 通信异常', advice: gdbDiag.advice }
            made.lost = true; made.lostReason = state.reason; made.advice = state.advice; made.fatal = true
            if (!made.detaching) stopOnFatal(host, state, made)
            return
          }
          if (gdbLostInOutput(tail)) {
            made.lost = true
            if (gdbDiag.reason) made.lostReason = gdbDiag.reason
            if (gdbDiag.advice) made.advice = gdbDiag.advice
            return
          }
          // Only a re-established connection clears it: a prompt after a failed read is still a dead target.
          if (freshAt >= 0 && !stopped.has(host.id) && !made.fatal) { made.lost = false; made.lostReason = undefined }
        })
        // OpenOCD's own log is watched too while a session is up: examination failed / not examined is the target gone,
        // which the gdb screen may not say until the next command. Only gdb's own `Remote debugging using` clears it
        // (a log `Examination succeed` alone does not mean the gdb's RSP connection survived).
        // The watcher stops itself when this screen is replaced or the debugger is stopped (lost): a dead screen is not
        // re-notified from the same log tail for ever.
        if (host.openocd) {
          const watcher = watchLog(host, text => {
            if (shells.get(host.id) !== made || stopped.has(host.id)) return
            const verdict = logVerdict(text)
            if (verdict.lost) {
              made.lost = true; made.lostReason = verdict.lost
              const diag = diagnoseLog(text)
              if (diag.fatal && diag.advice) made.advice = diag.advice
            }
          })
          watcher.bind(() => shells.get(host.id) === made && !stopped.has(host.id))
          made.stopLog = watcher.stop
        }
        if (!stopped.has(host.id)) armStable(made)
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
        // A debugger whose reconnects stopped (lost) is not resurrected by a command: say why and what to do.
        const halt = stoppedError(host)
        if (halt) throw halt
        await ensureSession(host)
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
            // A fatal error on the screen (E0E / DM busy / Target disconnected) is not waited out: stop reading it.
            if (diagnoseGdbOutput(screen).fatal) break
          }
          replies.push(replyOf(screen, line))
        }
        const output = replies.join('\n').trim()
        // A reply carrying DM busy / E0E / a lost target: mark the session lost with the advice, and never retry it
        // automatically (feedback #126 §8: retrying after DM busy hangs the Debug Module).
        const bad = diagnoseGdbOutput(output)
        if (bad.fatal) {
          const state: LostState = { reason: bad.reason ?? 'JTAG 通信异常', advice: bad.advice }
          const made = shells.get(host.id)
          stopOnFatal(host, state, made)
        }
        return output
      }
      const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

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
      const detach = (debuggerId: string, caller: { holder: string }) => detachOf(debuggerId, caller, {
        find,
        attachmentOf,
        deleteAttachment: id => { lab.kernel.db.prepare('DELETE FROM jtag_attachments WHERE debugger=?').run(id) },
        authorize: detachAuthorizer(board => lab.locks.held(board)),
        // Dropped on purpose: a page watching it hears the session end and must not take it as a lost screen to
        // reopen (that would restart gdb on a probe nobody is attached to). Clearing the stop lets a later attach
        // start a fresh gdb.
        forget: host => {
          const before = shells.get(host.id)
          if (before) { before.detaching = true; shells.delete(host.id); before.child.kill() }
          resume(host)
          generation.set(host.id, (generation.get(host.id) ?? 0) + 1)
          cache.delete(host.id)
          stopped.delete(host.id)
          reconnects.delete(host.id)
        },
        record: (attachment, detail, ok) => { lab.kernel.record(caller.holder, attachment.board, 'jtag-detach', detail, ok, null) },
        changed: board => { lab.kernel.changed(board) },
        stopTimeoutMs: timings.stopTimeoutMs,
        pollMs: timings.pollMs,
      })

      const ops: import('./ops.ts').OpsDeps = {
        db, find, rawFind, timingsOf,
        attachedBoard: id => attachmentOf(id)?.board ?? null,
        acting: (host, caller, token) => acting(host, caller, token),
        readSnapshotNow: host => readSnapshot(host),
        command: (host, text, timeoutMs) => command(host, text, timeoutMs),
        ensureSession: host => ensureSession(host),
        gdbScreen: async host => stripAnsi(await shellRun(host, `tmux -L ${TMUX_DIR} capture-pane -p -t ${SESSION(host)} -S -200 2>/dev/null || true`, 8000).catch(() => '')).replace(/\r/g, '').trimEnd(),
        gdbAlive: async host => sessionOpen(host.id) || await sessionAlive(host),
        stoppedError: host => stoppedError(host),
        record: (host, kind, line, ok) => { const attachment = attachmentOf(host.id); lab.kernel.record(attachment?.holder ?? 'jtag', attachment?.board ?? host.id, kind, line, ok, null) },
        reset: async (host, options) => await resetOf({
          host, board: attachmentOf(host.id)?.board ?? host.id, timings: timingsOf(host), paused, restarts, shells, reconnects,
          invalidate: () => { generation.set(host.id, (generation.get(host.id) ?? 0) + 1); cache.delete(host.id) },
          readSnapshot: async () => { const snap = await readSnapshot(host, { background: true }).catch(() => undefined); if (snap) cache.set(host.id, { at: Date.now(), snap }); return snap },
          stopLost: state => stopLost(host, state), resume: () => resume(host), killSessions,
          cleanup: (target, t) => cleanupDebugger(target, { mode: 'reset', stopTimeoutMs: t.stopTimeoutMs, pollMs: t.pollMs }),
          startShell, bringup: bringupOpenocd,
          wantRunning: options?.running === true,
          waitRunning: async target => { await tcl(target, 'continue').catch(() => {}); return waitForRunning(target, timingsOf(target), { timeoutMs: Math.max(1000, timingsOf(target).gdbTimeoutMs) }) },
          record: (line, ok) => { lab.kernel.record('jtag', attachmentOf(host.id)?.board ?? host.id, 'jtag-reset', line, ok, null) },
        }) as Record<string, unknown>,
      }
      // The debugger as `/api/jtag/debuggers` / the CLI see it (gdb state, attachment), reused by status/settings routes.
      const debuggerView = async (host: HostSetting, snap?: Snapshot) => {
        const attachment = attachmentOf(host.id)
        const running = attachment ? shells.get(host.id) : undefined
        const usable = attachment ? await sessionAlive(host) : false
        const stop = stopped.get(host.id)
        const seen = snap ?? cache.get(host.id)?.snap
        const lostReason = stop?.reason ?? (running?.lost && running.lostReason ? running.lostReason : seen?.examined === false ? seen.lostReason ?? '目标 Examination failed / 未识别' : undefined)
        const advice = stop?.advice ?? (running?.lost && running.advice ? running.advice : seen?.examined === false && seen.advice ? seen.advice : undefined)
        const diagnosis = seen?.examined === false ? seen.diagnosis : undefined
        return {
          id: host.id, title: host.title ?? host.id, ssh: host.ssh, shellOn: shellHost(host),
          state: attachment ? 'attached' as const : 'idle' as const,
          board: attachment?.board ?? null, holder: attachment?.holder ?? null, since: attachment?.since ?? null,
          shell: usable,
          gdb: !attachment ? 'idle' : stop || running?.lost || seen?.examined === false ? 'lost' : running && usable ? 'live' : 'starting',
          settings: describeSettings(host, readOverride(db, host.id)),
          targetState: seen ? targetStateOf(seen.targets) : 'none',
          ...(lostReason ? { lostReason } : {}),
          ...(advice ? { advice } : {}),
          ...(diagnosis ? { diagnosis } : {}),
        }
      }
      // After a settings/scenario switch on an attached debugger: restart OpenOCD + gdb (only when OpenOCD is
      // configured) and run the probe verification; when idle, verify what the host answers now (if it answers).
      const switchAndVerify = async (host: HostSetting, verifyAfter: boolean, options: { running?: boolean } = {}) => {
        const attached = attachmentOf(host.id)
        let reset: Record<string, unknown> | undefined
        if (attached && host.openocd) {
          cache.delete(host.id)
          reset = await ops.reset(host, options)
          if (reset.ok !== true) return { reset, verify: opsModule.failedVerify(`切换后重开失败：${String(reset.note ?? '未通过验证')}`, String(reset.logTail ?? '')) }
        }
        const verify = verifyAfter ? await opsModule.verifyProbe(ops, host) : undefined
        return { ...(reset ? { reset } : {}), ...(verify ? { verify } : {}) }
      }

      lab.api.add('jtag-debugger', [
        {
          method: 'GET', path: '/api/jtag/debuggers',
          about: '调试器（一台主机上的 OpenOCD）：接在哪块板、谁标的、有没有在跑的 gdb，以及各自的目标与寄存器',
          handle: async () => {
            const list = await snapshots(hosts)
            return {
            // The list is the effective hosts (the stored override applied), so the page sees what OpenOCD/gdb run.
            debuggers: await Promise.all(hosts.map(async raw => {
              const host = find(raw.id)
              const view = await debuggerView(host, list.find(item => item.host === host.id))
              return { ...view, attached: view.board }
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
          about: '把调试器从板子上拔下来（body: {debugger}）：结束它的 gdb/OpenOCD 并等到端口释放，返回清理结果',
          handle: async ({ body, caller }) => await detach(String(body.debugger ?? ''), caller as unknown as { holder: string }),
        },
        {
          method: 'GET', path: '/api/jtag/watch',
          about: '一台主机的调试状态，变化时推送（?debugger=，事件流）',
          handle: ({ query, signal }) => {
            const host = find(String(query.get('debugger') ?? ''))
            return new EventStream(async (emit, end) => {
              let last = ''
              while (!signal.aborted) {
                const now: Snapshot = paused.has(host.id) ? pausedSnapshot(host) : await readSnapshot(host, { background: true }).catch(error => ({ host: host.id, reachable: false, reason: String((error as Error).message ?? error), targets: [], halts: 0, registers: [], at: new Date().toISOString() }))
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
          about: 'gdb shell 的输出（?id=，rows，cols）：先重画整屏，再实时推送；掉线时有限次退避重连后标 lost 并停止（不会死循环刷屏）',
          handle: ({ query }) => {
            const host = find(String(query.get('id') ?? ''))
            // Reading a shell takes no lock (watching a board is not driving it): only an attached debugger has a screen.
            const attached = attachmentOf(host.id)
            if (!attached) throw new BoardError('conflict', `${host.id} 没有接在板子上：先标记接上`)
            const rows = Math.max(5, Math.min(400, Number(query.get('rows')) || 40))
            const cols = Math.max(20, Math.min(500, Number(query.get('cols')) || 120))
            return shellStreamOf({
              host, board: attached.board, rows, cols,
              attached: () => !!attachmentOf(host.id),
              stopped: () => stopped.get(host.id),
              stopLost: state => stopLost(host, state),
              reconnects,
              reconnectOf,
              ensureSession,
              pick,
              resize,
              shellRun,
              onResume: listener => onResume(host, listener),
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
            return resetOf({
              host, board: attachment.board, timings: timingsOf(host), paused, restarts, shells, reconnects,
              invalidate: () => {
                generation.set(host.id, (generation.get(host.id) ?? 0) + 1)
                cache.delete(host.id)
              },
              readSnapshot: async () => {
                const snap = await readSnapshot(host, { background: true }).catch(() => undefined)
                if (snap) cache.set(host.id, { at: Date.now(), snap })
                return snap
              },
              stopLost: state => stopLost(host, state),
              resume: () => resume(host),
              killSessions,
              cleanup: (target, t) => cleanupDebugger(target, { mode: 'reset', stopTimeoutMs: t.stopTimeoutMs, pollMs: t.pollMs }),
              startShell,
              bringup: bringupOpenocd,
              record: (line, ok) => { lab.kernel.record(caller.holder, attachment.board, 'jtag-reset', line, ok, null) },
            })
          },
        },
        {
          method: 'POST', path: '/api/jtag/shell/input',
          about: '往 gdb shell 打字（body: {id, data, token?}）：会停核、改寄存器，要先拿板子锁',
          handle: ({ body, caller }) => {
            const host = find(String(body.id ?? ''))
            acting(host, caller as unknown as { holder: string }, body.token)
            const halt = stoppedError(host)
            if (halt) throw halt
            const data = String(body.data ?? '')
            if (data.length > 64 * 1024) throw new BoardError('invalid', '一次输入太多')
            keys(host, data)
            return { ok: true }
          },
        },
        ...extraEndpoints({
          ops, find, rawFind, attachmentOf, attachedTo, acting,
          invalidate: host => { generation.set(host.id, (generation.get(host.id) ?? 0) + 1); cache.delete(host.id) },
          switchAndVerify, debuggerView,
          authorizeSwitch: (attachment, caller, token) => {
            if (!isHuman(caller.holder)) lab.locks.authorize(attachment.board, { holder: caller.holder, token: typeof token === 'string' ? token : null })
          },
        }),
      ])

      // A restart must not forget the wiring; a debugger whose board is gone goes back to idle. Its gdb goes too: a
      // session left behind holds OpenOCD's one RSP client, so the next attach would fail against a probe nobody is on.
      const pendingCleanups = new Set<Promise<unknown>>()
      const reap = () => reapGoneBoards({
        hosts, attachments: attachments(), present: new Set(lab.boards.list().map(item => item.name)),
        deleteAttachment: id => { lab.kernel.db.prepare('DELETE FROM jtag_attachments WHERE debugger=?').run(id) },
        forget: host => {
          const before = shells.get(host.id)
          if (before) { before.detaching = true; shells.delete(host.id); before.child.kill() }
          resume(host)
          generation.set(host.id, (generation.get(host.id) ?? 0) + 1)
          cache.delete(host.id)
          stopped.delete(host.id)
        },
        stopTimeoutMs: timings.stopTimeoutMs, pollMs: timings.pollMs, log: line => ctx.log(line),
        track: task => { const done = task.finally(() => pendingCleanups.delete(done)); pendingCleanups.add(done) },
      })
      reap()
      ctx.log(hosts.length
        ? `jtag-debugger：${hosts.length} 台调试器（${hosts.map(item => `${item.id} ${item.ssh}${item.shellOn ? `，shell 在 ${item.shellOn}` : ''}`).join('、')}）`
        : 'jtag-debugger：还没有调试器。在 boardd.json 里给 jtag-debugger 加上 hosts（id、ssh、tcl、gdb）')
      lab.addService(() => () => {
        for (const timer of timers) clearTimeout(timer)
        for (const made of shells.values()) made.child.kill()
        return Promise.allSettled([...pendingCleanups]).then(() => {})
      })
      return {}
    },
  }
}

/** Ctrl-C as the one key tmux turns into an interrupt. */
const sendKeysForKey = (session: string) => sendKeys(session, '\x03')
export { readHosts, readReconnect, readTimings } from './settings.ts'

/** The module boardd loads: `jtag-debugger`, made with its defaults. */
export default module()
