/**
 * `detach` (拔下) of one debugger: its record and gdb screen, then the whole chain released through `cleanupDebugger`
 * (tmux, gdb/relay, OpenOCD on its ports, control master) — reported as what was killed and what is still held.
 * Even with no attachment, the chain is cleaned: a probe left held by a manual OpenOCD is exactly what detach means
 * to release. Extracted from `index.ts` so the entry stays within the market's file size.
 */
import { BoardError, isHuman } from 'boardlab'
import type { HostSetting } from './settings.ts'
import { cleanupDebugger, cleanupReportLine, type CleanupReport } from './cleanup.ts'

/** Where a debugger is strapped right now. */
export interface DetachAttachment {
  debuggerId: string
  board: string
  holder: string
  since: string
}

export interface DetachDeps {
  find: (id: string) => HostSetting
  attachmentOf: (id: string) => DetachAttachment | null
  deleteAttachment: (id: string) => void
  authorize: (attachment: DetachAttachment, caller: { holder: string }) => void
  /** Drop the screen being watched (marked deliberate) and clear stop/cache, so a later attach starts fresh. */
  forget: (host: HostSetting) => void
  record: (attachment: DetachAttachment, detail: string, ok: boolean) => void
  changed: (board: string) => void
  stopTimeoutMs: number
  pollMs: number
}

/** `POST /api/jtag/detach` (body: {debugger}) and `boardlab jtag detach`. */
export async function detachOf(debuggerId: string, caller: { holder: string }, deps: DetachDeps): Promise<{ detached: DetachAttachment | null, cleanup: CleanupReport }> {
  const host = deps.find(debuggerId)
  const attachment = deps.attachmentOf(debuggerId)
  if (attachment) {
    // A person at the bench may pull it (the probe is theirs to move); an agent only if it marked the wiring or holds
    // the board's lock.
    deps.authorize(attachment, caller)
  }
  deps.forget(host)
  let cleanup: CleanupReport
  try { cleanup = await cleanupDebugger(host, { mode: 'detach', stopTimeoutMs: deps.stopTimeoutMs, pollMs: deps.pollMs }) }
  catch (error) { cleanup = { killed: [], stopped: [], occupied: [], clients: 0, failures: [`清理失败：${(error as Error).message}`], openocd: false, ok: false } }
  if (attachment) {
    deps.deleteAttachment(debuggerId)
    deps.record(attachment, `${debuggerId}；${cleanupReportLine(cleanup)}`, cleanup.ok)
    deps.changed(attachment.board)
  }
  return { detached: attachment, cleanup }
}

/** The lock check for a detach: a person may always; an agent only if it attached or holds the board's lock. */
export const detachAuthorizer = (heldOf: (board: string) => { holder: string } | null) =>
  (attachment: DetachAttachment, caller: { holder: string }) => {
    const held = heldOf(attachment.board)
    if (!isHuman(caller.holder) && caller.holder !== attachment.holder && caller.holder !== held?.holder) {
      throw new BoardError('locked', `${attachment.debuggerId} 是 ${attachment.holder} 接上的（${attachment.board}）：要拔下，先拿到这块板子的锁`)
    }
  }

/**
 * At module setup: a wiring record whose board is gone goes back to idle and its chain is released through the same
 * cleanup as a detach (the probe must not stay held by a session or OpenOCD nobody is attached to). Each cleanup runs
 * in the background; `track` keeps it so the module's service waits for it before boardd shuts down.
 */
export function reapGoneBoards(input: {
  hosts: HostSetting[]
  attachments: DetachAttachment[]
  present: Set<string>
  deleteAttachment: (id: string) => void
  /** Mark the attachment's debugger idle: drop its screen, clear stop/cache, wake waiting streams. */
  forget: (host: HostSetting) => void
  stopTimeoutMs: number
  pollMs: number
  log: (line: string) => void
  track: (task: Promise<unknown>) => void
}): void {
  for (const attachment of input.attachments) {
    if (input.present.has(attachment.board)) continue
    const host = input.hosts.find(item => item.id === attachment.debuggerId)
    input.deleteAttachment(attachment.debuggerId)
    if (!host) continue
    input.forget(host)
    const task = cleanupDebugger(host, { mode: 'detach', stopTimeoutMs: input.stopTimeoutMs, pollMs: input.pollMs })
      .then(report => input.log(`jtag-debugger：${host.id} 接的板子 ${attachment.board} 不在了，已拔下：${cleanupReportLine(report)}`))
      .catch(() => {})
    input.track(task)
  }
}
