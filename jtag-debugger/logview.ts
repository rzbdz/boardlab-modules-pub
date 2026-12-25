/**
 * OpenOCD's own log on the board host, as the page and the status export read it: the tail the page has not seen yet
 * (`logTail`), the polling watcher bound to a gdb screen (`watchLog`), and the configured path (`logFile`). Read-only —
 * nothing is typed into it, so no pty or tmux is involved; a restart of OpenOCD (a shorter file, or one starting over)
 * replays it from the top and says so. Nothing here holds module state.
 */
import { quote, sshRun } from './shell.ts'
import { openocdLogPath } from './openocd.ts'
import type { HostSetting } from './settings.ts'

/** Where OpenOCD's log is: `openocdLog`, or the same persistent default a restart uses. */
export const logFile = (host: HostSetting) => host.openocdLog || openocdLogPath(host)

/** Lines appended to the log since `last` bytes; `reset` says the file shrank and was read from the top again. */
export async function logTail(host: HostSetting, last: number): Promise<{ size: number, text: string, reset: boolean }> {
  const path = openocdLogPath(host)
  const file = path.startsWith('~/') ? `"$HOME"/${quote(path.slice(2))}` : quote(path)
  const size = Number((await sshRun(host, `stat -c %s ${file} 2>/dev/null || echo 0`, 8000).catch(() => '0')).trim()) || 0
  const from = size < last ? 0 : last
  const text = size > from ? await sshRun(host, `tail -c +${from + 1} ${file} 2>/dev/null || true`, 15_000).catch(() => '') : ''
  return { size, text, reset: from === 0 && last > 0 }
}

/**
 * Watch a host's OpenOCD log file for new text, polling it (no ssh held open). Returns a stop function, a `bind` to
 * tie it to the gdb screen that started it (it stops polling once that screen is gone), and a stop. Used where the gdb
 * screen cannot say what happened (a `lost` session whose target was unexamined). The caller stops it when the session
 * ends (`stopLog`), so it never polls for a dead screen.
 */
export function watchLog(host: HostSetting, onText: (text: string) => void) {
  let seen = -1
  let stopped = false
  let timer: NodeJS.Timeout | undefined
  let isActive: () => boolean = () => true
  const poll = async () => {
    if (stopped || !isActive()) return
    try {
      if (seen < 0) {
        seen = (await logTail(host, 0)).size
      } else {
        const next = await logTail(host, seen)
        seen = next.size
        if (next.text) onText(next.text)
      }
    } catch { /* the next tick tries again */ }
    if (!stopped && isActive()) timer = setTimeout(poll, 1500)
  }
  const handle = {
    bind: (active: () => boolean) => { isActive = active },
    stop: () => { stopped = true; if (timer) clearTimeout(timer) },
  }
  void poll()
  return handle
}
