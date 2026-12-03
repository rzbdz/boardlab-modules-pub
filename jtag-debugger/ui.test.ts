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
  const { ui } = await import('./ui.ts')
  await new Promise(done => setTimeout(done, 10))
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
  debuggers: [{ id: 'k3-75', title: '10.0.0.75 上的 J-Link', ssh: 'root@10.0.0.75', shellOn: 'pan@build', state: 'idle', attached: null, holder: null, shell: false, gdb: 'idle', ...over }],
  snapshots: [{ host: 'k3-75', reachable: true, targets: [{ name: 'k3.x100.0', state: 'halted' }], registers: [{ label: 'pc', value: '0xffffffff80e56de8' }] }],
})

afterEach(() => { vi.doUnmock('boardlab/ui'); vi.unstubAllGlobals() })

describe('an idle debugger', () => {
  it('is offered the form that marks it attached, defaulting to the board the page is on', async () => {
    const { view } = await draw(debuggerAnswer(), 'board-1')
    const manager = managerOf(view)
    const group = groupOf(manager, '10.0.0.75 上的 J-Link')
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
    const group = groupOf(manager, '10.0.0.75 上的 J-Link')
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

describe('the snapshot', () => {
  it('shows the first target and its registers while halted', async () => {
    const { view } = await draw(debuggerAnswer())
    const group = groupOf(managerOf(view), '10.0.0.75 上的 J-Link')
    const tables = group.body.filter((element: any) => element.kind === 'table')
    expect(tables.length).toBe(2)
    expect(tables[0].rows[0].cells.r).toBe('pc')
    expect(tables[1].rows[0].cells.t).toBe('k3.x100.0')
  })
})
