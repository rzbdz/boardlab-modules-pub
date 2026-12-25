/**
 * The module's operations beyond attach/detach/reset: status and diagnosis summary, scenario/profile overrides with a
 * probe verification, the halt release (`jtag continue`, feedback #132/#134), segmented dump, named snapshots, export
 * (txt / zip) and compare, and the log exports. Kept out of `index.ts` so the entry stays within the market's file
 * limit and each piece is testable against a fake host.
 */
import { BoardError } from 'boardlab'
import type { HostSetting } from './settings.ts'
import type { Snapshot } from './shell.ts'
import { SESSION, TMUX_DIR, quote, sendKeys, shellHost, shellRun, sshRun, stripAnsi, tcl } from './shell.ts'
import { diagnoseGdbOutput, diagnoseLog, openocdLogTail, summarizeLog, waitForRunning, allRunning, runStateOf } from './openocd.ts'
import type { BringupTimings } from './openocd.ts'
import {
  BUILTIN_PROFILES, HALTED_HINT, applyOverride, describeSettings, hasOverrideSettings, normalizeOverride, scenarioOf,
  targetStateOf, type HostOverride, type Profile,
} from './profiles.ts'
import { diagnoseSummary, filterBenignLines, isBenignLine, logErrors, type DiagnosisSummary } from './diagnose.ts'
import {
  compareSnapshots, dumpFromText, dumpWords, dumpZipEntries, makeZip, parseAddress, parseWords, segmentedDump,
  snapshotText, type DumpResult,
} from './dump.ts'
import {
  clearOverride, deleteProfile, deleteSnapshot, listSnapshots, readOverride, readProfiles, readSnapshotByName,
  saveProfile, saveSnapshot, snapshotNameOk, writeOverride, type DbLike, type StoredSnapshot,
} from './store.ts'
import { DEFAULT_DUMP_WIDTH, DEFAULT_SEGMENT_BYTES, MAX_DUMP_BYTES } from './dump.ts'

export interface OpsDeps {
  db: DbLike
  /** The effective host (override applied) for a debugger id. */
  find: (id: string) => HostSetting
  /** The raw host from boardd.json (settings/override show both). */
  rawFind: (id: string) => HostSetting
  timingsOf: (host: HostSetting) => BringupTimings
  /** The board the debugger is attached to now, or null. */
  attachedBoard: (id: string) => string | null
  /** Check the caller may act on the core (agent needs the board's lock). */
  acting: (host: HostSetting, caller: { holder: string }, token?: unknown) => unknown
  /** A fresh TCL snapshot for the host (registers only when safe). */
  readSnapshotNow: (host: HostSetting) => Promise<Snapshot>
  /** Send one gdb command through the shared tmux session and read its reply. */
  command: (host: HostSetting, text: string, timeoutMs?: number) => Promise<string>
  /** Make sure the host's gdb tmux session exists. */
  ensureSession: (host: HostSetting) => Promise<void>
  /** The current gdb screen text (capture-pane), for the gdb log export and failure notes. */
  gdbScreen: (host: HostSetting) => Promise<string>
  /** A gdb screen is open for this host (a page watching, or a tmux session). */
  gdbAlive: (host: HostSetting) => Promise<boolean>
  /** Refuse when the debugger is stopped (lost) with its reason. */
  stoppedError: (host: HostSetting) => BoardError | null
  /** Record an audited action for the attached board. */
  record: (host: HostSetting, kind: string, line: string, ok: boolean) => void
  /** Restart OpenOCD + gdb (verified bring-up), used by attach/verify and scenario switching when attached. */
  reset: (host: HostSetting, options?: { running?: boolean }) => Promise<Record<string, unknown>>
}

const textOf = (value: unknown) => typeof value === 'string' ? value : ''

/** The effective override of a debugger stored in the module database. */
export const overrideOf = (db: DbLike, id: string): HostOverride | undefined => readOverride(db, id)
export const effectiveHost = (host: HostSetting, db: DbLike): HostSetting => applyOverride(host, readOverride(db, host.id))

/** OpenOCD's log tail on the board host (last `lines` lines), empty when absent. */
export async function logTextOf(host: HostSetting, lines = 80): Promise<string> {
  return openocdLogTail(host, lines).catch(() => '')
}

export interface StatusAnswer {
  id: string
  title: string
  ssh: string
  shellOn: string
  state: 'attached' | 'idle'
  board: string | null
  holder: string | null
  gdb: string
  /** `running` / `halted` / `unknown` / `none`, from the target table. */
  targetState: 'running' | 'halted' | 'unknown' | 'none'
  /** Shown when attached and the target is halted: serial and `boardlab boot` need a continue first. */
  hint: string | null
  settings: ReturnType<typeof describeSettings>
  targets: Array<{ name: string, state: string }>
  registers: Array<{ label: string, value: string }>
  diagnosis: DiagnosisSummary
  logTail: string
  profiles: Profile[]
}

/**
 * `jtag status` / `GET /api/jtag/status` (#128/#129): the current mode and the actual OpenOCD/gdb settings, the targets,
 * whether gdb is live, and the diagnostic summary from the OpenOCD log (quick-reference matches included).
 */
export async function statusOf(deps: OpsDeps, id: string, extra: { gdb: string, state: 'attached' | 'idle', board: string | null, holder: string | null }): Promise<StatusAnswer> {
  const host = deps.find(id)
  const raw = deps.rawFind(id)
  const override = overrideOf(deps.db, id)
  const snap = await deps.readSnapshotNow(host).catch((): Snapshot => ({ host: id, reachable: false, reason: '读取失败', targets: [], halts: 0, registers: [], at: new Date().toISOString() }))
  const tail = await logTextOf(host, 80)
  const lost = [snap.lostReason ?? '', snap.advice ?? ''].filter(Boolean).join('\n')
  const diagnosis = diagnoseSummary(`${tail}\n${lost}`, snap.examined === false ? `${snap.lostReason ?? 'Examination failed'}` : '')
  if (!diagnosis.healthy) {
    const first = diagnosis.matched.find(entry => !entry.benign)
    if (first && !diagnosis.advice) diagnosis.advice = first.advice
    if (!diagnosis.reason && snap.lostReason) diagnosis.reason = snap.lostReason
  }
  const targetState = targetStateOf(snap.targets)
  const attached = extra.state === 'attached'
  return {
    id, title: host.title ?? raw.title ?? id, ssh: host.ssh, shellOn: shellHost(host),
    state: extra.state, board: extra.board, holder: extra.holder, gdb: extra.gdb,
    targetState,
    hint: attached && targetState === 'halted' ? HALTED_HINT(id) : null,
    settings: describeSettings(host, override),
    targets: snap.targets, registers: snap.registers,
    diagnosis, logTail: tail, profiles: readProfiles(deps.db, BUILTIN_PROFILES),
  }
}

export interface ProbeVerification {
  ok: boolean
  /** PC read from a halted target (the known register probe), when available. */
  pc: string | null
  target: string | null
  targets: Array<{ name: string, state: string }>
  state: 'running' | 'halted' | 'unknown' | 'none'
  /** Real error lines in OpenOCD's log (benign noise filtered). */
  logErrors: string[]
  filteredBenign: number
  note: string
}

/**
 * A probe verification after a scenario/setting switch (#128/#129): read a known register (PC) from an examined target
 * and check OpenOCD's log has no real errors (benign `unsupported access size` noise is filtered). The halted case is
 * the normal one after attach/reset (gdb attach halts the target), so PC is read with TCL `reg pc` for a halted hart
 * without stopping a running one.
 */
export async function verifyProbe(deps: Pick<OpsDeps, 'find' | 'readSnapshotNow'>, host: HostSetting): Promise<ProbeVerification> {
  let targets: Array<{ name: string, state: string }> = []
  let pc: string | null = null
  let target: string | null = null
  try { targets = (await deps.readSnapshotNow(host)).targets } catch { targets = [] }
  const state = targetStateOf(targets)
  const usable = targets.filter(item => /^(halted|running|debug)$/i.test(item.state))
  const halted = usable.find(item => /^halted$/i.test(item.state))
  if (halted) {
    target = halted.name
    try {
      const reply = await tcl(host, `targets ${halted.name}\nreg pc`)
      const found = /(0x[0-9a-f]+)/i.exec(filterBenignLines(reply))
      if (found) pc = found[1]!.toLowerCase()
    } catch { /* the log/state below says why */ }
  }
  const tail = await logTextOf(host, 60)
  const errors = logErrors(tail)
  const benign = tail.split('\n').filter(isBenignLine).length
  if (!usable.length) {
    const diag = diagnoseLog(tail)
    return {
      ok: false, pc: null, target: null, targets, state, logErrors: errors, filteredBenign: benign,
      note: `探针验证失败：目标没有通过 examination（${diag.reason ?? summarizeLog(tail) ?? '没有可用目标'}）${diag.advice ? `；${diag.advice}` : ''}`,
    }
  }
  if (!pc && target) {
    return { ok: false, pc, target, targets, state, logErrors: errors, filteredBenign: benign, note: `探针验证失败：读不到 ${target} 的 PC（OpenOCD 日志：${summarizeLog(tail) || '无'}）` }
  }
  if (errors.length) {
    return { ok: false, pc, target, targets, state, logErrors: errors, filteredBenign: benign, note: `探针验证失败：OpenOCD 日志有错误（${errors.slice(-2).join(' / ')}）` }
  }
  const shown = pc ? `${target ?? '目标'} PC=${pc}` : `${targets.length} 个目标 ${state}（未停核，未读 PC）`
  return { ok: true, pc, target, targets, state, logErrors: [], filteredBenign: benign, note: `探针验证通过：${shown}；OpenOCD 日志无错误${benign ? `（已过滤 ${benign} 行良性噪声）` : ''}` }
}

/** A failed probe-verification shape (the switch reset failed before the probe could run). */
export function failedVerify(note: string, logTail = ''): ProbeVerification {
  return { ok: false, pc: null, target: null, targets: [], state: 'unknown', logErrors: logErrors(logTail), filteredBenign: 0, note }
}

/** Normalize and store an override from CLI/API/page input; an unknown field value is refused with its reason. */
export function storeOverride(db: DbLike, id: string, input: Record<string, unknown>, messages: string[] = []): HostOverride {
  const { override, problems } = normalizeOverride(input)
  if (problems.length) throw new BoardError('invalid', problems.join('；'))
  // A named profile supplies the base settings; explicit options win over it.
  if (override.profile) {
    const profile = readProfiles(db, BUILTIN_PROFILES).find(item => item.name === override.profile)
    if (!profile) throw new BoardError('not-found', `没有 profile ${override.profile}（有：${readProfiles(db, BUILTIN_PROFILES).map(item => item.name).join('、')}）`)
    const base: HostOverride = {}
    for (const key of ['scenario', 'topology', 'clusters', 'coreIds', 'cores', 'virt2phys', 'memAccess', 'timeoutSec', 'cfg', 'log'] as const) {
      const value = profile[key]
      if (value !== undefined) (base as Record<string, unknown>)[key] = value
    }
    const merged: HostOverride = { ...base, ...override }
    if (override.scenario && !override.virt2phys && !override.memAccess) {
      // The new scenario's monitors replace the profile's scenario monitors; fields it leaves unset stay from the profile.
      const scenario = scenarioOf(override.scenario)
      if (scenario) { merged.virt2phys = scenario.virt2phys; merged.memAccess = scenario.memAccess }
    }
    void messages
    writeOverride(db, id, merged)
    return merged
  }
  writeOverride(db, id, override)
  return override
}

export function clearOverrideFor(db: DbLike, id: string): void { clearOverride(db, id) }

export function profilesOf(db: DbLike): Profile[] { return readProfiles(db, BUILTIN_PROFILES) }

export function saveProfileFrom(db: DbLike, input: Record<string, unknown>): Profile {
  const name = textOf(input.name).trim()
  if (!snapshotNameOk(name)) throw new BoardError('invalid', `profile 名字 "${name}" 不合法：字母、数字、点、横线、下划线，最多 64 个字符`)
  if (BUILTIN_PROFILES.some(item => item.name === name)) throw new BoardError('invalid', `${name} 是内置 profile，换个名字保存`)
  const { override, problems } = normalizeOverride(input)
  if (problems.length) throw new BoardError('invalid', problems.join('；'))
  const { profile: _profile, ...settings } = override
  if (!Object.keys(settings).length) throw new BoardError('invalid', 'profile 至少要有一个设置（场景、拓扑、超时、cfg 或 log）')
  const profile: Profile = { name, about: textOf(input.about) || undefined, ...settings }
  saveProfile(db, profile)
  return profile
}

export function deleteProfileFrom(db: DbLike, name: string): boolean {
  if (BUILTIN_PROFILES.some(item => item.name === name)) throw new BoardError('invalid', `${name} 是内置 profile，不能删除`)
  return deleteProfile(db, name)
}

export interface ContinueAnswer {
  ok: boolean
  state: string
  targets: Array<{ name: string, state: string }>
  note: string
  logTail?: string
  advice?: string
}

/**
 * `jtag continue` / `resume` (feedback #132/#134): release the halt gdb's attach left the target in, and verify the
 * harts are really running again (TCL `targets` shows them running, OpenOCD's log has no errors). A continue that
 * stops again (a breakpoint) or a gdb that lost the target fails with the reason and OpenOCD's log tail.
 */
export async function continueRun(deps: Pick<OpsDeps, 'ensureSession' | 'readSnapshotNow' | 'timingsOf' | 'stoppedError'>, host: HostSetting, caller: { holder: string }, token?: unknown, check?: (host: HostSetting, caller: { holder: string }, token?: unknown) => unknown): Promise<ContinueAnswer> {
  check?.(host, caller, token)
  const halt = deps.stoppedError(host)
  if (halt) throw halt
  const timings = deps.timingsOf(host)
  const before = await deps.readSnapshotNow(host).catch((): Snapshot => ({ host: host.id, reachable: false, targets: [], halts: 0, registers: [], at: new Date().toISOString() }))
  if (allRunning(before.targets)) {
    return { ok: true, state: 'running', targets: before.targets, note: '目标已经在运行（无需 continue）' }
  }
  if (targetStateOf(before.targets) === 'unknown' || targetStateOf(before.targets) === 'none') {
    const tail = await logTextOf(host, 40)
    return { ok: false, state: targetStateOf(before.targets), targets: before.targets, note: '目标没有通过 examination，不能 continue', logTail: tail || undefined, advice: summarizeLog(tail) || undefined }
  }
  await deps.ensureSession(host)
  // `continue` in gdb does not return to the prompt until the target stops: send the key, then verify via TCL.
  await shellRun(host, `${sendKeys(SESSION(host), 'continue')}; tmux -L ${TMUX_DIR} send-keys -t ${SESSION(host)} Enter`)
  const waited = await waitForRunning(host, timings, { timeoutMs: Math.max(1000, timings.gdbTimeoutMs) })
  const screen = await screenText(host)
  const gdbDiag = diagnoseGdbOutput(screen.split('\n').slice(-12).join('\n'))
  const logTail = waited.logTail ?? await logTextOf(host, 40)
  if (waited.ok) {
    if (gdbDiag.fatal && gdbDiag.kind !== 'gdb-lost' && /no more connections allowed|E0E/i.test(screen)) {
      return { ok: false, state: waited.state, targets: waited.targets, note: `gdb 报错：${gdbDiag.reason ?? '通信异常'}`, logTail: logTail || undefined, advice: gdbDiag.advice }
    }
    return { ok: true, state: 'running', targets: waited.targets, note: '目标已在运行（全部 hart running）' }
  }
  const advice = gdbDiag.fatal ? gdbDiag.advice : undefined
  const screenTail = screen.split('\n').map(line => line.trim()).filter(Boolean).slice(-3).join(' / ')
  return {
    ok: false, state: waited.state, targets: waited.targets,
    note: `${waited.note}${screenTail && /Breakpoint|Program received signal|not being run|Cannot/i.test(screenTail) ? `（gdb：${screenTail}）` : ''}`,
    logTail: logTail || undefined, ...(advice ? { advice } : {}),
  }
}

async function screenText(host: HostSetting): Promise<string> {
  const raw = await shellRun(host, `tmux -L ${TMUX_DIR} capture-pane -p -t ${SESSION(host)} -S -200 2>/dev/null || true`, 8000).catch(() => '')
  return stripAnsi(raw).replace(/\r/g, '').trimEnd()
}

/** Dump one memory range through the shared gdb session, in segments, stopping on the first real error. */
export async function dumpMemory(deps: OpsDeps, host: HostSetting, input: Record<string, unknown>): Promise<DumpResult & { saved?: string }> {
  const start = parseAddress(String(input.start ?? ''))
  const length = parseAddress(String(input.length ?? ''))
  if (start === null) throw new BoardError('invalid', `起始地址无效：${String(input.start ?? '')}（例如 0xd428285c 或 4096）`)
  if (length === null || length <= 0) throw new BoardError('invalid', `长度无效：${String(input.length ?? '')}（正整数字节，上限 ${MAX_DUMP_BYTES}）`)
  const widthRaw = input.width === undefined || input.width === '' ? DEFAULT_DUMP_WIDTH : Number(input.width)
  if (![1, 2, 4, 8].includes(widthRaw)) throw new BoardError('invalid', `width 只能是 1/2/4/8，收到 ${String(input.width)}`)
  const segmentBytes = input.segmentBytes === undefined || input.segmentBytes === '' ? DEFAULT_SEGMENT_BYTES : Number(input.segmentBytes)
  if (!Number.isFinite(segmentBytes) || segmentBytes <= 0) throw new BoardError('invalid', `segmentBytes 无效：${String(input.segmentBytes)}`)
  const halt = deps.stoppedError(host)
  if (halt) throw halt
  const snap = await deps.readSnapshotNow(host).catch(() => null)
  if (!snap || !snap.targets.some(target => /^(halted|running|debug)$/i.test(target.state))) {
    throw new BoardError('conflict', '目标没有通过 examination：先修复板子/OpenOCD（jtag reset）再 dump')
  }
  const wasRunning = snap.targets.some(target => /^running$/i.test(target.state))
  await deps.ensureSession(host)
  if (wasRunning) {
    // A memory read of a running hart is not reliable: halt it for the dump (same as a register snapshot) and resume
    // afterwards only when the dump succeeded without an error.
    await tcl(host, 'halt').catch(() => {})
  }
  const timings = deps.timingsOf(host)
  const commandTimeoutMs = Math.max(2000, Math.min(60_000, Math.round((host.commandTimeoutSec ?? 5) * 1000) + 3000))
  const meta = { ...describeSettings(host, overrideOf(deps.db, host.id)), ...(wasRunning ? { haltedForDump: true } : {}) }
  let result: DumpResult
  try {
    result = await segmentedDump({
      start, length, segmentBytes, width: widthRaw,
      readSegment: text => deps.command(host, text, commandTimeoutMs),
      debugger: host.id, board: deps.attachedBoard(host.id),
      meta: {
        scenario: (describeSettings(host, overrideOf(deps.db, host.id)).scenario as { id?: string } | null)?.id ?? null,
        topology: describeSettings(host, overrideOf(deps.db, host.id)).topology.about,
        virt2phys: meta.gdb.virt2phys, memAccess: meta.gdb.memAccess,
        timeoutSec: meta.gdb.commandTimeoutSec,
        ...(wasRunning ? { haltedForDump: true } : {}),
      },
    })
  } finally {
    if (wasRunning) await tcl(host, 'resume').catch(() => {})
  }
  void timings
  const name = textOf(input.name).trim()
  let saved: string | undefined
  if (name) {
    if (!snapshotNameOk(name)) throw new BoardError('invalid', `快照名字 "${name}" 不合法：字母、数字、点、横线、下划线，最多 64 个字符`)
    saveSnapshot(deps.db, {
      debugger: host.id, name, board: deps.attachedBoard(host.id), kind: 'dump', createdAt: result.at,
      meta: result.meta, data: result as unknown as Record<string, unknown>,
    })
    saved = name
  }
  deps.record(host, 'jtag-dump', `${host.id} ${result.segments.length} 段，${result.bytesRead} 字节${result.error ? `，停在 ${result.stoppedAt}：${result.error}` : ''}${saved ? `（存为 ${saved}）` : ''}`, result.ok)
  return { ...result, ...(saved ? { saved } : {}) }
}

/** Save the current target's registers under a name (a named register snapshot), with the settings in effect. */
export async function saveRegisterSnapshot(deps: OpsDeps, host: HostSetting, name: string): Promise<StoredSnapshot> {
  if (!snapshotNameOk(name)) throw new BoardError('invalid', `快照名字 "${name}" 不合法：字母、数字、点、横线、下划线，最多 64 个字符`)
  const snap = await deps.readSnapshotNow(host)
  if (!snap.reachable) throw new BoardError('hardware', `连不上 ${host.id}：${snap.reason ?? '未知原因'}`)
  if (!snap.registers.length) throw new BoardError('conflict', snap.examined === false ? '目标没有通过 examination，读不到寄存器' : '没有读到寄存器（目标可能没停，或调试会话占用中）')
  const data: Record<string, unknown> = {}
  for (const entry of snap.registers) data[entry.label] = entry.value
  const override = overrideOf(deps.db, host.id)
  const stored: StoredSnapshot = {
    debugger: host.id, name, board: deps.attachedBoard(host.id), kind: 'registers', createdAt: new Date().toISOString(),
    meta: { settings: describeSettings(host, override), targets: snap.targets },
    data,
  }
  saveSnapshot(deps.db, stored)
  deps.record(host, 'jtag-snapshot', `${host.id} 寄存器快照 ${name}（${snap.registers.length} 项）`, true)
  return stored
}

export function snapshotsOf(db: DbLike, id?: string): Array<{ debugger: string, name: string, board: string | null, kind: string, createdAt: string, meta: Record<string, unknown> }> {
  return listSnapshots(db, id).map(item => ({ debugger: item.debugger, name: item.name, board: item.board, kind: item.kind, createdAt: item.createdAt, meta: item.meta }))
}

/** Export a named snapshot as text (`txt`) or a zip archive (`zip`, base64 for JSON callers; `bytes` for raw). */
export function exportSnapshot(db: DbLike, id: string, name: string, format: string): { format: 'txt' | 'zip', filename: string, text?: string, bytes?: Uint8Array, contentType: string } {
  const snap = readSnapshotByName(db, id, name)
  if (!snap) throw new BoardError('not-found', `没有快照 ${id}/${name}（boardlab jtag snapshots ${id} 看有哪些）`)
  const kind = format === 'zip' ? 'zip' : 'txt'
  if (kind === 'txt') {
    const text = snapshotText({ name: snap.name, debugger: snap.debugger, kind: snap.kind, createdAt: snap.createdAt, meta: snap.meta, data: snap.data })
    return { format: 'txt', filename: `${snap.name}.txt`, text, contentType: 'text/plain; charset=utf-8' }
  }
  const entries = snap.kind === 'dump'
    ? dumpZipEntries({ name: snap.name, debugger: snap.debugger, board: snap.board, createdAt: snap.createdAt, meta: snap.meta, data: snap.data })
    : [
        { name: `${snap.name}.txt`, text: snapshotText({ name: snap.name, debugger: snap.debugger, kind: snap.kind, createdAt: snap.createdAt, meta: snap.meta, data: snap.data }) },
        { name: `${snap.name}.json`, text: JSON.stringify({ name: snap.name, debugger: snap.debugger, board: snap.board, kind: snap.kind, createdAt: snap.createdAt, data: snap.data, meta: snap.meta }, null, 2) + '\n' },
      ]
  const bytes = makeZip(entries)
  return { format: 'zip', filename: `${snap.name}.zip`, bytes, contentType: 'application/zip' }
}

export function removeSnapshot(db: DbLike, id: string, name: string): boolean {
  return deleteSnapshot(db, id, name)
}

/** Compare two named snapshots (register snapshots or dumps) of one debugger: changed rows with both values. */
export function compareNamed(db: DbLike, id: string, a: string, b: string) {
  const left = readSnapshotByName(db, id, a), right = readSnapshotByName(db, id, b)
  if (!left) throw new BoardError('not-found', `没有快照 ${id}/${a}`)
  if (!right) throw new BoardError('not-found', `没有快照 ${id}/${b}`)
  return compareSnapshots({ name: left.name, kind: left.kind, data: left.data }, { name: right.name, kind: right.kind, data: right.data })
}

/** Values of a dump as `address value` text, for showing in the CLI or comparing with another text dump. */
export function dumpTextOf(snap: StoredSnapshot): string {
  return snapshotText({ name: snap.name, debugger: snap.debugger, kind: snap.kind, createdAt: snap.createdAt, meta: snap.meta, data: snap.data })
}

/** Compare two dump texts (`jtag dump compare a.txt b.txt`), not only stored snapshots. */
export function compareDumpText(a: string, b: string, aName = 'a', bName = 'b') {
  const diff = compareSnapshots(
    { name: aName, kind: 'dump', data: { segments: [{ offset: 0, address: '0x0', words: dumpFromText(a) }] } },
    { name: bName, kind: 'dump', data: { segments: [{ offset: 0, address: '0x0', words: dumpFromText(b) }] } },
  )
  return { ...diff, a: aName, b: bName }
}

/** Export a log (OpenOCD's file or gdb's captured pane) as text or zip. */
export async function exportLog(deps: OpsDeps, id: string, kind: 'openocd' | 'gdb', format: 'txt' | 'zip'): Promise<{ filename: string, text?: string, bytes?: Uint8Array, contentType: string }> {
  const host = deps.find(id)
  let text = ''
  if (kind === 'openocd') text = await logTextOf(host, 2000)
  else text = await deps.gdbScreen(host)
  if (!text) text = kind === 'openocd' ? `（${host.openocdLog ?? 'OpenOCD 日志'} 是空的：OpenOCD 没有起，或者输出没有重定向到这个文件）\n` : '（gdb 屏幕是空的：还没有 gdb 会话）\n'
  const filename = `jtag-${id}-${kind}-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}`
  if (format === 'zip') {
    return { filename: `${filename}.zip`, bytes: makeZip([{ name: `${filename}.txt`, text }]), contentType: 'application/zip' }
  }
  return { filename: `${filename}.txt`, text, contentType: 'text/plain; charset=utf-8' }
}

/** The recovery choices the page shows after a failed attach/reset (feedback #128/#129 §4). */
export const RECOVERY_ACTIONS = [
  { id: 'restart', label: '重开 OpenOCD + gdb', about: '清理旧 gdb/tmux 与 OpenOCD，重新起并等目标通过 examination、gdb 连上' },
  { id: 'power-cycled', label: '我已断电重上电', about: '先给板子上电、串口到目标阶段（BROM / Linux shell），再重开 OpenOCD 与 gdb' },
  { id: 'detach', label: 'detach 清理', about: '结束 gdb/tmux 和该调试器的 OpenOCD，释放端口，拔下接线记录' },
] as const

/** Settings summary lines for `jtag status` (kept in this file so CLI and page show the same wording). */
export function statusLines(answer: StatusAnswer): string[] {
  const lines: string[] = []
  const s = answer.settings
  lines.push(`${answer.id}（${answer.title}）  ${answer.state === 'attached' ? `接在 ${answer.board}（${answer.holder}）` : '未接'}  gdb: ${answer.gdb}`)
  if (s.scenario) lines.push(`  场景：${s.scenario.label}（${s.scenario.id}）  ${s.scenario.about}`)
  else lines.push('  场景：未指定（用主机默认：virt2phys ' + s.gdb.virt2phys + '，mem_access ' + s.gdb.memAccess + '）')
  lines.push(`  拓扑：${s.topology.about}${s.topology.name ? `（${s.topology.name}）` : ''}`)
  lines.push(`  gdb：virt2phys=${s.gdb.virt2phys}  mem_access=${s.gdb.memAccess}  命令超时=${s.gdb.commandTimeoutSec}s${s.gdb.commandTimeoutConfigured ? '' : '（默认）'}${s.gdb.monitors.length ? `  监控：${s.gdb.monitors.join('；')}` : '  监控：无'}`)
  if (s.openocd.command) lines.push(`  OpenOCD：${s.openocd.command}`)
  else lines.push('  OpenOCD：未配置启动命令（reset 只重开 gdb）')
  lines.push(`  OpenOCD 生效参数：${s.openocd.argv.length ? s.openocd.argv.join(' ') : '无'}  日志：${s.openocd.logPath}`)
  if (s.profile) lines.push(`  profile：${s.profile}${s.override ? '（有覆盖项）' : ''}`)
  const counts = new Map<string, number>()
  for (const target of answer.targets) counts.set(target.state, (counts.get(target.state) ?? 0) + 1)
  lines.push(`  目标：${answer.targets.length ? `${answer.targets.length} 个（${[...counts].map(([state, n]) => `${state} ${n}`).join(' · ')}）` : '无'}${answer.targets.length ? `  ${answer.targets.slice(0, 4).map(target => `${target.name}=${target.state}`).join(' ')}` : ''}`)
  if (answer.hint) lines.push(`  提示：${answer.hint}`)
  if (!answer.diagnosis.healthy) {
    lines.push(`  诊断：${answer.diagnosis.kind ? `[${answer.diagnosis.kind}] ` : ''}${answer.diagnosis.reason ?? ''}${answer.diagnosis.advice ? `；${answer.diagnosis.advice}` : ''}`)
    for (const entry of answer.diagnosis.matched) if (!entry.benign) lines.push(`    · ${entry.title}：${entry.meaning}`)
  } else {
    lines.push('  诊断：正常（OpenOCD 日志无错误）')
  }
  if (answer.diagnosis.matched.some(entry => entry.benign)) lines.push(`    （良性噪声：${answer.diagnosis.matched.filter(entry => entry.benign).map(entry => entry.title).join('、')}）`)
  return lines
}

