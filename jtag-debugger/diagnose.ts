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

/** One row of the error quick-reference: what a log pattern means and what a person at the bench should do. */
export interface ErrorSheetEntry {
  id: string
  pattern: RegExp
  title: string
  meaning: string
  advice: string
  /** Benign noise: matches on the log but needs no action (e.g. gdb's half-word read `unsupported access size`). */
  benign?: boolean
}

/**
 * The error quick-reference (#129): OpenOCD / gdb log patterns → plain words and advice. Kept beside `diagnoseLog` so
 * the CLI (`jtag status`), the page, the dump failure summary and `docs/jtag.md` all name the same causes.
 */
export const ERROR_SHEET: ErrorSheetEntry[] = [
  {
    id: 'missing-cfg', pattern: /Can't find|No such file or directory|invalid command name|syntax error|Unknown command/i,
    title: '配置缺失 / 配置语法错',
    meaning: 'OpenOCD 启动命令里的 -f 配置不存在（常见于 /tmp 被清），或配置里有不认识的命令。',
    advice: '检查并修正 -f 配置（放持久目录如 /opt/jtag/run/，或用 openocdConfig 由模块生成）后重开；不需要断电重上电。',
  },
  {
    id: 'probe', pattern: /LIBUSB_ERROR_NO_DEVICE|Failed to send data to device|tap-disabled/i,
    title: '探针掉线（USB / 复位中）',
    meaning: 'J-Link 等探针从 USB 掉了，或板子断电/复位时探针被禁用，OpenOCD 把所有目标标成 tap-disabled。',
    advice: `重新插紧探针并给板子上电，等串口到目标阶段后再重开。${POWER_CYCLE_ADVICE}`,
  },
  {
    id: 'progbuf', pattern: /Unexpected read\/write of s1|progbuf=failed/i,
    title: '内存访问走了 program buffer（progbuf）',
    meaning: '通过 DM 的 program buffer 写外设寄存器/MMIO 容易让 Debug Module 卡 busy（progbuf=failed）。',
    advice: 'gdb 里改用物理地址 + sysbus：monitor riscv virt2phys_mode off 和 monitor riscv set_mem_access sysbus（本模块 physical/firmware 场景默认就是这个）；已卡住时断电重上电。',
  },
  {
    id: 'dm-busy', pattern: /abstractcs=0x|waiting for busy to go low|riscv_reg_get|Assertion .* failed|Failed to read memory|E0E/i,
    title: 'Debug Module 卡在 busy',
    meaning: 'DM 的 abstract 命令没有完成（abstractcs busy / riscv_reg_get 断言 / gdb E0E）；继续 halt/resume/retry 只会更糟。',
    advice: `停止重试、halt、resume 与大范围 dump；${POWER_CYCLE_ADVICE}。恢复后用 sysbus+virt2phys off 访问外设寄存器。`,
  },
  {
    id: 'gdb-client', pattern: /no more connections allowed/i,
    title: 'GDB 连接被残留 gdb 占用',
    meaning: 'OpenOCD 只允许一个 gdb/RSP 客户端；旧的 gdb 或 ssh relay 还占着 GDB 端口或 RSP 会话。',
    advice: 'boardlab jtag reset（或 detach 后再 attach）会清掉旧 gdb/tmux/relay 并重开；仍失败再断电重上电。',
  },
  {
    id: 'dm-state', pattern: /dmstatus=0x0\b|OpenOCD only supports Debug Module version|dtmcs\.version changed|Could not read dtmcontrol|dtmcontrol/i,
    title: 'DM/JTAG 状态异常（上电时序）',
    meaning: 'dmstatus=0x0、dmcontrol 读不到或 dtmcs 版本乱跳：通常是板子没上电/正在复位时就连了 JTAG，或复位中接了探针。',
    advice: `先给板子上电、等串口进入目标阶段再启动 OpenOCD。${POWER_CYCLE_ADVICE}`,
  },
  {
    id: 'examine', pattern: /Examination failed|not examined|Polling failed, trying to reexamine|DM didn't acknowledge reset/i,
    title: '目标没有通过 examination',
    meaning: 'OpenOCD 认不到 hart：板子没上电/刚复位/串口还没到目标阶段，或配置建了太多不在线的核（15×unavailable）。',
    advice: `先上电并等串口到目标阶段；单核板把拓扑配成 cores: "1x1"（如 k3-brom-1x1）再重开。${POWER_CYCLE_ADVICE}`,
  },
  {
    id: 'timeout', pattern: /Timed out after \d+(\.\d+)? ?s|waiting for sbbusy to go low|sbbusy/i,
    title: '访问超时（sbbusy / 5s 命令超时）',
    meaning: 'sysbus 读某些外设页每 4 字节卡满 5 秒（waiting for sbbusy to go low），或 deep sleep 时 DMI 慢。',
    advice: '按区间分段 dump 并停止继续重试；用 --timeout <秒> 或 monitor riscv set_command_timeout_sec 调大命令超时；已卡在 busy 就断电重上电。',
  },
  {
    id: 'slow-dmi', pattern: /DMI operation didn't complete|DMI operation[^\n]*time(?:d)? ?out|DMI[^\n]*slow/i,
    title: '慢 DMI（deep sleep）',
    meaning: '目标在深睡/慢时钟时 DMI 操作来不及在默认 5 秒内完成。',
    advice: '把 riscv set_command_timeout_sec 调大（--timeout 30，或 profile 里的 timeoutSec）；启动时本模块会自动放宽一次并重试。',
  },
  {
    id: 'gdb-lost', pattern: /Remote communication error|Target disconnected|Remote connection closed/i,
    title: 'gdb 与目标断开',
    meaning: '板子复位或 OpenOCD 重启后，旧 gdb 的 RSP 连接失效。',
    advice: 'boardlab jtag reset <debugger>（或页面「重开调试」）会杀掉旧 gdb/tmux、重开 OpenOCD 并验证 gdb 连上。',
  },
  {
    id: 'benign-access-size', pattern: /unsupported access size/i, benign: true,
    title: '良性噪声：unsupported access size',
    meaning: 'gdb 连接时会读 0x0–0x62 附近的半字，sysbus 不支持半字/字节访问；不影响 32 位读写。',
    advice: '忽略即可，不需要处理。',
  },
]

/** The quick-reference rows whose pattern appears in `text` (each id once, in table order). */
export function matchErrors(text: string): ErrorSheetEntry[] {
  if (!text) return []
  return ERROR_SHEET.filter(entry => entry.pattern.test(text))
}

/** A log line that is benign (nothing to fix): `unsupported access size` and the like. */
export const isBenignLine = (line: string) => /unsupported access size/i.test(line)

/** Drop benign lines from a log / TCL reply, so only real errors and data remain. */
export function filterBenignLines(text: string): string {
  return text.split('\n').filter(line => !isBenignLine(line)).join('\n')
}

/** Lines in a log / reply that are real errors (benign noise removed): `Error: …`, failed examination, DM busy, timeouts. */
export function logErrors(text: string): string[] {
  const lineError = /^\s*Error\s*:|\bError:|Examination failed|not examined|Could not read dtmcontrol|abstractcs=|dmstatus=0x0|dtmcs\.version|LIBUSB_ERROR_NO_DEVICE|Timed out|waiting for sbbusy|Failed to read memory|E0E|riscv_reg_get|Assertion .* failed|no more connections allowed|DMI operation/i
  return text.split('\n').map(line => line.trim()).filter(line => line && !isBenignLine(line) && lineError.test(line))
}

/**
 * A slow-DMI timeout (deep sleep / slow clock) that a larger `riscv set_command_timeout_sec` can cure — as opposed to a
 * Debug Module stuck busy (`sbbusy` / `abstractcs` / progbuf / E0E), which needs a power cycle and must fail fast.
 */
export function isSlowDmi(text: string): boolean {
  if (!text) return false
  if (/abstractcs=0x|waiting for busy to go low|sbbusy|Unexpected read\/write of s1|progbuf=failed|riscv_reg_get|Assertion .* failed|Failed to read memory|no more connections allowed|E0E|LIBUSB_ERROR_NO_DEVICE|dmstatus=0x0/i.test(text)) return false
  return /DMI operation didn't complete|DMI operation[^\n]*time(?:d)? ?out|Timed out after \d+(\.\d+)? ?s|DMI[^\n]*slow/i.test(text)
}

export interface DiagnosisSummary {
  fatal: boolean
  kind?: string
  reason?: string
  advice?: string
  matched: Array<{ id: string, title: string, meaning: string, advice: string, benign?: boolean }>
  healthy: boolean
}

/** The diagnosis summary `jtag status` / the page shows: log classification + quick-reference rows that matched. */
export function diagnoseSummary(text: string, extraReason?: string | null): DiagnosisSummary {
  const all = [text, extraReason ?? ''].filter(Boolean).join('\n')
  const diag = diagnoseLog(all)
  const matched = matchErrors(all).map(entry => ({ id: entry.id, title: entry.title, meaning: entry.meaning, advice: entry.advice, ...(entry.benign ? { benign: true } : {}) }))
  const real = matched.filter(entry => !entry.benign)
  return {
    fatal: diag.fatal,
    ...(diag.kind ? { kind: diag.kind } : {}),
    ...(diag.reason ? { reason: diag.reason } : {}),
    ...(diag.advice ? { advice: diag.advice } : {}),
    matched,
    healthy: !diag.fatal && real.length === 0,
  }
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
