// No DOM: the test draws nothing, it reads the elements a view returns and the parser's output.
/**
 * The chat window's own part: what a person sees of a conversation, and how a message's Markdown becomes `Rich`.
 *
 * The views are computed here (a module's `ui.ts` is handed the page state and returns elements), so the test needs no
 * page: it checks the conversation, the box to say something (disabled when nobody listens), the toolbar action, and
 * the parse that keeps a message text (never HTML).
 */
import { describe, expect, it } from 'vitest'
import { chat } from './index.ts'
import { richText, ui } from './ui.ts'

const page = (sessions: Array<Record<string, unknown>>, agents = sessions.filter(item => item.agent).length) =>
  ({ you: 'user:dana', chat: { sessions, agents }, modules: [{ id: 'chat', title: '和 agent 对话' }] }) as never

const session = (over: Record<string, unknown> = {}) => ({
  name: 'release-check', title: '刷机前', openedAt: '2026-12-09T10:00:00.000Z', openedBy: 'user:dana', closed: false, closedAt: null,
  agent: 'claude:abc', person: 'user:dana', messages: [], ...over,
})

describe('the chat window', () => {
  it('offers a window before a conversation exists to start one, and draws the conversation once there is one', () => {
    // No conversation yet: the window is still there, because it is where a person starts one.
    const empty = ui.views(page([]), {})
    expect(empty).toHaveLength(1)
    const starter = (empty[0]!.body[0] as { fallback: Array<{ kind: string, submit?: { label?: string } }> }).fallback.find(item => item.kind === 'form')
    expect(starter).toMatchObject({ submit: { label: '开始' } })
    const [view] = ui.views(page([session({ messages: [{ id: 1, at: '2026-12-09T10:00:00.000Z', by: 'person', holder: 'user:dana', text: '看看 `pc`' }] })]), {})
    expect(view).toMatchObject({ id: 'chat', slot: 'page', floating: true })
    const element = view!.body[0] as { kind: string, type: string, data: { title: string, agent: string }, fallback: Array<{ kind: string, text: unknown }> }
    expect(element.kind).toBe('custom')
    expect(element.type).toBe('chat.panel')
    expect(element.data).toMatchObject({ title: '刷机前', agent: 'claude:abc' })
    // The fallback is the conversation itself: the person's words, drawn as rich text with inline code.
    const said = element.fallback.find(item => item.kind === 'text' && Array.isArray(item.text) && (item.text as unknown[]).some(part => typeof part === 'object' && part !== null && 'code' in part))
    expect(said).toBeTruthy()
  })

  it('offers the box only while an agent listens, and the toolbar closes the conversation', () => {
    const listening = ui.views(page([session()]), {})[0]!.body[0] as { fallback: Array<{ kind: string, fields?: Array<{ disabled?: boolean }>, note?: string }> }
    const form = listening.fallback.find(item => item.kind === 'form')
    expect(form).toMatchObject({ submitLabel: '说' })
    expect(form!.fields![0]!.disabled).toBeUndefined()
    expect(form!.note).toContain('claude:abc')

    const alone = ui.views(page([session({ agent: null })]), {})[0]!.body[0] as { fallback: Array<{ kind: string, fields?: Array<{ disabled?: boolean }> }> }
    expect(alone.fallback.find(item => item.kind === 'form')!.fields![0]!.disabled).toBe(true)
    // A closed conversation has no box at all, and no toolbar action to close it again.
    const closed = ui.views(page([session({ closed: true })]), {})[0]!.body[0] as { fallback: Array<{ kind: string }>, data: { closed: boolean, toolbar: unknown[] } }
    expect(closed.fallback.find((item: { kind: string }) => item.kind === 'form')).toBeUndefined()
    expect(closed.data.closed).toBe(true)
    expect(closed.data.toolbar).toHaveLength(0)
  })

  it('parses Markdown into rich text: inline code, bold, links, and a fenced block as code — never HTML', () => {
    const rich = richText('看 `pc` 和 **mcause**\n[日志](https://sw1.dc.example/boardlab/)\n```\nboardlab jtag regs k3\n```\n<script>alert(1)</script>')
    expect(Array.isArray(rich)).toBe(true)
    const parts = rich as Array<unknown>
    expect(parts).toContainEqual({ code: 'pc' })
    expect(parts).toContainEqual({ strong: 'mcause' })
    expect(parts).toContainEqual({ link: '日志', href: 'https://sw1.dc.example/boardlab/' })
    expect(parts).toContainEqual({ code: 'boardlab jtag regs k3' })
    // The last line is text, angle brackets and all: the page's renderer never takes HTML from a message.
    expect(parts.join('')).toContain('<script>alert(1)</script>')
    // A link that is not http(s)/relative/route stays text, so a `javascript:` URL cannot become an anchor.
    expect(richText('[点我](javascript:alert(1))') as Array<unknown>).toContain('点我 (javascript:alert(1))')
  })

  it('names the module it belongs to, so a page hands it only its own state', () => {
    expect(ui.module).toBe(chat.id)
    expect(ui.own!({ chat: { sessions: [session()], agents: 1 } })).toMatchObject({ agents: 1 })
    expect(ui.own!({})).toEqual({})
  })
})
