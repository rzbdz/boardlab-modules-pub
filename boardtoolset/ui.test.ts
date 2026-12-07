/**
 * The tool set's part of the page: one section on a board. It carries the tools' own modules put here (`login-disable`
 * its console login, a vendor's module its DRO reader), a form that picks one and runs it, and the last run on this
 * board with its output.
 *
 * The tools and the last runs are this module's own part of boardd's state, so the section draws without a request of
 * its own; a run is one request whose output streams back line by line, and its last line says how it ended.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

/** Draw the view from a given board and the module's own state. */
async function draw(own: unknown, board?: string) {
  vi.resetModules()
  vi.doMock('boardlab/ui', async () => ({
    call: async () => ({}),
    job: (id: string, label: string, start: unknown, extra: unknown = {}) => ({ kind: 'job', id, label, start, ...(extra as object) }),
    stream: async () => ({ ok: true, message: '完成' }),
    text: (value: string, tone?: string) => ({ kind: 'text', text: value, tone }),
  }))
  const { ui } = await import('./ui.ts')
  const state = { boards: [{ name: 'board-1' }, { name: 'board-2' }], labs: [], modules: [{ id: 'boardtoolset', title: '板子工具集' }] }
  return ui.views(state as never, { board, own } as never)
}

afterEach(() => { vi.doUnmock('boardlab/ui') })

const bodyOf = (views: Awaited<ReturnType<typeof draw>>) => (views[0] as { body: any[] }).body
const tools = [
  { module: 'login-disable', id: 'console-login', title: '串口免密登录', about: null, locks: true },
  { module: 'login-disable', id: 'console-login-restore', title: '还原串口登录', about: null, locks: true },
  { module: 'k3-firmware', id: 'dro', title: '读 DRO', about: null, locks: true },
]

describe('the tool set on a board', () => {
  it('offers every module\'s tools in one list, with the ones that only look saying so', async () => {
    const body = bodyOf(await draw({ tools: [...tools, { module: 'm', id: 'peek', title: '看一眼', about: null, locks: false }] }, 'board-1'))
    const form = body.find(element => element.kind === 'form')
    expect(form.submitLabel).toBe('运行')
    const choice = form.fields.find((field: any) => field.id === 'tool')
    expect(choice.label).toBe('工具')
    // The first option asks for a tool; each tool is picked by `module/tool`, never by a bare id that two modules may share.
    expect(choice.options[0]).toEqual({ value: '', label: '选择要运行的工具' })
    expect(choice.options.slice(1).map((option: any) => option.value)).toEqual(['login-disable/console-login', 'login-disable/console-login-restore', 'k3-firmware/dro', 'm/peek'])
    // A title from two modules names the module; a read-only tool says so.
    expect(choice.options[4].label).toContain('看一眼')
    expect(choice.options[4].label).toContain('只读')
    expect(choice.options[1].label).not.toContain('login-disable')
  })

  it('names the module when two tools read alike', async () => {
    const body = bodyOf(await draw({ tools: [
      { module: 'one', id: 'x', title: '读 DRO', about: null, locks: true },
      { module: 'two', id: 'x', title: '读 DRO', about: null, locks: true },
    ] }, 'board-1'))
    const form = body.find(element => element.kind === 'form')
    const labels = form.fields[0].options.slice(1).map((option: any) => option.label)
    expect(labels).toEqual(['读 DRO（one）', '读 DRO（two）'])
  })

  it('runs the chosen tool and shows its answer, and says what the last run on this board was', async () => {
    const body = bodyOf(await draw({
      tools,
      runs: [{ board: 'board-2', module: 'k3-firmware', tool: 'dro', title: '读 DRO', lines: ['别处'], ok: true, message: '', error: null, at: '2026-12-07T10:00:00Z', endedAt: '2026-12-07T10:00:00Z', actor: 'user:dana' },
        { board: 'board-1', module: 'login-disable', tool: 'console-login', title: '串口免密登录', lines: ['拿到了 board-1 的锁', '免密生效了'], ok: true, message: '免密生效了', error: null, at: '2026-12-07T09:00:00Z', endedAt: '2026-12-07T09:00:00Z', actor: 'claude:task-1' }],
    }, 'board-1'))
    // Running asks boardd for this board and the chosen tool; its output is the page's to stream.
    const form = body.find(element => element.kind === 'form')
    expect(form.submit.kind).toBe('job')
    await form.submit.start({ tool: 'login-disable/console-login' }, { line: () => {}, progress: () => {} }, new AbortController().signal)
    // The last run is this board's own, not another board's, with what it printed behind a click.
    const last = body.find(element => element.kind === 'details')
    expect(last.summary).toContain('串口免密登录')
    expect(last.summary).toContain('成功')
    const opened = await last.load()
    expect(opened[0].text).toContain('免密生效了')
  })

  it('says how to get tools when none is registered, rather than showing an empty form', async () => {
    const body = bodyOf(await draw({ tools: [], runs: [] }, 'board-1'))
    expect(body[0].kind).toBe('text')
    expect(body[0].text).toContain('还没有工具')
    expect(body.some(element => element.kind === 'form')).toBe(false)
  })

  it('is drawn on a board\'s page only', async () => {
    expect(await draw({ tools }, undefined)).toEqual([])
  })
})
