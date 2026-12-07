/**
 * The tool set's part of the page: on a board, one section where a person picks a tool (its own modules put them here)
 * and runs it, reading the run's output as it comes.
 *
 * The list comes from this module's own part of boardd's state (`tools`, with the last `runs`), so a page needs no
 * request to draw it; running a tool is one request whose output streams back line by line, and the last line says how
 * it ended. Each tool names the module that brought it, so a page leads with what the tool does and only says where it
 * comes from when the same title comes from two places.
 */
import { job, stream, text, type Element, type ModuleUi, type PageState, type View, type ViewContext } from 'boardlab/ui'

interface ToolInfo { module: string, id: string, title: string, about: string | null, locks: boolean }
interface RunInfo { board: string, module: string, tool: string, title: string, lines: string[], ok: boolean, message: string, error: string | null, at: string, endedAt: string, actor: string }
const when = (iso: string) => new Date(iso).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })

export const ui: ModuleUi = {
  module: 'boardtoolset',
  own: (state: unknown): Record<string, unknown> => ((state as { boardtoolset?: { tools?: ToolInfo[], runs?: RunInfo[] } }).boardtoolset ?? {}) as Record<string, unknown>,
  views(state: PageState, context: ViewContext): View[] {
    const board = context.board ? state.boards.find(item => item.name === context.board) : undefined
    if (!board) return []
    const own = (context.own ?? {}) as { tools?: ToolInfo[], runs?: RunInfo[] }
    const tools = own.tools ?? []
    const last = (own.runs ?? []).find(run => run.board === board.name) ?? null
    // The tools' titles decide the list; one module's id is only said when two tools read alike.
    const same = (title: string) => tools.filter(tool => tool.title === title).length > 1
    const body: Element[] = []
    if (!tools.length) {
      body.push(text('还没有工具。工具由各自的模块注册到这里（串口免密登录、读芯片 DRO……）：装了提供工具的模块，它就会出现在这里。', 'neutral'))
    } else {
      body.push({
        kind: 'form', submitLabel: '运行',
        note: '在板子上跑一个工具：要在板子上打字或加载程序的工具会自己拿这把锁（用完放回），只读的不用。',
        fields: [{
          kind: 'choice', id: 'tool', label: '工具',
          options: [{ value: '', label: '选择要运行的工具' }, ...tools.map(tool => ({
            value: `${tool.module}/${tool.id}`,
            label: `${tool.title}${same(tool.title) ? `（${tool.module}）` : ''}${tool.locks ? '' : ' · 只读'}`,
          }))],
        }],
        submit: job('run', '运行', async (values, sink, signal) => {
          const name = String(values.tool ?? '')
          if (!name) throw new Error('先选一个工具')
          const answer = await stream('api/boardtoolset/run', { board: board.name, tool: name }, sink, signal)
          return answer.message
        }),
      })
    }
    if (last) {
      body.push({
        kind: 'details', summary: `上次：${last.title} · ${last.ok ? '成功' : '没有做成'}（${when(last.endedAt)} 由 ${last.actor}）`,
        load: async () => [text(last.lines.length ? last.lines.join('\n') : last.message || '（没有输出）', last.ok ? 'neutral' : 'warn')],
      })
    }
    return [{ id: 'boardtoolset-board', slot: 'board', title: '工具集', body }]
  },
}
