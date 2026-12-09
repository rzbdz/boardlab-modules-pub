/**
 * `boardlab chat`: the agent's half of the conversation, against a fake boardd answering the chat endpoints. No boardd,
 * no page.
 *
 * What an agent relies on: `--reply "…"` says one line (in either spelling, `--reply "a b"` or `--reply a b`), `--poll`
 * prints what the person says and stops when the conversation closes, and `list`/`history`/`close` say what their names
 * say. The name a command acts under is `--session`, or the agent's own holder made usable.
 */
import { describe, expect, it, vi } from 'vitest'
import type { CommandContext } from 'boardlab-core/cli/command.ts'
import type { BoardsClient } from 'boardlab-core/shared/client.ts'
import { commands } from './cli.ts'

interface Message { id: number, at: string, by: 'agent' | 'person', holder: string, text: string }
const at = '2026-12-09T10:00:00.000Z'
const session = (over: Record<string, unknown> = {}) => ({
  name: 'release-check', title: '刷机前', openedAt: at, openedBy: 'user:dana', closed: false, closedAt: null,
  agent: 'claude:abc', person: 'user:dana', messages: [] as Message[], ...over,
})

/** A fake boardd: what each path answers, and every request it was asked. */
function boardd(answers: Record<string, unknown | (() => unknown)>) {
  const calls: Array<{ method: string, path: string, body?: unknown }> = []
  const client = { call: async <T>(method: string, path: string, body?: unknown) => {
    calls.push({ method, path, body })
    const key = path.split('?')[0]!
    const answer = answers[key]
    if (answer === undefined) throw new Error(`fake boardd has no ${key}`)
    return (typeof answer === 'function' ? (answer as () => unknown)() : answer) as T
  } } as unknown as BoardsClient
  return { client, calls }
}

async function run(words: string[], flags: Record<string, string>, client: BoardsClient, holder = 'claude:abc') {
  const command = commands.commands.find(item => item.name === 'chat')!
  const lines: string[] = []
  const values: unknown[] = []
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { lines.push(args.join(' ')) })
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { lines.push(args.join(' ')) })
  const map = new Map(Object.entries(flags))
  const ctx = {
    args: words, argv: words, flags: map, flag: (name: string) => map.get(name), json: false,
    out: (value: unknown, text: () => void) => { values.push(value); text() },
    client, holder, remote: false,
  } as unknown as CommandContext
  try { await command.run(ctx) } finally { vi.restoreAllMocks() }
  return { lines, values }
}

describe('boardlab chat', () => {
  it('says one line, in either spelling, under --session or the agent\'s own name', async () => {
    const fake = boardd({ '/api/chat/send': (over: unknown) => ({ id: 1, at, by: 'agent', holder: 'claude:abc', text: 'hi' }) })
    // The words are what the CLI's own parser leaves after the flags (`--reply "…"` is the flag's value; `--reply a b`
    // is `a` as the value and `b` positional). The name is what `--session` says.
    await run([], { reply: '正在复位', session: 'release-check' }, fake.client)
    // No `--session`: the name falls back to the agent's own holder, made usable.
    await run(['b'], { reply: 'a' }, fake.client)
    expect(fake.calls.map(call => call.body)).toEqual([
      { name: 'release-check', text: '正在复位' },
      { name: 'abc', text: 'a b' },
    ])
  })

  it('refuses an empty reply, and a command it does not know', async () => {
    const fake = boardd({})
    await expect(run([], { reply: '  ' }, fake.client)).rejects.toThrow(/要说什么/)
    await expect(run(['nonsense'], {}, fake.client)).rejects.toThrow(/--poll/)
  })

  it('polls: prints what the person already said, then what arrives, and stops when the conversation closes', async () => {
    const said: Message = { id: 1, at, by: 'person', holder: 'user:dana', text: '这块板是不是要按 reset？' }
    let asked = 0
    const fake = boardd({
      // The first read (wait=0) answers with what is there; the next one, the long poll, closes the conversation.
      '/api/chat/next': () => asked++ === 0 ? { session: session({ messages: [said] }), more: true } : { session: session({ closed: true, messages: [said] }), more: false },
    })
    const { lines } = await run(['--poll'], { poll: 'true', session: 'release-check' }, fake.client)
    const text = lines.join('\n')
    expect(text).toContain('这块板是不是要按 reset？')
    expect(text).toContain('对话 release-check 已结束')
    // The poll waited with since=1: the agent does not hear the same line twice.
    expect(fake.calls[1]!.path).toContain('since=1')
  })

  it('waits for a conversation nobody has opened yet, then hears it — the flow the skill describes', async () => {
    // An agent starts `--poll` before the person opens the window, so the conversation is not there yet: that is a wait,
    // not an error (the poll used to die with `not-found` before anyone could say hello).
    //
    // The refusal is a plain object carrying `code`, not a `BoardsApiError` instance: inside boardd the error a command's
    // client throws is boardd's own copy of the class, never this market's, so a wait that recognised it by `instanceof`
    // was dead there while passing here.
    const said: Message = { id: 1, at, by: 'person', holder: 'user:dana', text: '开始吧' }
    let asked = 0
    const fake = boardd({
      '/api/chat/next': () => {
        asked++
        if (asked === 1) throw { code: 'not-found', status: 404, message: '没有对话 release-check' }
        if (asked === 2) return { session: session({ messages: [said] }), more: true }
        return { session: session({ closed: true, messages: [said] }), more: false }
      },
    })
    const { lines } = await run(['--poll'], { poll: 'true', session: 'release-check' }, fake.client)
    const text = lines.join('\n')
    expect(text).toContain('还在等对话 release-check')
    expect(text).toContain('开始吧')
    expect(text).toContain('对话 release-check 已结束')
    // One read that found nothing, one that opened on what the person said, one that heard it close.
    expect(fake.calls).toHaveLength(3)
  }, 20_000)

  it('ends a poll at once on a refusal that is not "no such conversation"', async () => {
    const fake = boardd({
      '/api/chat/next': () => { throw { code: 'forbidden', status: 403, message: 'forbidden' } },
    })
    await expect(run(['--poll'], { poll: 'true', session: 'release-check' }, fake.client)).rejects.toThrow(/forbidden/)
    // Exactly one read: a refusal with a reason is reported, never retried as a missing conversation.
    expect(fake.calls).toHaveLength(1)
  })

  it('lists, reads history and closes by name', async () => {
    const said: Message = { id: 3, at, by: 'agent', holder: 'claude:abc', text: 'pc 是 0x1000' }
    const fake = boardd({
      '/api/chat/sessions': { sessions: [session()], agents: 1 },
      '/api/chat/history': { name: 'release-check', messages: [said] },
      '/api/chat/close': session({ closed: true }),
    })
    const listed = await run(['list'], {}, fake.client)
    expect(listed.lines.join('\n')).toContain('claude:abc 在听')
    const history = await run(['history'], { session: 'release-check' }, fake.client)
    expect(history.lines.join('\n')).toContain('pc 是 0x1000')
    const closed = await run(['close'], { session: 'release-check' }, fake.client)
    expect(closed.lines.join('\n')).toContain('对话 release-check 已结束')
    expect(fake.calls.find(call => call.path.startsWith('/api/chat/history'))!.path).toContain('name=release-check')
  })
})
