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

interface Debugger { id: string, title: string, ssh: string, shellOn?: string, state: string, attached: string | null, holder: string | null, shell: boolean, gdb?: 'live' | 'lost' | 'starting' | 'idle', lostReason?: string, advice?: string, diagnosis?: string }
interface CleanupReport { ok: boolean, killed: Array<{ pid: number, name: string }>, stopped: string[], failures: string[], occupied: Array<{ port: string, pids: number[] }> }
interface Snapshot { host: string, reachable: boolean, reason?: string | null, reading?: boolean, probe?: 'gone' | null, probeReason?: string | null, examined?: boolean, unavailable?: number, hint?: string | null, lostReason?: string | null, advice?: string | null, tclPaused?: boolean, targets: Array<{ name: string, state: string }>, registers: Array<{ label: string, value: string }> }

let debuggers: Debugger[] = []
let snapshots: Snapshot[] = []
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
        // OpenOCD's own log: the errors a page needs to explain "tap-disabled", "scan chain all ones" are only in it.
        // Collapsed, so the window stays readable; it is read only while it is open.
        ...(attached ? [{ kind: 'details', summary: 'OpenOCD 日志（开着的调试器自己打印的）', load: async () => [logView(item.id)] }] : []),
        attached
          ? {
              kind: 'actions', actions: [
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
          : {
              kind: 'form',
              submitLabel: '标记接上',
              fields: [
                // The board whose page the person is on is the obvious answer: attaching it to this bench's board.
                { kind: 'choice', id: 'board', label: '接在哪块板子', initial: here && boards.includes(here) ? here : undefined,
                  options: (here && boards.includes(here) ? [here, ...boards.filter(name => name !== here)] : boards).map(name => ({ value: name, label: name })) },
                { kind: 'text', id: 'purpose', label: '用途', placeholder: '看启动流程 / 调内核 panic…' },
              ],
              submit: {
                kind: 'action', id: `attach-${item.id}`, label: '标记接上', intent: 'primary',
                run: async (values: Values) => {
                  const board = String(values.board || '')
                  if (!board) throw new Error('先选一块板子')
                  await call('POST', 'api/jtag/attach', { debugger: item.id, board, purpose: String(values.purpose || 'JTAG 调试') })
                  refresh()
                  return { message: `已标记：${item.title || item.id} 接在 ${board}` }
                },
              },
            },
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
