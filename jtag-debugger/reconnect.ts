/**
 * How the module reacts when a debugger's shell (its gdb screen) drops or reports a fatal communication error: a small
 * bounded number of reconnects with exponential backoff, then stop and wait for the person to run 「重开调试」. Nothing
 * here loops for ever and nothing here prints a notice per retry — a dropped screen says it once and a stopped one says
 * why once. Pure (no node imports) so the policy is tested on its own.
 */

export interface LostState {
  /** Why the debugger is lost, in the tool's own words (a gdb line, OpenOCD's `not examined`, …). */
  reason: string
  /** What the person should do (`请断电重上电…`, `点「重开调试」…`). */
  advice?: string
}

export interface ReconnectPolicy {
  /** Reconnect attempts after an unexpected drop; once used up the shell stays lost until 「重开调试」. */
  attempts: number
  /** First reconnect delay in milliseconds; doubles each attempt (capped at MAX_RECONNECT_DELAY_MS). */
  baseMs: number
  /** A reattached screen that stays up this long resets the reconnect budget. */
  stableMs: number
}

export const RECONNECT: ReconnectPolicy = { attempts: 3, baseMs: 500, stableMs: 30_000 }
export const MAX_RECONNECT_DELAY_MS = 5_000

/** Advice shown when the automatic reconnects gave up: the module stops and waits for a person's reset. */
export const RECONNECT_STOPPED_ADVICE =
  '已停止自动重连，不会再重试。检查探针、OpenOCD 和板子电源后点「重开调试」；若日志里有 DM busy / E0E / LIBUSB 等通信错误，请断电重上电'

/** The next reconnect attempt for `attempts` already used, or `{ retry: false }` when the budget is spent. */
export function nextReconnect(attempts: number, policy: ReconnectPolicy = RECONNECT): { retry: boolean; attempt: number; delayMs: number } {
  const used = Math.max(0, Math.floor(Number(attempts) || 0))
  const attempt = used + 1
  if (attempt > Math.max(0, policy.attempts)) return { retry: false, attempt: used, delayMs: 0 }
  const delayMs = Math.min(Math.max(1, policy.baseMs) * 2 ** (attempt - 1), MAX_RECONNECT_DELAY_MS)
  return { retry: true, attempt, delayMs }
}

/** The one status line a lost screen gets: what happened and what to do about it. */
export function lostNotice(state: LostState): string {
  return `已断开：${state.reason}${state.advice ? `；${state.advice}` : '；请点「重开调试」'}`
}

/** The state a debugger is left in when its automatic reconnects ran out. */
export function reconnectStopped(attempts: number, detail?: string): LostState {
  const why = detail && detail !== 'gdb 会话断了' && detail !== 'gdb 会话断开了' ? `（${detail}）` : ''
  return {
    reason: `gdb 会话连续断开 ${attempts} 次，已停止自动重连${why}`,
    advice: RECONNECT_STOPPED_ADVICE,
  }
}
