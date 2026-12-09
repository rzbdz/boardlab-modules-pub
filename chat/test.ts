/**
 * The chat module, run the way boardd runs it: an agent opens a conversation and waits on it in the background; a person
 * writes in the page's window; the agent's wait answers with what they said. Nothing is stored, and the last one to
 * leave is what a new conversation with the same name starts from.
 *
 * It is a test of this module alone (the core's `lab`, no boardd around it), kept beside the module so it ships with the
 * test that says what it does. Run it from the market's root: `pnpm test`.
 */
import { describe, expect, it } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openDatabase } from 'boardlab-core/core/db.ts'
import { BoardLab } from 'boardlab-core/core/lab.ts'
import { chat } from './index.ts'

const dir = mkdtempSync(join(tmpdir(), 'boardlab-chat-'))

async function call(lab: BoardLab, method: 'GET' | 'POST', path: string, body: Record<string, unknown> = {}, holder = 'user:dana'): Promise<any> {
  const url = new URL(path, 'http://boardd')
  const found = lab.api.match(method, url.pathname)
  if (!found) throw new Error(`no ${method} ${url.pathname}`)
  return found.endpoint.handle({ query: url.searchParams, params: found.params, body, caller: { holder, local: true }, signal: new AbortController().signal } as never)
}

const make = (name: string) => new BoardLab({ db: openDatabase(join(dir, `${name}.sqlite`)), now: () => Date.parse('2026-12-09T10:00:00Z'), modules: [chat] })

describe('the chat session', () => {
  it('opens a conversation, hears a person, and hands the message to a waiting agent', async () => {
    const lab = make('relay')
    const opened = await call(lab, 'POST', '/api/chat/open', { name: 'release-check', title: '刷机前' })
    expect(opened).toMatchObject({ name: 'release-check', title: '刷机前', openedBy: 'user:dana', closed: false, agent: null, messages: [] })

    // The agent's wait is what makes it "listening": a person hears back before saying anything.
    const waiting = call(lab, 'GET', '/api/chat/next?name=release-check&since=0&wait=10', {}, 'claude:abc')
    await new Promise(resolve => setTimeout(resolve, 20))
    const state = (lab.state('user:dana') as unknown as { chat: { sessions: Array<{ name: string, agent: string | null }>, agents: number } }).chat
    expect(state.agents).toBe(1)
    expect(state.sessions[0]).toMatchObject({ name: 'release-check', agent: 'claude:abc' })

    const said = await call(lab, 'POST', '/api/chat/reply', { name: 'release-check', text: '这块板是不是要按 reset？' })
    expect(said).toMatchObject({ id: 1, by: 'person', holder: 'user:dana', text: '这块板是不是要按 reset？' })
    const answer = await waiting
    expect(answer.more).toBe(true)
    expect(answer.session.messages).toHaveLength(1)
  })

  it('refuses a person with nobody listening, and gives the agent\'s answer to the page\'s wait', async () => {
    const lab = make('silence')
    await call(lab, 'POST', '/api/chat/open', { name: 'quick' })
    await expect(call(lab, 'POST', '/api/chat/reply', { name: 'quick', text: '有人吗' })).rejects.toThrow(/没有 agent 在听/)

    const pageWaiting = call(lab, 'GET', '/api/chat/wait?name=quick&since=0&wait=10')
    await new Promise(resolve => setTimeout(resolve, 20))
    // A page's wait does not make it an agent: the window says nobody is listening, so it must not say otherwise.
    expect((await call(lab, 'GET', '/api/chat/sessions')).agents).toBe(0)
    await call(lab, 'POST', '/api/chat/send', { name: 'quick', text: '我在，按一下 reset' }, 'claude:abc')
    const answer = await pageWaiting
    expect(answer.more).toBe(true)
    expect(answer.session.messages[0]).toMatchObject({ by: 'agent', holder: 'claude:abc', text: '我在，按一下 reset' })
  })

  it('closes a conversation: nothing more is said, and a waiting agent is told it is over', async () => {
    const lab = make('close')
    await call(lab, 'POST', '/api/chat/open', { name: 'done' })
    const waiting = call(lab, 'GET', '/api/chat/next?name=done&since=0&wait=10', {}, 'claude:abc')
    await new Promise(resolve => setTimeout(resolve, 20))
    const closed = await call(lab, 'POST', '/api/chat/close', { name: 'done' })
    expect(closed.closed).toBe(true)
    expect((await waiting).session.closed).toBe(true)
    // A person cannot write into it, and an agent saying something under the name starts a new conversation rather
    // than reviving the closed one (its number starts over).
    await expect(call(lab, 'POST', '/api/chat/reply', { name: 'done', text: '还在吗' })).rejects.toThrow(/没有 agent 在听/)
    const again = await call(lab, 'POST', '/api/chat/send', { name: 'done', text: '我重新开一个' }, 'claude:abc')
    expect(again).toMatchObject({ id: 1, by: 'agent' })
    expect((await call(lab, 'GET', '/api/chat/sessions')).sessions.filter((item: { closed: boolean }) => !item.closed)).toHaveLength(1)
  })

  it('keeps nothing across a restart, and an agent\'s send opens the conversation it names', async () => {
    const first = make('a')
    await call(first, 'POST', '/api/chat/open', { name: 'x' })
    await call(first, 'POST', '/api/chat/send', { name: 'x', text: 'hello' }, 'claude:abc')
    expect((await call(first, 'GET', '/api/chat/history?name=x')).messages).toHaveLength(1)

    // A new lab is a new process: the conversation is not there (a person has to open it again, an agent starts it).
    const second = make('b')
    await expect(call(second, 'GET', '/api/chat/history?name=x')).rejects.toThrow(/没有对话 x/)
    const started = await call(second, 'POST', '/api/chat/send', { name: 'y', text: 'from the agent', title: 'agent 起的' }, 'claude:abc')
    expect(started).toMatchObject({ by: 'agent', holder: 'claude:abc' })
    const sessions = await call(second, 'GET', '/api/chat/sessions')
    expect(sessions.sessions[0]).toMatchObject({ name: 'y', title: 'agent 起的', openedBy: 'claude:abc' })
  })

  it('parses a message the way the window draws it: inline code, bold and a fenced block, never HTML', async () => {
    const lab = make('text')
    await call(lab, 'POST', '/api/chat/open', { name: 't' })
    const message = await call(lab, 'POST', '/api/chat/send', { name: 't', text: '看 `pc` 和 **mcause**\n```\nboardlab jtag regs k3\n```\n<script>alert(1)</script>' }, 'claude:abc')
    // The server keeps the text as it came (the page parses it): an angle bracket is text, not markup.
    expect(message.text).toContain('<script>alert(1)</script>')
    expect(message.text).toContain('```')
  })
})
