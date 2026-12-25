/**
 * The jtag-debugger module's part of the page: a debugger *resource*, not a board widget.
 *
 * One floating button (a plug: the debugger is something you carry to a bench and attach) opens the debugger manager,
 * wherever the page is — it is not inside a board's panel and not per board. The manager lists every debugger a host
 * offers, with what it is attached to and by whom; marking one attached records a wiring fact and opens a shared GDB
 * shell, whose terminal fills the window. Modern draws the `custom('<module>.panel')` as a floating window; every other
 * frontend shows the same body inline.
 */
import { call, custom, text, type ModuleUi, type PageState, type Values, type ViewContext, type View } from 'boardlab/ui'
import { extractOverrideFields, SCENARIOS, TOPOLOGY_CHOICES, VIRT2PHYS_MODES, MEM_ACCESS_MODES, HALTED_HINT } from './profiles.ts'

interface Debugger {
  id: string, title: string, ssh: string, shellOn?: string, state: string, attached: string | null, holder: string | null, shell: boolean,
  gdb?: 'live' | 'lost' | 'starting' | 'idle', lostReason?: string, advice?: string, diagnosis?: string,
  targetState?: 'running' | 'halted' | 'unknown' | 'none',
  settings?: DebuggerSettings,
}
interface DebuggerSettings {
  profile?: string | null
  scenario?: { id: string, label: string, about: string, note: string } | null
  topology: { name?: string | null, about: string, explicit: boolean }
  gdb: { virt2phys: string, memAccess: string, commandTimeoutSec: number, commandTimeoutConfigured: boolean, monitors: string[] }
  openocd: { command: string | null, argv: string[], logPath: string, cfgFiles: string[], clusters: string | null }
}
interface Profile { name: string, about?: string, builtin?: boolean, scenario?: string, topology?: string, cores?: string, clusters?: string, coreIds?: string, virt2phys?: string, memAccess?: string, timeoutSec?: number, cfg?: string, log?: string }
interface Recovery { ok: boolean, killed: Array<{ pid: number, name: string }>, stopped: string[], failures: string[], occupied: Array<{ port: string, pids: number[] }> }
interface CleanupReport { ok: boolean, killed: Array<{ pid: number, name: string }>, stopped: string[], failures: string[], occupied: Array<{ port: string, pids: number[] }> }
interface Snapshot { host: string, reachable: boolean, reason?: string | null, reading?: boolean, probe?: 'gone' | null, probeReason?: string | null, examined?: boolean, unavailable?: number, hint?: string | null, lostReason?: string | null, advice?: string | null, tclPaused?: boolean, targets: Array<{ name: string, state: string }>, registers: Array<{ label: string, value: string }> }

let debuggers: Debugger[] = []
let snapshots: Snapshot[] = []
let profiles: Profile[] = []
let snapshotsSaved: Array<{ debugger: string, name: string, kind: string, createdAt: string }> = []
let profilesLoaded = false
const loadedSnapshots = new Set<string>()
let read = false
let reading = false
/**
 * How many times the module's answer has been read, and whether the last one failed: a view can be asked again with the
 * same state (the page's own redraws), and an answer that has arrived since must be drawn then, not seconds later.
 */
let epoch = 0
let failed = false
let started = false
/** When a view last asked for a read. */
let lastRead = 0
/** The read in flight, so a caller that asks while one runs waits for the answer rather than for a no-op. */
let pending: Promise<void> = Promise.resolve()

export function refresh(): Promise<void> {
  if (reading) return pending
  reading = true
  pending = call<{ debuggers?: Debugger[], snapshots?: Snapshot[] }>('GET', 'api/jtag/debuggers')
    .then(answer => {
      debuggers = answer.debuggers || []; snapshots = answer.snapshots || []
      read = true; failed = false; epoch++
      // Profiles and named snapshots feed the manager's sections; read them alongside, best-effort.
      if (debuggers.length && !profilesLoaded) { profilesLoaded = true; void fetchProfiles() }
      for (const item of debuggers) if (item.attached && !loadedSnapshots.has(item.id)) { loadedSnapshots.add(item.id); void fetchSnapshots(item.id) }
    })
    .catch(() => { failed = true })
    .finally(() => { reading = false })
  return pending
}
/**
 * Start the module's own read once the page has something to draw it in: the first answer then comes before a person
 * looks. A view is drawn on a board's page only, so this runs again each time a page is opened; the poll itself is
 * started once, and a view opened again reads at once rather than waiting for the next tick.
 */
function begin() {
  // A view drawn again in the same breath (the page redraws several times a second while a job runs) does not start
  // another read: one every `REFRESH_MS` at most.
  if (Date.now() - lastRead < 800) return
  lastRead = Date.now()
  if (started) { void refresh(); return }
  started = true
  void refresh()
  setInterval(() => void refresh(), 6000)
}

function snapOf(id: string) { return snapshots.find(item => item.host === id) }
/** Whether the attached target is halted (the state gdb attach/reset leaves it in). */
function haltedOf(item: Debugger, snap: Snapshot | undefined): boolean {
  if (item.targetState) return item.targetState === 'halted'
  const targets = snap?.targets ?? []
  const usable = targets.filter(target => target.state !== 'unavailable' && target.state !== 'tap-disabled')
  return usable.length > 0 && usable.every(target => target.state === 'halted')
}
/** How far a target is from the one a person wants to see: a stuck or gone hart first, a running one last. */
const badness = (state: string) => state === 'halted' ? 0 : state === 'running' ? 2 : 1
/** `目标 16 个：halted 16`, with the first few named, for the collapsed list's one line. */
function summaryOf(targets: Snapshot['targets']): string {
  const counts = new Map<string, number>()
  for (const target of targets) counts.set(target.state, (counts.get(target.state) ?? 0) + 1)
  return `目标 ${targets.length} 个（${[...counts].map(([state, n]) => `${state} ${n}`).join(' · ')}）`
}


/**
 * OpenOCD's own log, as it grows: a `live` element the frontends render as it arrives. It is read from the file
 * OpenOCD's output is redirected to on the board host — nothing is typed into it, so it is the same everywhere.
 */
function logView(debuggerId: string): any {
  return {
    kind: 'live', height: 'large',
    stream: {
      id: `jtag-openocd-log-${debuggerId}`,
      open(sink: { line(text: string): void }) {
        const source = new EventSource(`api/jtag/openocd/log?debugger=${encodeURIComponent(debuggerId)}`)
        source.addEventListener('line', event => sink.line(String((event as MessageEvent).data)))
        // A stream that dropped (a boardd restart) is opened again by the browser; the tail is replayed from the file,
        // so no line is lost and a few are seen twice.
        return () => source.close()
      },
    },
  }
}


/** Form values are keyed by field id; the model speaks `scenario`/`topology`/`timeoutSec`. */
function normalizeValues(values: Record<string, unknown>): Record<string, unknown> {
  return { ...values, scenario: values.scenario ?? values.mode, timeoutSec: values.timeoutSec ?? values.timeout }
}
/** A scenario's label in the choice list: id + what it is. */
const scenarioOptions = () => [{ value: '', label: '沿用主机设置' }, ...SCENARIOS.map(item => ({ value: item.id, label: `${item.label}（${item.id}）` }))]
const topologyOptions = () => [{ value: '', label: '沿用主机设置' }, ...TOPOLOGY_CHOICES.map(name => ({ value: name, label: name })), { value: 'custom', label: '自定义 clusters/coreids' }]
const choice = (id: string, label: string, values: Array<{ value: string, label: string }>, initial?: string) =>
  ({ kind: 'choice', id, label, options: values, ...(initial !== undefined ? { initial } : {}) })

/** Current scenario / topology / actual OpenOCD and gdb settings (feedback #128/#129), with a switch form. */
function settingsBody(item: Debugger): any[] {
  const s = item.settings
  if (!s) return []
  const facts = {
    kind: 'facts', items: [
      { label: '场景', value: s.scenario ? { strong: `${s.scenario.label}（${s.scenario.id}）` } : { muted: '未指定（主机默认）' } },
      { label: '拓扑', value: s.topology.about },
      { label: 'gdb', value: { code: `virt2phys_mode ${s.gdb.virt2phys} · mem_access ${s.gdb.memAccess} · timeout ${s.gdb.commandTimeoutSec}s${s.gdb.commandTimeoutConfigured ? '' : '（默认）'}` } },
      { label: 'OpenOCD 实际参数', value: { code: s.openocd.argv.length ? s.openocd.argv.join(' ') : '（未配置启动命令）' } },
      { label: 'OpenOCD 日志', value: { code: s.openocd.logPath } },
      ...(s.profile ? [{ label: 'profile', value: { code: s.profile } }] : []),
    ],
  }
  const form = {
    kind: 'form', submitLabel: '切换设置并验证',
    note: s.scenario ? `${s.scenario.about}。${s.scenario.note}` : '选择场景会显式设置 virt2phys_mode 与 set_mem_access；切换后自动探针验证（读 PC + 检查 OpenOCD 日志）。',
    fields: [
      choice('scenario', '场景', scenarioOptions(), s.scenario?.id ?? ''),
      choice('topology', '拓扑（核布局）', topologyOptions(), s.topology.name ?? ''),
      { kind: 'text', id: 'clusters', label: 'CLUSTERS（自定义拓扑）', placeholder: '例如 0 1' },
      { kind: 'text', id: 'coreids', label: 'CLUSTERx_COREIDS（自定义拓扑）', placeholder: '例如 0 1;0 1 2 3' },
      choice('virt2phys', 'virt2phys_mode', [{ value: '', label: '跟随场景/主机' }, ...VIRT2PHYS_MODES.map(value => ({ value, label: value }))], ''),
      choice('memAccess', 'set_mem_access', [{ value: '', label: '跟随场景/主机' }, ...MEM_ACCESS_MODES.map(value => ({ value, label: value }))], ''),
      { kind: 'text', id: 'timeout', label: 'riscv set_command_timeout_sec（秒）', placeholder: String(s.gdb.commandTimeoutSec) },
      { kind: 'text', id: 'cfg', label: 'OpenOCD 配置文件（-f）', initial: s.openocd.cfgFiles[0] ?? '', placeholder: '/opt/jtag/run/k3.cfg' },
      { kind: 'text', id: 'log', label: 'OpenOCD 日志路径', initial: s.openocd.logPath },
    ],
    submit: {
      kind: 'action', id: `settings-${item.id}`, label: '切换设置并验证', intent: 'primary',
      extra: { panel: 'jtag-debugger.panel', veil: '正在切换设置并重开 OpenOCD / gdb…' },
      run: async (values: Values) => {
        const fields = extractOverrideFields(normalizeValues(values as Record<string, unknown>))
        const done = await call<{ verify?: { ok: boolean, note: string, logTail?: string }, reset?: { ok?: boolean, note?: string } }>('POST', 'api/jtag/settings', { debugger: item.id, ...fields, verify: true })
        refresh()
        if (done.reset && done.reset.ok === false) throw new Error(`重开失败：${done.reset.note ?? '未通过验证'}`)
        if (done.verify && !done.verify.ok) throw new Error(`${done.verify.note}${done.verify.logTail ? `\n日志尾部：\n${done.verify.logTail.split('\n').slice(-6).join('\n')}` : ''}`)
        return { message: done.verify ? `已切换：${done.verify.note}` : '设置已保存' }
      },
    },
  }
  return [facts, form]
}

/** The halt-release action (feedback #132/#134): gdb attach/reset leaves the target halted; serial and boot need it running. */
function continueAction(item: Debugger): any {
  return {
    kind: 'action', id: `continue-${item.id}`, label: '继续运行', intent: 'primary',
    run: async () => {
      const done = await call<{ ok: boolean, note: string, logTail?: string, advice?: string }>('POST', 'api/jtag/continue', { debugger: item.id })
      refresh()
      if (!done.ok) throw new Error(`${done.note}${done.advice ? `\n处理建议：${done.advice}` : ''}${done.logTail ? `\nOpenOCD 日志尾部：\n${done.logTail.split('\n').slice(-6).join('\n')}` : ''}`)
      return { message: done.note }
    },
  }
}

/** Recovery buttons (feedback #128/#129 §4): restart the chain, confirm a power cycle, or detach cleanly. */
function recoveryActions(item: Debugger): any[] {
  const reset = (label: string, id: string, confirmBody: string) => ({
    kind: 'action', id: `${id}-${item.id}`, label, intent: 'neutral',
    confirm: { title: `${label}？`, body: confirmBody, action: label },
    extra: { panel: 'jtag-debugger.panel', veil: '正在重开调试（OpenOCD 与 gdb）…' },
    run: async () => {
      const done = await call<{ ok: boolean, note?: string, logTail?: string, advice?: string, verify?: { ok: boolean, note: string } }>('POST', 'api/jtag/attach/verify', { debugger: item.id, verify: true })
      refresh()
      if (!done.ok || (done.verify && !done.verify.ok)) throw new Error(`${done.note || done.verify?.note || '重开失败'}${done.advice ? `\n处理建议：${done.advice}` : ''}${done.logTail ? `\nOpenOCD 日志尾部：\n${done.logTail.split('\n').slice(-6).join('\n')}` : ''}`)
      return { message: done.verify?.note || '已重开（OpenOCD 与 gdb）：目标已通过 examination，gdb 已连上' }
    },
  })
  return [
    reset('重开 OpenOCD + gdb', 'recover-restart', '清理旧 gdb/tmux 与 OpenOCD，重新启动并等目标通过 examination、gdb 连上（不替你做断电重上电）。'),
    reset('我已断电重上电', 'recover-power', '确认板子已断电重上电、串口到了目标阶段（BROM 的 ROM: usb download handler 或 Linux shell）后，重开 OpenOCD + gdb 并验证。'),
    {
      kind: 'action', id: `recover-detach-${item.id}`, label: 'detach 清理', intent: 'danger',
      confirm: { title: `拔下调试器 ${item.title || item.id}？`, body: '结束 gdb/tmux 会话，停掉端口上的 OpenOCD 并等待端口释放，删除接线记录。', action: '拔下' },
      run: async () => {
        const done = await call<{ detached?: unknown, cleanup?: Recovery }>('POST', 'api/jtag/detach', { debugger: item.id })
        refresh()
        const cleanup = done.cleanup
        if (!cleanup || cleanup.ok) return { message: cleanup ? `已拔下并清干净（结束 ${cleanup.killed.length} 个进程）` : '已拔下' }
        throw new Error(`已拔下，但没清干净：${cleanup.failures.join('；') || '端口/进程仍被占用'}`)
      },
    },
  ]
}

/** Profiles: list built-in + saved, load one (settings switch), save the current settings under a name. */
function profilesBody(item: Debugger): any[] {
  const load = (profile: Profile) => ({
    kind: 'action', id: `profile-${profile.name}`, label: `加载 ${profile.name}`, intent: 'neutral',
    extra: { panel: 'jtag-debugger.panel', veil: `正在加载 profile ${profile.name}…` },
    run: async () => {
      const done = await call<{ verify?: { ok: boolean, note: string }, reset?: { ok?: boolean, note?: string } }>('POST', 'api/jtag/settings', { debugger: item.id, profile: profile.name, verify: true })
      refresh()
      if (done.reset && done.reset.ok === false) throw new Error(`重开失败：${done.reset.note ?? ''}`)
      return { message: done.verify ? `${profile.name}：${done.verify.note}` : `已加载 profile ${profile.name}` }
    },
  })
  const saveForm = {
    kind: 'form', submitLabel: '保存为 profile',
    fields: [
      { kind: 'text', id: 'name', label: 'profile 名字', placeholder: '例如 my-k3-boot', required: true },
      choice('scenario', '场景', scenarioOptions(), item.settings?.scenario?.id ?? ''),
      choice('topology', '拓扑', topologyOptions(), item.settings?.topology.name ?? ''),
      { kind: 'text', id: 'timeout', label: '命令超时（秒）', placeholder: String(item.settings?.gdb.commandTimeoutSec ?? '') },
      { kind: 'text', id: 'cfg', label: 'OpenOCD 配置文件（-f）', initial: item.settings?.openocd.cfgFiles[0] ?? '' },
    ],
    submit: {
      kind: 'action', id: `profile-save-${item.id}`, label: '保存为 profile', intent: 'neutral',
      run: async (values: Values) => {
        const name = String(values.name || '').trim()
        if (!name) throw new Error('先给 profile 起个名字')
        const fields = extractOverrideFields(normalizeValues(values as Record<string, unknown>))
        delete fields.profile
        await call('POST', 'api/jtag/profiles', { name, ...fields })
        await fetchProfiles()
        return { message: `已保存 profile ${name}` }
      },
    },
  }
  return [{
    kind: 'list', items: profiles.map(profile => ({
      key: profile.name,
      title: `${profile.name}${profile.builtin ? '（内置）' : ''}`,
      description: [profile.scenario, profile.topology, profile.timeoutSec !== undefined ? `超时 ${profile.timeoutSec}s` : '', profile.cfg, profile.log].filter(Boolean).join(' · ') || profile.about || '沿用主机设置',
      actions: [load(profile)],
    })),
  }, saveForm]
}

async function fetchProfiles(): Promise<void> {
  try {
    const answer = await call<{ profiles?: Profile[] }>('GET', 'api/jtag/profiles')
    profiles = answer.profiles || []
  } catch { /* the profiles list is best-effort; the rest of the manager still draws */ }
}

async function fetchSnapshots(id: string): Promise<Array<{ debugger: string, name: string, kind: string, createdAt: string }>> {
  try {
    const answer = await call<{ snapshots?: Array<{ debugger: string, name: string, kind: string, createdAt: string }> }>('GET', `api/jtag/snapshots?debugger=${encodeURIComponent(id)}`)
    snapshotsSaved = answer.snapshots || []
    return snapshotsSaved
  } catch { return [] }
}

/** Dump form + named snapshots (export txt/zip, compare, delete): feedback #128/#129 §5. */
function dumpBody(item: Debugger): any[] {
  const dumpForm = {
    kind: 'form', submitLabel: '分段 dump',
    note: '按 --segment 字节分段读（默认 256），遇到真实错误（非 benign access-size 噪声）立即停止并保留已读部分；可同时存为命名快照。',
    fields: [
      { kind: 'text', id: 'start', label: '起始地址', placeholder: '0xd428285c', required: true },
      { kind: 'text', id: 'length', label: '长度（字节）', placeholder: '256', required: true },
      { kind: 'text', id: 'segment', label: '每段字节（默认 256）', placeholder: '256' },
      { kind: 'text', id: 'name', label: '存为快照名（可选）', placeholder: 'gpio-before' },
    ],
    submit: {
      kind: 'action', id: `dump-${item.id}`, label: '分段 dump', intent: 'neutral',
      extra: { panel: 'jtag-debugger.panel', veil: '正在分段 dump…' },
      run: async (values: Values) => {
        const start = String(values.start || '').trim(), length = String(values.length || '').trim()
        if (!start || !length) throw new Error('要填起始地址和长度')
        const done = await call<{ ok: boolean, segments: unknown[], bytesRead: number, length: number, error: string | null, stoppedAt: string | null, saved?: string, filteredBenign: number }>('POST', 'api/jtag/dump', {
          debugger: item.id, start, length,
          ...(String(values.segment || '').trim() ? { segmentBytes: String(values.segment).trim() } : {}),
          ...(String(values.name || '').trim() ? { name: String(values.name).trim() } : {}),
        })
        refresh()
        if (done.saved) await fetchSnapshots(item.id)
        if (!done.ok) throw new Error(`dump 停在 ${done.stoppedAt ?? '?'}：${done.error ?? '读失败'}（已读 ${done.bytesRead}/${done.length} 字节）`)
        return { message: `dump 完成：${done.segments.length} 段，${done.bytesRead}/${done.length} 字节${done.filteredBenign ? `，过滤 ${done.filteredBenign} 行良性噪声` : ''}${done.saved ? `；已保存快照 ${done.saved}` : ''}` }
      },
    },
  }
  const snapAction = (name: string, op: string, label: string, confirm?: string): any => ({
    kind: 'action', id: `${op}-${name}`, label, intent: op === 'delete' ? 'danger' : 'neutral',
    ...(confirm ? { confirm: { title: `${label}？`, body: confirm, action: label } } : {}),
    run: async () => {
      if (op === 'delete') {
        await call('POST', 'api/jtag/snapshots/delete', { debugger: item.id, name })
        refresh(); await fetchSnapshots(item.id)
        return { message: `已删除快照 ${name}` }
      }
      if (op === 'save-regs') {
        await call('POST', 'api/jtag/snapshots', { debugger: item.id, name })
        refresh(); await fetchSnapshots(item.id)
        return { message: `寄存器快照已保存为 ${name}` }
      }
      return { message: '' }
    },
  })
  const local = snapshotsSaved.filter(snap => snap.debugger === item.id)
  const list = local.length ? [{
    kind: 'table', columns: [{ key: 'n', title: '快照' }, { key: 'k', title: '类型' }, { key: 't', title: '时间' }, { key: 'd', title: '导出' }],
    rows: local.map(snap => ({
      key: snap.name,
      cells: {
        n: { code: snap.name }, k: snap.kind === 'dump' ? '内存 dump' : '寄存器', t: snap.createdAt.slice(0, 19).replace('T', ' '),
        d: [{ link: 'txt', href: `api/jtag/snapshots/export?debugger=${encodeURIComponent(item.id)}&name=${encodeURIComponent(snap.name)}&format=txt` }, ' · ',
          { link: 'zip', href: `api/jtag/snapshots/export?debugger=${encodeURIComponent(item.id)}&name=${encodeURIComponent(snap.name)}&format=zip` }],
      },
      actions: [snapAction(snap.name, 'compare', '对比')],
    })),
  }] : [text('还没有命名快照：dump 时填快照名，或保存当前寄存器。', 'neutral')]
  const saveRegsForm = {
    kind: 'form', submitLabel: '保存当前寄存器为快照',
    fields: [{ kind: 'text', id: 'name', label: '快照名', placeholder: 'before-reset', required: true }],
    submit: {
      kind: 'action', id: `snap-regs-${item.id}`, label: '保存当前寄存器为快照', intent: 'neutral',
      run: async (values: Values) => {
        const name = String(values.name || '').trim()
        if (!name) throw new Error('先填快照名')
        await call('POST', 'api/jtag/snapshots', { debugger: item.id, name })
        refresh(); await fetchSnapshots(item.id)
        return { message: `寄存器快照已保存为 ${name}` }
      },
    },
  }
  return [dumpForm, ...list, saveRegsForm]
}

/** Logs: OpenOCD's live view, gdb's captured pane, and download links (txt / zip). */
function logsBody(item: Debugger): any[] {
  const base = `api/jtag/logs?debugger=${encodeURIComponent(item.id)}`
  return [
    { kind: 'text', text: [{ link: '下载 OpenOCD 日志（txt）', href: `${base}&kind=openocd&format=txt` }, ' · ',
      { link: 'zip', href: `${base}&kind=openocd&format=zip` }, ' · ',
      { link: '下载 gdb 日志（txt）', href: `${base}&kind=gdb&format=txt` }, ' · ',
      { link: 'zip', href: `${base}&kind=gdb&format=zip` }] },
    { kind: 'details', summary: 'OpenOCD 日志（实时）', load: async () => [logView(item.id)] },
  ]
}

/** The interactive attach wizard (#129 §3): probe/board → topology → scenario → cfg/log → power state → start & verify. */
function wizardForm(item: Debugger, boards: string[], here: string | undefined): any {
  return {
    kind: 'form', submitLabel: '标记接上',
    note: '步骤：选板子与拓扑/场景 → 确认 cfg/日志 → 确认上电状态 → 接上并重开 OpenOCD、验证 examination 与 gdb 连接。失败时会显示日志片段并可重开 / 确认已断电重上电 / detach 清理。',
    fields: [
      { kind: 'choice', id: 'board', label: '接在哪块板子（探针 / 板子）', initial: here && boards.includes(here) ? here : undefined,
        options: (here && boards.includes(here) ? [here, ...boards.filter(name => name !== here)] : boards).map(name => ({ value: name, label: name })) },
      { kind: 'text', id: 'purpose', label: '用途', placeholder: '看启动流程 / 调内核 panic…' },
      { kind: 'text', id: 'profile', label: '加载 profile（可选）', placeholder: profiles.map(profile => profile.name).join(' / ') },
      choice('scenario', '场景', scenarioOptions(), ''),
      choice('topology', '拓扑（1x1/2x2/4x4/自定义）', topologyOptions(), ''),
      { kind: 'text', id: 'clusters', label: '自定义拓扑：CLUSTERS', placeholder: '例如 0 1' },
      { kind: 'text', id: 'coreids', label: '自定义拓扑：CLUSTERx_COREIDS', placeholder: '例如 0 1;0 1 2 3' },
      { kind: 'text', id: 'cfg', label: '确认 OpenOCD 配置（-f）', placeholder: item.settings?.openocd.cfgFiles[0] ?? '/opt/jtag/run/k3.cfg' },
      { kind: 'text', id: 'log', label: '确认 OpenOCD 日志路径', placeholder: item.settings?.openocd.logPath ?? '' },
      { kind: 'text', id: 'timeout', label: '命令超时（秒，可留空）', placeholder: String(item.settings?.gdb.commandTimeoutSec ?? '') },
      choice('power', '上电状态', [
        { value: 'powered', label: '已上电到目标阶段（BROM / U-Boot / Linux）' },
        { value: 'need-restart', label: '需要重启/断电重上电（先上电，我确认后再继续）' },
      ], 'powered'),
      { kind: 'switch', id: 'running', label: '连上后让目标继续运行（释放 halt；串口/boardlab boot 需要）', initial: true },
    ],
    submit: {
      kind: 'action', id: `attach-${item.id}`, label: '标记接上', intent: 'primary',
      extra: { panel: 'jtag-debugger.panel', veil: '正在接上：重开 OpenOCD 与 gdb 并验证…' },
      run: async (values: Values) => {
        const board = String(values.board || '')
        if (!board) throw new Error('先选一块板子')
        if (String(values.power || 'powered') === 'need-restart') throw new Error('请先给板子断电重上电、等串口到目标阶段（BROM / U-Boot / Linux shell），再点「标记接上」')
        const fields = extractOverrideFields(normalizeValues(values as Record<string, unknown>))
        delete fields.running
        await call('POST', 'api/jtag/attach', { debugger: item.id, board, purpose: String(values.purpose || 'JTAG 调试') })
        if (Object.keys(fields).length) await call('POST', 'api/jtag/settings', { debugger: item.id, ...fields, verify: false })
        const running = values.running === true || values.running === 'true'
        const done = await call<{ ok?: boolean, verify?: { ok: boolean, note: string, logTail?: string }, reset?: { ok?: boolean, note?: string, logTail?: string, running?: boolean }, running?: { ok: boolean, note: string } }>('POST', 'api/jtag/attach/verify', { debugger: item.id, verify: true, running })
        refresh()
        if (done.reset && done.reset.ok === false) throw new Error(`启动 OpenOCD 失败：${done.reset.note ?? ''}${done.reset.logTail ? `\nOpenOCD 日志尾部：\n${done.reset.logTail.split('\n').slice(-6).join('\n')}` : ''}`)
        if (done.verify && !done.verify.ok) throw new Error(`验证失败：${done.verify.note}${done.verify.logTail ? `\nOpenOCD 日志尾部：\n${done.verify.logTail.split('\n').slice(-6).join('\n')}` : ''}`)
        if (done.running && !done.running.ok) throw new Error(`已连上但目标没跑起来：${done.running.note}`)
        const tail = done.running?.ok || done.reset?.running ? '；目标已在运行' : (running ? '' : '；目标停在 halted，要跑串口/boardlab boot 先点「继续运行」')
        refresh(); await fetchSnapshots(item.id)
        return { message: `已标记：${item.title || item.id} 接在 ${board}${done.verify ? `；${done.verify.note}` : ''}${tail}` }
      },
    },
  }
}

function manager(boards: string[], here: string | undefined): any[] {  const body = []
  // The first answer arrives with (or before) the view: say there is nothing only once a read has said so, and say a
  // failed read as one rather than as an empty list.
  if (!read) body.push(text(failed ? '读不到调试器：boardd 暂时没有回答（稍后自动重试）。' : '正在读调试器…', failed ? 'warn' : 'neutral'))
  // A read that failed after one had succeeded: what is shown is the last answer, and it may be out of date.
  else if (failed) body.push(text('读不到调试器：下面是上一次读到的，可能已经不是现在这样（稍后自动重试）。', 'warn'))
  else if (!debuggers.length) body.push(text('还没有调试器。在 boardd.json 里给 jtag-debugger 加上 hosts（id、ssh、tcl、gdb）。', 'warn'))
  // A target list that is empty because its first read has not come back says so, rather than "there are none".
  else if (snapshots.some(item => item.reading) && !snapshots.some(item => (item.targets?.length ?? 0) > 0)) body.push(text('正在读目标和寄存器…', 'neutral'))
  for (const item of debuggers) {
    const snap = snapOf(item.id)
    const attached = item.attached
    // The probe itself went away (unplugged from the bench, or its adapter lost power): OpenOCD still answers, but every
    // target it lists is `tap-disabled`, so nothing can be halted or read. That is said as the debugger being offline,
    // with the button that brings it back, rather than as a board whose harts are all broken.
    const offline = snap?.probe === 'gone'
    const lost = attached && item.gdb === 'lost'
    // OpenOCD could not examine the target (board reset, examination failed, dtmcontrol unreadable): the debugger is
    // lost and needs a verified `重开调试`, even if the old gdb screen is still on screen.
    const unexamined = snap?.examined === false
    const lostText = item.lostReason || snap?.lostReason || 'Remote communication error / Target disconnected'.trim()
    // What to do about a fatal communication error (DM busy / LIBUSB / dmstatus / dtmcontrol / not examined): usually
    // "power-cycle the board, power it first then attach JTAG" — shown prominently, not left for the log.
    const advice = item.advice || snap?.advice || undefined
    body.push({
      kind: 'group', title: item.title || item.id,
      body: [
        ...(offline ? [text(`检测到调试器已掉线：${item.ssh} 上的 OpenOCD 还在，但 JTAG 目标全部是 tap-disabled（${snap?.probeReason ?? 'probe gone'}）——探针被拔下或断电了。插回去后点「重开调试」。`, 'warn')] : []),
        ...(!offline && unexamined ? [text(`目标没有通过 examination（${snap?.lostReason || item.lostReason || 'not examined / Examination failed'}）：板子可能刚复位或还没上电。点「重开调试」会重启 OpenOCD 并等目标真的被识别、gdb 连上为止。`, 'warn')] : []),
        ...(!offline && advice ? [text(`处理建议：${advice}`, 'warn')] : []),
        ...(snap?.tclPaused ? [text('调试会话占用中：周期性快照只读目标表，不发 halt/reg（不会打扰 gdb 和 OpenOCD）。', 'neutral')] : []),
        {
          kind: 'facts', items: [
            { label: '主机', value: { code: item.ssh } },
            ...(item.shellOn ? [{ label: 'gdb 跑在', value: { code: item.shellOn } }] : []),
            { label: '接线', value: attached ? { strong: `已接在 ${attached}` } : { muted: '未接' } },
            ...(attached ? [{ label: '标记者', value: { code: item.holder || '—' } }] : []),
            ...(offline ? [{ label: '调试器', value: { warn: '已掉线（tap-disabled）：检查 JTAG 线，然后点「重开调试」' } }] : []),
            ...(!offline && unexamined ? [{ label: '目标', value: { warn: `未通过 examination：${snap?.lostReason || item.lostReason || 'not examined'}（点「重开调试」）` } }] : []),
            // gdb lost its target (the board was reset, OpenOCD restarted): a button, not a hidden recovery.
            ...(lost && !unexamined ? [{ label: 'gdb', value: { warn: `已断开（${lostText}）：点「重开调试」` } }] : []),
          ],
        },
        // Current mode and actual OpenOCD/gdb settings (#128/#129): shown before attaching too (the wizard carries the
        // same fields), so a person sees what OpenOCD will run and can switch it.
        ...(item.settings && !attached ? [{ kind: 'details', summary: '当前配置与场景（接上前可先切换）', load: async () => settingsBody(item) }] : []),
        // The state tab's material lives here too, so the window is useful before attaching. A K3 has sixteen harts, so
        // the targets are a collapsed list with the worst state first, not a table that pushes the actions off-screen.
        ...(snap && snap.registers && snap.registers.length ? [{
          kind: 'table', columns: [{ key: 'r', title: '寄存器' }, { key: 'v', title: '值' }],
          rows: snap.registers.map(entry => ({ key: entry.label, cells: { r: entry.label, v: { code: entry.value } } })),
        }] : []),
        ...(snap && snap.targets && snap.targets.length ? [{
          kind: 'details', summary: summaryOf(snap.targets),
          load: async () => [{
            kind: 'table', columns: [{ key: 't', title: '目标' }, { key: 's', title: '状态' }],
            rows: [...snap.targets].sort((a, b) => badness(a.state) - badness(b.state) || a.name.localeCompare(b.name))
              .map(target => ({ key: target.name, cells: { t: target.name, s: target.state }, tone: target.state === 'halted' ? 'warn' : 'neutral' })),
          }],
        }] : []),
        // Most harts were not examined (a K3 that only brings one core online): a 1x1 host is the fix, said where the
        // target list is read rather than left for someone to guess from fifteen `unavailable` rows.
        ...(snap?.hint ? [text(snap.hint, 'warn')] : []),
        // Attach/reset leaves the target halted; serial and boardlab boot then fail with a protocol error. Say so where
        // the target state is shown, with the one action that really resumes it (feedback #132/#134).
        // The continue button itself goes in the attached actions row below, where 重开调试 and 拔下 live.
        ...(attached && haltedOf(item, snap) ? [text(HALTED_HINT(item.title || item.id), 'warn')] : []),
        // OpenOCD's own log: the errors a page needs to explain "tap-disabled", "scan chain all ones" are only in it.
        // Collapsed, so the window stays readable; it is read only while it is open.
        ...(attached ? [{ kind: 'details', summary: 'OpenOCD 日志（开着的调试器自己打印的）', load: async () => [logView(item.id)] }] : []),
        ...(attached && item.settings ? [{ kind: 'details', summary: '当前模式与 OpenOCD 实际设置', load: async () => settingsBody(item) }] : []),
        attached
          ? {
              kind: 'actions', actions: [
                ...(haltedOf(item, snap) ? [continueAction(item)] : []),
                {
                  kind: 'action', id: `restart-${item.id}`, label: '重开调试', intent: 'neutral',
                  confirm: { title: '重开调试？', body: '板子复位后，旧的 gdb 连不上、OpenOCD 也不再认目标：配置了启动命令时先停掉 OpenOCD 重新起，再开一个新的 gdb；没配置就只重开 gdb。', action: '重开' },
                  extra: { panel: 'jtag-debugger.panel', veil: '正在重开调试（OpenOCD 与 gdb）…' },
                  run: async () => {
                    const done = await call<{ ok: boolean, openocd?: boolean, gdb?: boolean, note?: string, logTail?: string }>('POST', 'api/jtag/shell/reset', { debugger: item.id })
                    refresh()
                    if (!done.ok) throw new Error(`${done.note || '重开失败'}${done.logTail ? `\nOpenOCD 日志尾部：\n${done.logTail.split('\n').slice(-6).join('\n')}` : ''}`)
                    return { message: done.note ? `已重开；${done.note}` : '已重开（含 OpenOCD）：目标已通过 examination，gdb 已连上' }
                  },
                },
                {
                  kind: 'action', id: `detach-${item.id}`, label: '拔下', intent: 'danger',
                  confirm: { title: `拔下调试器 ${item.title || item.id}？`, body: '会结束它的 gdb/tmux 会话，并停掉它端口上的 OpenOCD（包括手工起的同端口实例），等端口释放后报告清理结果。', action: '拔下' },
                  run: async () => {
                    const done = await call<{ detached?: unknown, cleanup?: CleanupReport }>('POST', 'api/jtag/detach', { debugger: item.id })
                    refresh()
                    const cleanup = done.cleanup
                    if (!cleanup) return { message: '已拔下' }
                    const killed = cleanup.killed.length ? cleanup.killed.map(entry => `${entry.name} pid ${entry.pid}`).join('、') : '无残留进程'
                    if (!cleanup.ok) throw new Error(`已拔下，但没清干净：${cleanup.failures.join('；') || '端口/进程仍被占用'}（已结束：${killed}）`)
                    return { message: `已拔下并清干净（已结束：${killed}）` }
                  },
                },
              ],
            }
          : wizardForm(item, boards, here),
        // Attached: recovery buttons (restart / confirm power cycle / detach cleanup), profiles, segmented dump and
        // named snapshots, and log links. Kept after the actions and in collapsed sections so the manager stays short.
        ...(attached ? [
          { kind: 'details', summary: '恢复：重开 OpenOCD + gdb / 我已断电重上电 / detach 清理', load: async () => [{ kind: 'actions', actions: recoveryActions(item) }] },
          { kind: 'details', summary: '场景 profile（保存 / 加载）', load: async () => profilesBody(item) },
          { kind: 'details', summary: '内存 dump 与命名快照', load: async () => dumpBody(item) },
          { kind: 'details', summary: '日志下载（OpenOCD / gdb，txt / zip）', load: async () => logsBody(item) },
        ] : []),
      ],
    })
  }
  return body
}

export const ui: ModuleUi = {
  module: 'jtag-debugger',
  views(state: PageState, context: ViewContext): View[] {
    void epoch // the read this view was built from: an answer that came since draws now
    begin()
    const boards = (state?.boards ?? []).map(board => board.name)
    const here = context?.board
    // The debugger this page's board is wired to is the one its window carries — a second debugger attached elsewhere
    // must not put its Shell (and its 重开, which stops OpenOCD) in front of this board. With no board page, or none
    // wired here, the first attached one is still offered.
    const attached = debuggers.find(item => item.attached && here && item.attached === here) ?? debuggers.find(item => item.attached)
    // The manager always lists every debugger (what it is attached to, by whom); when one is attached, the window
    // additionally carries its shared GDB shell below.
    const body = manager(boards, here)
    const title = '调试器'
    // Whether this board's debugger lost its probe or its gdb: the title bar then leads with 「重开调试」, the one action
    // that brings it back — a person whose probe was unplugged should not have to hunt for it in the manager.
    const offline = attached ? snapOf(attached.id)?.probe === 'gone' : false
    const unexamined = attached ? snapOf(attached.id)?.examined === false : false
    const broken = attached && (offline || unexamined || attached.gdb === 'lost')
    const toolbar = attached ? [{
      kind: 'actions', actions: [{
        kind: 'action', id: 'restart-bar', label: offline ? '调试器掉线 · 重开' : unexamined ? '目标未识别 · 重开' : attached.gdb === 'lost' ? '已断开 · 重开' : '重开调试', intent: broken ? 'primary' : 'neutral',
        confirm: { title: '重开调试？', body: '板子复位后，旧的 gdb 连不上、OpenOCD 也不再认目标：会先停掉 OpenOCD 重新起（配置了启动命令时），等目标真正通过 examination、新的 gdb 真正连上才算重开成功。', action: '重开' },
        extra: { panel: 'jtag-debugger.panel', veil: '正在重开调试（OpenOCD 与 gdb）…' },
        run: async () => {
          const done = await call<{ ok: boolean, openocd?: boolean, gdb?: boolean, note?: string, logTail?: string }>('POST', 'api/jtag/shell/reset', { debugger: attached.id })
          refresh()
          if (!done.ok) throw new Error(`${done.note || '重开失败'}${done.logTail ? `\nOpenOCD 日志尾部：\n${done.logTail.split('\n').slice(-6).join('\n')}` : ''}`)
          return { message: done.note ? `已重开；${done.note}` : '已重开（含 OpenOCD）：目标已通过 examination，gdb 已连上' }
        },
      }],
    }] : []
    return [{
      id: 'jtag',
      // A resource over the page, not a tab: `floating` asks the frontend to draw it as a window over the page. It is
      // drawn only while a board's own page is open (the debugger is carried to that bench's board), and a frontend
      // that does not float views draws the body as an ordinary page view instead.
      slot: 'page',
      title: '调试器',
      help: 'jtag-debugger/jtag',
      floating: true,
      body: [custom('jtag-debugger.panel', {
        title, icon: 'plug', board: here,
        tabTitle: '管理',
        toolbar,
        // Attached: the window gains a Shell tab (a terminal at the module's own api) beside 管理.
        ...(attached ? { terminal: { api: 'api/jtag/shell', id: attached.id } } : {}),
      }, body)],
    }]
  },
  // The manager shows the latest read whenever the page draws it (the page redraws on boardd's changes and on its own
  // poll); the Shell tab is live over SSE. `begin` owns this module's poll.
  extra: { refresh },
}
