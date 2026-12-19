/**
 * What OpenOCD's log says about a debugger that will not come up, and what a person at the bench should do about it.
 *
 * Most of these lines are **not** a configuration problem: the board is unpowered or was reset while the probe was
 * attached, the Debug Module is stuck busy, the J-Link dropped off USB, or the board's bring-up order was wrong. Retrying
 * `examine` / `halt` / `resume` / `interrupt` only makes the DM worse (feedback #126): the one reliable recovery is to
 * stop OpenOCD, let the operator power-cycle the board (replug the probe if needed), wait for the serial to reach the
 * target stage, and only then start OpenOCD again. This file is pure (no node imports) so the CLI can name the same
 * advice without pulling in the ssh/child_process side.
 */

export interface CommDiagnosis {
  /** A fatal communication / state error: stop at once, do not retry, ask for a power cycle. */
  fatal: boolean
  /** Short machine kind (`probe`, `dm-busy`, `dm`, `examine`, `timeout`, `gdb-client`, `config`). */
  kind?: string
  /** What the person should do, in the tool's words. */
  advice?: string
  /** The log line / phrase that identified it. */
  reason?: string
}

export const POWER_CYCLE_ADVICE =
  '请断电重上电（必要时重新插 JTAG 线）：先给板子上电、等串口进入目标阶段（如 BROM 的 ROM: usb download handler 或 Linux shell）后再启动 OpenOCD；不要反复重试或 halt/resume'

/** OpenOCD's words for a communication / DM / probe failure that retrying cannot fix (feedback #126 §5). */
export const FATAL_COMM = new RegExp([
  'LIBUSB_ERROR_NO_DEVICE', 'Failed to send data to device',
  'abstractcs=0x[0-9a-f]+', 'waiting for busy to go low',
  'OpenOCD only supports Debug Module version', 'dmstatus=0x0\\b',
  'dtmcs\\.version changed', 'Could not read dtmcontrol', 'Polling failed, trying to reexamine',
  'DM didn\'t acknowledge reset', 'Unexpected read/write of s1', 'riscv_reg_get',
  'Assertion .* failed', 'Failed to read memory', 'no more connections allowed',
  'waiting for sbbusy to go low', 'Timed out after \\d+(\\.\\d+)? ?s',
  'Examination failed', 'not examined', 'E0E',
].join('|'), 'i')

/** `DM busy` / `sbbusy` / read timeout are the ones that leave the DM unusable until a power cycle. */
const DM_BUSY = /abstractcs=0x|waiting for busy to go low|Unexpected read\/write of s1|riscv_reg_get|Assertion .* failed|Failed to read memory|E0E|no more connections allowed/i
const PROBE = /LIBUSB_ERROR_NO_DEVICE|Failed to send data to device|tap-disabled/i
const DM_STATE = /OpenOCD only supports Debug Module version|dmstatus=0x0\b|dtmcs|dtmcontrol/i
const TIMEOUT = /waiting for sbbusy to go low|Timed out after \d+(\.\d+)? ?s/i
const EXAM = /Examination failed|not examined|DM didn't acknowledge reset|Polling failed, trying to reexamine/i

/**
 * Classify an OpenOCD log tail (or a gdb reply): whether it is the fatal communication kind, and the advice to show.
 * A configuration error (`Can't find …cfg`, `invalid command name`) is not a power-cycle case and is left alone.
 */
export function diagnoseLog(text: string): CommDiagnosis {
  if (!text) return { fatal: false }
  if (/Can't find|invalid command name|syntax error|Unknown command/i.test(text) && !FATAL_COMM.test(text)) {
    return { fatal: true, kind: 'config', reason: firstMatch(text, /Can't find|invalid command name|syntax error|Unknown command/i), advice: 'OpenOCD 配置有误（检查 -f 配置和 hosts 的 cores/openocdSets）；修正配置后再重开，不需要断电' }
  }
  const line = text.split('\n').map(part => part.trim()).find(part => FATAL_COMM.test(part))
  if (!line) return { fatal: false }
  const reason = line.replace(/^\s*(Error|Warn|Info)\s*:\s*/i, '')
  if (PROBE.test(text)) {
    return { fatal: true, kind: 'probe', reason, advice: `探针 USB 掉线或复位中（LIBUSB_ERROR_NO_DEVICE / tap-disabled）。${POWER_CYCLE_ADVICE}；必要时重新插紧 J-Link` }
  }
  if (DM_BUSY.test(text)) {
    const gdbClient = /no more connections allowed/i.test(text)
    return {
      fatal: true, kind: gdbClient ? 'gdb-client' : 'dm-busy', reason,
      advice: gdbClient
        ? `OpenOCD 的唯一 GDB 连接被残留 gdb 占用（no more connections allowed）。已清理旧 gdb/tmux 后可重开；若仍失败，${POWER_CYCLE_ADVICE}`
        : `Debug Module 卡在 busy / 内存访问走错通道（DM busy / sbbusy / progbuf 卡死）；继续 retry、halt、resume 只会更糟。${POWER_CYCLE_ADVICE}。gdb 里改走 sysbus：monitor riscv virt2phys_mode off 和 monitor riscv set_mem_access sysbus`,
    }
  }
  if (DM_STATE.test(text)) {
    return { fatal: true, kind: 'dm', reason, advice: `DM/JTAG 状态异常（dmstatus/dtcmcs 读不到或版本不对，多是上电时序或复位中接了 JTAG）。${POWER_CYCLE_ADVICE}` }
  }
  if (TIMEOUT.test(text)) {
    return { fatal: true, kind: 'timeout', reason, advice: `访问超时（busy/sbbusy 5s）：停止这次操作，不要继续重试或大范围 dump；${POWER_CYCLE_ADVICE}` }
  }
  if (EXAM.test(text)) {
    return { fatal: true, kind: 'examine', reason, advice: `目标没有通过 examination（板子可能没上电/复位中，或上电后才接 JTAG）。${POWER_CYCLE_ADVICE}` }
  }
  return { fatal: true, kind: 'comm', reason, advice: `JTAG 通信异常：${reason}。${POWER_CYCLE_ADVICE}` }
}

function firstMatch(text: string, pattern: RegExp): string {
  return text.split('\n').map(part => part.trim()).find(part => pattern.test(part)) ?? ''
}

/** A gdb reply / pane showing a failed memory access or a dead target: the caller should stop, not retry. */
export function diagnoseGdbOutput(text: string): CommDiagnosis {
  if (!text) return { fatal: false }
  if (!FATAL_COMM.test(text) && !/Remote communication error|Target disconnected|Remote connection closed/i.test(text)) return { fatal: false }
  if (/Remote communication error|Target disconnected|Remote connection closed/i.test(text)) {
    return { fatal: true, kind: 'gdb-lost', reason: firstMatch(text, /Remote communication error|Target disconnected|Remote connection closed/i), advice: 'gdb 与目标的连接已断开：停止发送命令，点「重开调试」（会杀掉旧 gdb/tmux 并重建 OpenOCD 与 gdb）' }
  }
  return diagnoseLog(text)
}
