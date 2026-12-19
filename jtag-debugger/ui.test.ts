/**
 * The jtag-debugger page part: a debugger is a *resource over the page*, not a widget inside a board's panel.
 *
 * The view is one `custom('jtag-debugger.panel')` carrying the manager's body; Modern draws it as a floating window
 * (a white plug button, draggable, with a Shell tab), every other frontend draws the body inline. What is checked here
 * is the module's part: an idle debugger offers the form that marks it attached (defaulting to the board whose page it
 * was opened on), an attached one offers 「重开 gdb」 and 「拔下」, and a gdb that lost its target says so.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Element, View } from 'boardlab/ui'

/** Draw the view from a given `/api/jtag/debuggers` answer. */
async function draw(answer: unknown, board?: string): Promise<any> {
  // The module takes `call` from the SDK, which asks boardd over HTTP; this stand-in reads the answer directly.
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(answer)))
  vi.resetModules()
  vi.doMock('boardlab/ui', async () => ({ call: async () => answer, custom: (type: string, data: unknown, fallback: unknown) => ({ kind: 'custom', type, data, fallback }), text: (value: string, tone?: string) => ({ kind: 'text', text: value, tone }) }))
  const { ui, refresh } = await import('./ui.ts')
  // The module reads its answer when the page first draws it; a test reads it directly, as that first view would.
  await refresh()
  const state = { boards: [{ name: 'board-1' }, { name: 'board-2' }], labs: [], modules: [] } as never
  const view = ui.views(state, { board } as never)[0] as View
  return { view, ui }
}

const panelOf = (view: View) => view.body.find(element => element.kind === 'custom') as Extract<Element, { kind: 'custom' }> & { data: Record<string, any> }
const managerOf = (view: View) => panelOf(view).fallback as Element[]
/** The first group for a debugger (the manager groups each one). */
const groupOf = (elements: Element[], title: string) => {
  const group = elements.find(element => element.kind === 'group' && (element as any).title === title) as any
  if (!group) throw new Error(`no group ${title}; have ${elements.map((element: any) => `${element.kind}:${element.title ?? ''}`).join(', ')}`)
  return group
}
const actionsOf = (group: any): any[] => group.body.find((element: any) => element.kind === 'actions')?.actions ?? []
const formOf = (group: any): any => group.body.find((element: any) => element.kind === 'form')

const debuggerAnswer = (over: Record<string, unknown> = {}) => ({
  debuggers: [{ id: 'k3-75', title: '板卡主机上的 J-Link', ssh: 'root@board-host', shellOn: 'pan@build', state: 'idle', attached: null, holder: null, shell: false, gdb: 'idle', ...over }],
  snapshots: [{ host: 'k3-75', reachable: true, halts: 0, targets: [{ name: 'k3.x100.0', state: 'halted' }], registers: [{ label: 'pc', value: '0xffffffff80e56de8' }] }],
})

afterEach(() => { vi.doUnmock('boardlab/ui'); vi.unstubAllGlobals() })

describe('before the first answer', () => {
  it('says it is reading — never that there are none — and starts the read when the page first draws it', async () => {
    const calls: string[] = []
    vi.resetModules()
    vi.doMock('boardlab/ui', async () => ({
      call: async () => { calls.push('read'); return debuggerAnswer() },
      custom: (type: string, data: unknown, fallback: unknown) => ({ kind: 'custom', type, data, fallback }),
      text: (value: string, tone?: string) => ({ kind: 'text', text: value, tone }),
    }))
    const { ui, refresh } = await import('./ui.ts')
    const state = { boards: [{ name: 'board-1' }], labs: [], modules: [] } as never
    // Nothing has been read yet: the first view asks for it and says so, rather than claiming an empty list.
    const first = ui.views(state, {} as never)[0] as View
    expect(JSON.stringify(managerOf(first))).toContain('正在读调试器')
    expect(JSON.stringify(managerOf(first))).not.toContain('还没有调试器')
    await refresh()
    // The view it draws next is built from the answer that arrived.
    for (let i = 0; i < 50 && !calls.length; i++) await new Promise(done => setTimeout(done, 10))
    const next = ui.views(state, {} as never)[0] as View
    expect(() => groupOf(managerOf(next), '板卡主机上的 J-Link')).not.toThrow()
  })
})

describe('an idle debugger', () => {
  it('is offered the form that marks it attached, defaulting to the board the page is on', async () => {
    const { view } = await draw(debuggerAnswer(), 'board-1')
    const manager = managerOf(view)
    const group = groupOf(manager, '板卡主机上的 J-Link')
    const form = formOf(group)
    expect(form.submitLabel).toBe('标记接上')
    // The board whose page was open is the first option, and the initial value.
    const boardField = form.fields.find((field: any) => field.id === 'board')
    expect(boardField.initial).toBe('board-1')
    expect(boardField.options[0].value).toBe('board-1')
  })

  it('tells the window where the shell runs and carries no Shell tab yet', async () => {
    const { view } = await draw(debuggerAnswer(), 'board-1')
    const panel = panelOf(view)
    expect(panel.type).toBe('jtag-debugger.panel')
    expect(panel.data.board).toBe('board-1')
    expect(panel.data.terminal).toBeUndefined()
    // The view floats: it is the page's, not a tab.
    expect(view.floating).toBe(true)
  })
})

describe('an attached debugger', () => {
  it('offers 重开调试 and 拔下, and opens the window on its Shell tab', async () => {
    const { view } = await draw(debuggerAnswer({ state: 'attached', attached: 'board-2', holder: 'user:alice', shell: true, gdb: 'live' }))
    const manager = managerOf(view)
    const group = groupOf(manager, '板卡主机上的 J-Link')
    const labels = actionsOf(group).map((action: any) => action.label)
    expect(labels).toContain('重开调试')
    expect(labels).toContain('拔下')
    expect(panelOf(view).data.terminal).toMatchObject({ api: 'api/jtag/shell', id: 'k3-75' })
  })

  it('says the gdb lost its target, and makes 重开 the obvious action', async () => {
    const { view } = await draw(debuggerAnswer({ state: 'attached', attached: 'board-2', holder: 'u', shell: true, gdb: 'lost' }))
    const panel = panelOf(view)
    const toolbar = panel.data.toolbar as Element[]
    expect(toolbar).toBeTruthy()
    const button = (toolbar[0] as any).actions[0]
    expect(button.label).toContain('已断开')
    expect(button.intent).toBe('primary')
  })
})

describe('a debugger whose probe went away', () => {
  it('says the debugger itself is offline, and makes 重开点名 it in the title bar', async () => {
    // OpenOCD keeps answering after the probe is unplugged; every target it lists is `tap-disabled`. That is the
    // debugger gone, not sixteen broken harts.
    const { view } = await draw({
      debuggers: [{ id: 'k3-75', title: 'J-Link', ssh: 'root@h', state: 'attached', attached: 'board-2', holder: 'u', shell: true, gdb: 'live' }],
      snapshots: [{ host: 'k3-75', reachable: true, probe: 'gone', probeReason: 'tap-disabled', halts: 1,
        targets: [{ name: 'k3.x100.0', state: 'tap-disabled' }, { name: 'k3.a100.15', state: 'tap-disabled' }], registers: [] }],
    })
    const manager = managerOf(view)
    expect(JSON.stringify(manager)).toContain('检测到调试器已掉线')
    const group = groupOf(manager, 'J-Link')
    // The facts line carries it too, for a window whose warning was scrolled past.
    expect(JSON.stringify(group.body.find((element: any) => element.kind === 'facts'))).toContain('tap-disabled')
    const button = ((panelOf(view).data.toolbar as Element[])[0] as any).actions[0]
    expect(button.label).toContain('掉线')
    expect(button.intent).toBe('primary')
  })

  it('does not call a debugger offline while its targets answer', async () => {
    const { view } = await draw(debuggerAnswer({ state: 'attached', attached: 'board-2', holder: 'u', shell: true, gdb: 'live' }))
    expect(JSON.stringify(managerOf(view))).not.toContain('检测到调试器已掉线')
  })
})

describe('a target OpenOCD could not examine', () => {
  it('says so with the OpenOCD reason, makes 重开 primary, and offers 1x1 when most harts are unavailable', async () => {
    const { view } = await draw({
      debuggers: [{ id: 'k3-75', title: 'J-Link', ssh: 'root@h', state: 'attached', attached: 'board-2', holder: 'u', shell: true, gdb: 'lost', lostReason: 'Error: [k3.x100.0] not examined' }],
      snapshots: [{ host: 'k3-75', reachable: true, examined: false, unavailable: 4, hint: '多数目标未识别（4/4）：若这块板只 online 一个核，hosts 项配 cores: "1x1"', lostReason: 'Error: [k3.x100.0] not examined',
        targets: [{ name: 'k3.x100.0', state: 'unknown' }, { name: 'k3.x100.1', state: 'unavailable' }], registers: [] }],
    })
    const manager = managerOf(view)
    expect(JSON.stringify(manager)).toContain('目标没有通过 examination')
    expect(JSON.stringify(manager)).toContain('not examined')
    expect(JSON.stringify(manager)).toContain('cores: \\"1x1\\"')
    const button = ((panelOf(view).data.toolbar as Element[])[0] as any).actions[0]
    expect(button.label).toContain('目标未识别')
    expect(button.intent).toBe('primary')
  })
})

describe('a fatal communication error (feedback #126)', () => {
  it('shows the advice to power-cycle the board and says when the snapshot is paused for a session', async () => {
    const { view } = await draw({
      debuggers: [{ id: 'k3-75', title: 'J-Link', ssh: 'root@h', state: 'attached', attached: 'board-2', holder: 'u', shell: true, gdb: 'lost',
        lostReason: 'Error: Timed out after 5s waiting for busy to go low', advice: '请断电重上电（必要时重新插 JTAG 线）' }],
      snapshots: [{ host: 'k3-75', reachable: true, examined: false, tclPaused: true,
        targets: [{ name: 'k3.x100.0', state: 'unknown' }], registers: [] }],
    })
    const manager = managerOf(view)
    expect(JSON.stringify(manager)).toContain('处理建议：请断电重上电')
    expect(JSON.stringify(manager)).toContain('调试会话占用中')
    const button = ((panelOf(view).data.toolbar as Element[])[0] as any).actions[0]
    expect(button.intent).toBe('primary')
  })
})

describe('two debuggers, two boards', () => {
  it('opens the one wired to *this* board, so its 重开 does not reset the other board', async () => {
    const { view } = await draw({
      debuggers: [
        { id: 'k3-75', title: 'A', ssh: 'root@a', state: 'attached', attached: 'board-1', holder: 'u', shell: true, gdb: 'live' },
        { id: 'k3-76', title: 'B', ssh: 'root@b', state: 'attached', attached: 'board-2', holder: 'u', shell: true, gdb: 'live' },
      ],
      snapshots: [],
    }, 'board-2')
    // The Shell tab and the 重开 in the title bar are board-2's debugger.
    expect(panelOf(view).data.terminal).toMatchObject({ api: 'api/jtag/shell', id: 'k3-76' })
    const toolbar = panelOf(view).data.toolbar as Element[]
    expect((toolbar[0] as any).actions[0].id).toBe('restart-bar')
  })

  it('falls back to the first attached one with no board page in hand', async () => {
    const { view } = await draw({
      debuggers: [
        { id: 'k3-75', title: 'A', ssh: 'root@a', state: 'attached', attached: 'board-1', holder: 'u', shell: true, gdb: 'live' },
        { id: 'k3-76', title: 'B', ssh: 'root@b', state: 'idle', attached: null, holder: null, shell: false, gdb: 'idle' },
      ],
      snapshots: [],
    })
    expect(panelOf(view).data.terminal).toMatchObject({ id: 'k3-75' })
  })
})


describe('detach reports its cleanup (feedback #127)', () => {
  it('says which processes were ended, and refuses to claim success when a port is still held', async () => {
    const calls: Array<{ path: string, body: unknown }> = []
    let detachAnswer: unknown = { detached: { board: 'board-2' }, cleanup: { ok: true, killed: [{ pid: 4242, name: 'openocd' }, { pid: 675004, name: 'openocd' }], stopped: ['tmux 会话'], failures: [], occupied: [] } }
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(debuggerAnswer({ state: 'attached', attached: 'board-2', holder: 'u', shell: true, gdb: 'live' }))))
    vi.resetModules()
    vi.doMock('boardlab/ui', async () => ({
      call: async (method: string, path: string, body?: unknown) => { calls.push({ path, body }); return path === 'api/jtag/detach' ? detachAnswer : debuggerAnswer({ state: 'attached', attached: 'board-2', holder: 'u', shell: true, gdb: 'live' }) },
      custom: (type: string, data: unknown, fallback: unknown) => ({ kind: 'custom', type, data, fallback }),
      text: (value: string, tone?: string) => ({ kind: 'text', text: value, tone }),
    }))
    const { ui, refresh } = await import('./ui.ts')
    await refresh()
    const state = { boards: [{ name: 'board-1' }, { name: 'board-2' }], labs: [], modules: [] } as never
    const view = ui.views(state, { board: 'board-2' } as never)[0] as View
    const detach = actionsOf(groupOf(managerOf(view), '板卡主机上的 J-Link')).find((action: any) => action.label === '拔下')
    expect(JSON.stringify(detach.confirm)).toContain('OpenOCD')
    const ok = await detach.run({})
    expect(ok.message).toContain('已拔下并清干净')
    expect(ok.message).toContain('openocd pid 4242')
    expect(calls.some(item => item.path === 'api/jtag/detach')).toBe(true)
    // A port still held: the action fails and names the PID, rather than saying 已拔下.
    detachAnswer = { detached: { board: 'board-2' }, cleanup: { ok: false, killed: [], stopped: [], failures: ['端口仍被占用：3340（openocd pid 4242）'], occupied: [{ port: '3340', pids: [4242] }] } }
    await expect(detach.run({})).rejects.toThrow(/没清干净.*4242/)
  })
})

describe('the snapshot', () => {
  it('shows the registers while halted, and the many targets behind one summary line', async () => {
    const { view } = await draw(debuggerAnswer())
    const group = groupOf(managerOf(view), '板卡主机上的 J-Link')
    const tables = group.body.filter((element: any) => element.kind === 'table')
    expect(tables.length).toBe(1)
    expect(tables[0].rows[0].cells.r).toBe('pc')
    // Sixteen harts do not get sixteen rows in the manager: a collapsed list says how many, and opens to the table.
    const details = group.body.find((element: any) => element.kind === 'details')
    expect(details.summary).toContain('目标 1 个')
    expect(details.summary).toContain('halted 1')
    const opened = await details.load()
    expect(opened[0].rows[0].cells.t).toBe('k3.x100.0')
  })

  it('reads when a board page opens it, not only on the poll', async () => {
    const calls: string[] = []
    vi.resetModules()
    vi.doMock('boardlab/ui', async () => ({
      call: async () => { calls.push('read'); return debuggerAnswer() },
      custom: (type: string, data: unknown, fallback: unknown) => ({ kind: 'custom', type, data, fallback }),
      text: (value: string, tone?: string) => ({ kind: 'text', text: value, tone }),
    }))
    const { ui } = await import('./ui.ts')
    const state = { boards: [{ name: 'board-1' }], labs: [], modules: [] } as never
    ui.views(state, { board: 'board-1' } as never)
    for (let i = 0; i < 50 && !calls.length; i++) await new Promise(done => setTimeout(done, 5))
    expect(calls.length).toBeGreaterThan(0)
  })

  it('puts a halted hart above a running one, so what is stuck is what is read first', async () => {
    const { view } = await draw({
      debuggers: [{ id: 'k3-75', title: 'J-Link', ssh: 'root@h', state: 'attached', attached: 'b', holder: 'u', shell: true, gdb: 'live' }],
      snapshots: [{ host: 'k3-75', reachable: true, halts: 0, targets: [{ name: 'k3.x100.0', state: 'running' }, { name: 'k3.x100.1', state: 'halted' }], registers: [] }],
    })
    const details = groupOf(managerOf(view), 'J-Link').body.find((element: any) => element.kind === 'details')
    const rows = (await details.load())[0].rows
    expect(rows.map((row: any) => row.cells.t)).toEqual(['k3.x100.1', 'k3.x100.0'])
  })
})
