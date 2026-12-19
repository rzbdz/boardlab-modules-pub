/**
 * The gdb shell's SSE stream (`GET /api/jtag/shell/stream`): one page's view of a debugger's screen, the switching to a
 * new screen when the session is taken again, and — most importantly — the BOUNDED reaction when that screen drops.
 *
 * A dropped screen is reconnected at most `reconnect.attempts` times (exponential backoff, shared across the pages of
 * one debugger); then the debugger is marked `lost` and the stream stops reconnecting. A fatal communication error (DM
 * busy / E0E / dmstatus / dtmcs / LIBUSB / lost target) or an OpenOCD examination failure stops at once and never
 * reconnects. In both cases one status line is written to the page and the stream itself stays open (with pings only,
 * no further output) — ending it or emitting `closed` would make the page's terminal reopen it in a loop and repeat
 * that line. It waits silently for 「重开调试」 (`onResume`) to clear the stop, and then takes the new screen. A
 * deliberate end (detach) closes the stream without a retry. At most one status line is written per step and the same
 * line is never written twice in a row — nothing here can loop or flood the terminal (feedback: 掉线时 tmux tab 不能
 * 死循环刷屏).
 */
import { EventStream } from 'boardlab'
import { SESSION, TMUX_DIR, type Shell } from './shell.ts'
import type { HostSetting } from './settings.ts'
import { lostNotice, nextReconnect, reconnectStopped, type LostState, type ReconnectPolicy } from './reconnect.ts'

export interface ShellStreamDeps {
  host: HostSetting
  board: string
  rows: number
  cols: number
  /** Whether the debugger is still attached to a board (a detach ends the stream, no reopen). */
  attached: () => boolean
  /** The stopped (lost) state of this debugger, when no automatic reconnect may happen any more. */
  stopped: () => LostState | undefined
  /** Mark the debugger stopped (lost): no more automatic reconnects until 「重开调试」. */
  stopLost: (state: LostState) => void
  /** How many reconnects this debugger has used since its screen was last stable. */
  reconnects: Map<string, number>
  reconnectOf: (host: HostSetting) => ReconnectPolicy
  ensureSession: (host: HostSetting) => Promise<void>
  pick: (host: HostSetting, rows: number, cols: number) => Promise<Shell>
  resize: (made: Shell, rows: number, cols: number) => Promise<void>
  shellRun: (host: HostSetting, command: string) => Promise<unknown>
  /** Told when a stopped debugger is resumed (「重开调试」/`jtag reset`) or detached; returns an unsubscribe. */
  onResume: (listener: () => void) => () => void
}

export function shellStreamOf(deps: ShellStreamDeps): EventStream {
  const { host, board, rows, cols, attached, stopped, stopLost, reconnects, reconnectOf, ensureSession, pick, resize, shellRun, onResume } = deps
  return new EventStream(async (emit, end, signal) => {
    /**
     * This page's view of the debugger's screen. Exactly one ssh is watched at a time; when the session is
     * lost and taken again, the page watches the new one, and the old one is counted out. The count is what
     * lets two pages share one ssh instead of one closing the other's screen.
     */
    let watching: Shell | null = null
    let counted = false
    let finished = false
    /** The debugger is stopped (lost): this stream stays open (so the page does not reconnect) and waits for reset. */
    let waiting = false
    let unwait: (() => void) | undefined
    let timer: NodeJS.Timeout | undefined
    let ping: NodeJS.Timeout | undefined
    let lastNotice = ''
    const out = (text: string) => { if (!finished) emit('output', text) }
    /** One status line; the same line twice in a row is not printed again. */
    const notice = (text: string) => {
      if (text === lastNotice) return
      lastNotice = text
      out(`\r\n\x1b[2m[${text}]\x1b[0m\r\n`)
    }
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
      }
    }
    const watch = (made: Shell) => {
      made.outputs.add(out); made.ended.add(gone); made.viewers++
      watching = made; counted = true
    }
    const settle = (why?: string) => {
      if (finished) return
      finished = true
      clearTimeout(timer); timer = undefined
      clearInterval(ping); ping = undefined
      unwait?.(); unwait = undefined
      release()
      // A lost debugger does NOT get a `closed` event: the core terminal writes one "[reason，重新打开…]" line for
      // every `closed` and reopens the stream, which would repeat that line in a loop. It gets one status line as
      // output instead, and the stream stays open (pings only) until 「重开调试」 clears the stop (see waitStopped).
      if (why !== undefined) emit('closed', why)
      end()
    }
    signal.addEventListener('abort', () => settle(), { once: true })
    /** Wait (without ending or reconnecting) for 「重开调试」 to clear the stop: one status line, then silence. */
    const waitStopped = (state: LostState, made?: Shell | null) => {
      notice(lostNotice(state))
      if (waiting || finished) return
      waiting = true
      release()
      unwait = onResume(() => {
        unwait = undefined
        if (finished) return
        const still = stopped()
        if (still) { waiting = false; waitStopped(still); return }
        waiting = false
        clearTimeout(timer); timer = undefined
        if (!attached()) { notice('调试器已拔下'); settle(); return }
        void takeScreen(false)
      })
    }
    /** The one end of a stopped debugger: mark it lost (no more automatic reconnects) and say why, once. */
    const finishLost = (state: LostState, made?: Shell | null) => {
      stopLost(state)
      if (made) { made.lost = true; made.fatal = true; made.lostReason = state.reason; if (state.advice) made.advice = state.advice }
      waitStopped(state, made)
    }
    /** Take the screen again after it dropped, within the budget; every failure is one step of the same budget. */
    const takeScreen = async (reconnect: boolean) => {
      if (finished || signal.aborted) return
      const halt = stopped()
      if (halt) { finishLost(halt, watching); return }
      if (!attached()) { notice('调试器已拔下'); settle(); return }
      try {
        await ensureSession(host)
        if (finished || signal.aborted) return
        const made = await pick(host, rows, cols)
        if (finished || signal.aborted) return
        watch(made)
        if (!reconnect) emit('ready', { debugger: host.id, board })
        await replay()
      } catch (error) {
        if (finished || signal.aborted) return
        const why = error instanceof Error ? error.message : String(error)
        const policy = reconnectOf(host)
        const used = reconnects.get(host.id) ?? 0
        const next = nextReconnect(used, policy)
        const stopState = stopped()
        if (stopState) { finishLost(stopState); return }
        if (!next.retry) { finishLost(reconnectStopped(used, why)); return }
        reconnects.set(host.id, next.attempt)
        notice(`${why}，正在重连（第 ${next.attempt}/${policy.attempts} 次）…`)
        timer = setTimeout(() => { void takeScreen(true) }, next.delayMs)
      }
    }
    /**
     * The screen this page was watching ended on the host (a host reboot, the shell exiting, a gdb that died). Decide
     * once: deliberate end / detach -> close; fatal error or examination failure -> stop at once (lost); a restart by
     * 「重开调试」 -> wait for it; otherwise bounded backoff reconnect, and when its budget is spent, stop and mark lost.
     */
    const gone = (why: string) => {
      if (finished || waiting) return
      const made = watching
      // The debugger was detached from its board: there is no session to come back to, and opening one would
      // be a gdb on a probe nobody is attached to. The page is told it ended and offers the debugger again.
      if (!attached() || why === '调试器已拔下' || (made?.detaching && !made.restarting)) {
        notice(why)
        settle()
        return
      }
      const stopState = stopped()
      if (stopState) { waitStopped(stopState, made); return }
      if (made?.restarting) {
        // The screen was killed by 「重开调试」; the restart is awaited by `ensureSession`, then the new screen is taken.
        // No reconnect budget is spent on a person's reset, and nothing is printed per retry.
        release()
        notice('正在重开调试，完成后自动接上…')
        timer = setTimeout(() => { void takeScreen(true) }, 300)
        return
      }
      // Fatal communication error / lost target (DM busy, E0E, dmstatus, dtmcs, LIBUSB, Target disconnected) or an
      // OpenOCD examination failure: never reconnect. Stop, mark lost, one line with the advice.
      if (made?.lost || made?.fatal) {
        finishLost({ reason: made.lostReason ?? '目标已断开', advice: made.advice }, made)
        return
      }
      const policy = reconnectOf(host)
      const used = reconnects.get(host.id) ?? 0
      const next = nextReconnect(used, policy)
      release()
      if (!next.retry) { finishLost(reconnectStopped(used, why), made); return }
      reconnects.set(host.id, next.attempt)
      notice(`${why}，正在重连（第 ${next.attempt}/${policy.attempts} 次）…`)
      timer = setTimeout(() => { void takeScreen(true) }, next.delayMs)
    }
    ping = setInterval(() => { if (!finished) emit('ping', Date.now()) }, 20_000)
    // A debugger whose reconnects were stopped stays stopped: one status, then wait silently for 「重开调试」. The
    // stream stays open with pings so the page's terminal does not reconnect in a loop while it waits.
    const halt = stopped()
    if (halt) { waitStopped(halt); return }
    await takeScreen(false)
    if (signal.aborted) settle()
  })
}
