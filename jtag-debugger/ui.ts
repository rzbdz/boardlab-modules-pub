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

interface Debugger { id: string, title: string, ssh: string, shellOn?: string, state: string, attached: string | null, holder: string | null, shell: boolean, gdb?: 'live' | 'lost' | 'idle' }
interface Snapshot { host: string, reachable: boolean, reason?: string | null, targets: Array<{ name: string, state: string }>, registers: Array<{ label: string, value: string }> }

let debuggers: Debugger[] = []
let snapshots: Snapshot[] = []
let read = false
let reading = false

function refresh() {
  if (reading) return
  reading = true
  call('GET', 'api/jtag/debuggers')
    .then(got => { const answer = got as { debuggers?: Debugger[], snapshots?: Snapshot[] }; debuggers = answer.debuggers || []; snapshots = answer.snapshots || []; read = true })
    .catch(() => {})
    .finally(() => { reading = false })
}
refresh()
setInterval(refresh, 6000)

function snapOf(id: string) { return snapshots.find(item => item.host === id) }


function manager(boards: string[], here: string | undefined): any[] {
  const body = []
  // Before the first answer, say it is reading; only say there are none once a read has said so.
  if (!read) body.push(text('正在读调试器…', 'neutral'))
  else if (!debuggers.length) body.push(text('还没有调试器。在 boardd.json 里给 jtag-debugger 加上 hosts（id、ssh、tcl、gdb）。', 'warn'))
  for (const item of debuggers) {
    const snap = snapOf(item.id)
    const attached = item.attached
    body.push({
      kind: 'group', title: item.title || item.id,
      body: [
        {
          kind: 'facts', items: [
            { label: '主机', value: { code: item.ssh } },
            ...(item.shellOn ? [{ label: 'gdb 跑在', value: { code: item.shellOn } }] : []),
            { label: '接线', value: attached ? { strong: `已接在 ${attached}` } : { muted: '未接' } },
            ...(attached ? [{ label: '标记者', value: { code: item.holder || '—' } }] : []),
            // gdb lost its target (the board was reset, OpenOCD restarted): a button, not a hidden recovery.
            ...(attached && item.gdb === 'lost' ? [{ label: 'gdb', value: { warn: '已断开（目标没了）：点「重开 gdb」' } }] : []),
          ],
        },
        // The state tab's material lives here too, so the window is useful before attaching.
        ...(snap && snap.registers && snap.registers.length ? [{
          kind: 'table', columns: [{ key: 'r', title: '寄存器' }, { key: 'v', title: '值' }],
          rows: snap.registers.map(entry => ({ key: entry.label, cells: { r: entry.label, v: { code: entry.value } } })),
        }] : []),
        ...(snap && snap.targets && snap.targets.length ? [{
          kind: 'table', columns: [{ key: 't', title: '目标' }, { key: 's', title: '状态' }],
          rows: snap.targets.map(target => ({ key: target.name, cells: { t: target.name, s: target.state }, tone: target.state === 'halted' ? 'warn' : 'neutral' })),
        }] : []),
        attached
          ? {
              kind: 'actions', actions: [
                {
                  kind: 'action', id: `restart-${item.id}`, label: '重开调试', intent: 'neutral',
                  confirm: { title: '重开 gdb？', body: '板子复位或 OpenOCD 重启之后，旧的 gdb 已经连不上了；重开一个新的、连上现在这个目标。OpenOCD 本身不动。', action: '重开' },
                  run: async () => { const done = await call<{ note?: string }>('POST', 'api/jtag/shell/reset', { debugger: item.id }); refresh(); return { message: done.note ? `gdb 已重开；${done.note}` : '已重开（含 OpenOCD）' } },
                },
                {
                  kind: 'action', id: `detach-${item.id}`, label: '拔下', intent: 'danger',
                  confirm: { title: `拔下调试器 ${item.title || item.id}？`, body: '它的 gdb shell 会结束，板子锁仍然是你的。', action: '拔下' },
                  run: async () => { await call('POST', 'api/jtag/detach', { debugger: item.id }); refresh(); return { message: '已拔下' } },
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
    const boards = (state?.boards ?? []).map(board => board.name)
    const here = context?.board
    const attached = debuggers.find(item => item.attached)
    // The manager always lists every debugger (what it is attached to, by whom); when one is attached, the window
    // additionally carries its shared GDB shell below.
    const body = manager(boards, here)
    const title = '调试器'
    // The window's title bar carries the one action a person reaches for when the board was reset under them.
    const toolbar = attached ? [{
      kind: 'actions', actions: [{
        kind: 'action', id: 'restart-bar', label: attached.gdb === 'lost' ? '已断开 · 重开' : '重开调试', intent: attached.gdb === 'lost' ? 'primary' : 'neutral',
        confirm: { title: '重开调试？', body: '板子复位后，旧的 gdb 连不上、OpenOCD 也不再认目标：会先停掉 OpenOCD 重新起（配置了启动命令时），再开一个新的 gdb。', action: '重开' },
        run: async () => { const done = await call<{ note?: string }>('POST', 'api/jtag/shell/reset', { debugger: attached.id }); refresh(); return { message: done.note ? `gdb 已重开；${done.note}` : '已重开（含 OpenOCD）' } },
      }],
    }] : []
    return [{
      id: 'jtag',
      // A resource over the page, not a board's own panel: `floating` asks the frontend to draw it over the page (no
      // tab of its own) — the debugger belongs to no board until it is attached. A frontend that does not draw the
      // panel still shows the body as an ordinary page view.
      slot: 'page',
      title: '调试器',
      help: 'jtag-debugger/jtag',
      floating: true,
      body: [custom('jtag-debugger.panel', {
        title, icon: 'plug', board: here,
        tabTitle: '管理',
        toolbar,
        // Attached: the window gains a Shell tab (a terminal at the module's own api) beside 管理 and 状态.
        ...(attached ? { terminal: { api: 'api/jtag/shell', id: attached.id } } : {}),
      }, body)],
    }]
  },
  extra: { everyMs: 4000, refresh },
}
