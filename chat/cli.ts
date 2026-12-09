/**
 * `boardlab chat`: talk with the person at the boardlab page while you work, without either of you switching windows.
 *
 * The agent runs `boardlab chat --poll` **in the background** and keeps working. That process blocks on the server while
 * the chat is quiet and prints whatever the person says as soon as they say it; the agent answers with
 * `boardlab chat --reply "…"`, which is quick. A person opens the window on the page (its 和 agent 对话 view) and talks
 * there.
 *
 * Nothing is stored: the conversation lives in the running boardd and is gone when it restarts, or when the person
 * closes it. So keep to what helps a person decide something now — which pin, which log line, whether to reset — and
 * leave records to the board's history and the agent's own log.
 */
import type { RemoteCommand, RemoteCommandGroup } from 'boardlab'

interface ChatMessage { id: number, at: string, by: 'agent' | 'person', holder: string, text: string }
interface ChatSession { name: string, title: string, openedAt: string, openedBy: string, closed: boolean, closedAt: string | null, agent: string | null, person: string, messages: ChatMessage[] }
interface Wait { session: ChatSession, more: boolean }

/** A name for the conversation this command is about: `--session`, or the agent's own holder made usable. */
const sessionName = (flag: (name: string) => string | undefined, holder: string) =>
  flag('session') || holder.replace(/^[a-z]+:/i, '').replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 64) || 'agent'

const who = (message: ChatMessage) => message.by === 'person' ? `你（${message.holder}）` : message.holder
const show = (message: ChatMessage) => `[${new Date(message.at).toLocaleTimeString('zh-CN', { hour12: false })}] ${who(message)}: ${message.text}`

const chat: RemoteCommand = {
  name: 'chat', noBoard: true,
  usage: [
    'chat --poll [--session <名字>]\t在后台等人说话：没有消息时阻塞，人一说话就打印出来，然后接着等（agent 工作时应一直开着它）',
    'chat --reply <文字…> [--session <名字>]\t说一句；会话不在就按 --session 或你的名字开一个新的',
    'chat list\t看现在有哪些对话、谁在听',
    'chat history [--session <名字>] [--since <消息号>] [--lines <条数>]\t读对话里最近的几句（只在 boardd 这次运行里）',
    'chat close [--session <名字>]\t结束对话（人也可以直接关掉页面上的窗口）',
  ],
  async run({ args, client, flag, flags, json, out, holder }) {
    const [what] = args
    const name = sessionName(flag, holder)
    const call = <T>(method: 'GET' | 'POST', path: string, body?: unknown) => client.call<T>(method, path, body)

    if (what === 'list') {
      const answer = await call<{ sessions: ChatSession[], agents: number }>('GET', '/api/chat/sessions')
      out(answer, () => {
        if (!answer.sessions.length) return console.log('现在没有对话：在页面上点「和 agent 对话」，或者 boardlab chat --reply "…" 开一个')
        for (const item of answer.sessions) console.log(`${item.closed ? '（已结束）' : item.agent ? `● ${item.agent} 在听` : '○ 没有 agent 在听'}  ${item.name}  ${item.title}  ${item.messages.length} 句`)
      })
      return
    }
    if (what === 'history') {
      const since = Number(flag('since') ?? 0) || 0
      const limit = Number(flag('lines') ?? 20) || 20
      const answer = await call<{ name: string, messages: ChatMessage[] }>('GET', `/api/chat/history?name=${encodeURIComponent(name)}&since=${since}&limit=${limit}`)
      out(answer, () => {
        if (!answer.messages.length) return console.log(`${name}：${since ? `这之后没有新的` : '还没有说过话'}`)
        for (const message of answer.messages) console.log(show(message))
      })
      if (answer.messages.length) console.error(`最后一条是 #${answer.messages[answer.messages.length - 1]!.id}`)
      return
    }
    if (what === 'close') {
      const answer = await call<ChatSession>('POST', '/api/chat/close', { name })
      out(answer, () => console.log(`对话 ${name} 已结束`))
      return
    }

    if (what === '--reply' || flags.has('reply')) {
      // `--reply "a b"` arrives as the flag's value; bare words after it stay positional (`--reply a b` is both).
      const at = args.indexOf('--reply')
      const text = [flag('reply'), (at >= 0 ? args.slice(at + 1) : args).join(' ')].filter(part => part && part.trim()).join(' ').trim()
      if (!text) throw new Error('要说什么：boardlab chat --reply "…"')
      const message = await call<ChatMessage>('POST', '/api/chat/send', { name, text, ...(flag('title') ? { title: flag('title') } : {}) })
      out(message, () => console.log(`已说给 ${name}：${text}`))
      return
    }

    if (what === '--poll' || flags.has('poll')) {
      // Long-poll: the server holds the request while the chat is quiet (50 s at most here), so this process blocks and
      // prints a person's words the moment they arrive. Ctrl-C or the session closing ends it; a lost connection is
      // retried, since boardd may be restarting under it.
      //
      // The conversation may not exist yet: an agent opens this first, then the person opens the conversation on the page
      // (or the agent says something with `--reply`). That is the flow the skill describes, so a poll waits for it to
      // appear rather than dying with `not-found` before anybody has said hello. Only a conversation that really is not
      // there is waited for; anything else (a refusal with a reason) is reported and ends it.
      let since = 0
      let first: Wait
      for (;;) {
        try {
          first = await call<Wait>('GET', `/api/chat/next?name=${encodeURIComponent(name)}&since=${since}&wait=0`)
          break
        } catch (error) {
          // `code`, not `instanceof`: this file's `boardlab` is the SDK boardd loads it with, whose error class is not the
          // one boardd's own client threw (`instanceof` across the two copies is false, and it silently made the wait
          // dead). `code` is the refusal's own, and both copies put it there.
          const absent = (error as { code?: unknown }).code === 'not-found'
          if (!absent) throw error
          if (!json) console.error(`还在等对话 ${name}：让人在页面的「和 agent 对话」里开一个，或者你自己先 --reply 一句（每 5 秒再看一次，Ctrl-C 停下）`)
          await new Promise(resolve => setTimeout(resolve, 5000))
        }
      }
      if (!json) {
        console.error(`boardlab chat：${name}（${first.session.agent === holder ? '正在听' : '在听'}；人可以在页面的「和 agent 对话」里说，Ctrl-C 停下）`)
        for (const message of first.session.messages) { console.log(show(message)); since = Math.max(since, message.id) }
      }
      for (;;) {
        if (first.session.closed) { if (!json) console.error(`对话 ${name} 已结束`); return }
        let answer: Wait
        try {
          answer = await call<Wait>('GET', `/api/chat/next?name=${encodeURIComponent(name)}&since=${since}&wait=${MOST_WAIT}`)
        } catch (error) {
          // boardd going away is not the conversation ending: wait and ask again (the session may still be there).
          if (!json) console.error(`等一下再连：${(error as Error).message}`)
          await new Promise(resolve => setTimeout(resolve, 2000))
          continue
        }
        if (json) console.log(JSON.stringify({ session: answer.session.name, messages: answer.session.messages.filter(message => message.id > since), closed: answer.session.closed }))
        else for (const message of answer.session.messages) {
          if (message.id <= since) continue
          since = Math.max(since, message.id)
          console.log(show(message))
        }
        since = Math.max(since, ...answer.session.messages.map(message => message.id), 0)
        if (answer.session.closed) { if (!json) console.error(`对话 ${name} 已结束`); return }
      }
    }

    throw new Error('要做哪件事？boardlab chat --poll（后台等人说话）、--reply "…"（说一句）、list、history、close；boardlab chat --help 看全部')
  },
}

/** The longest one long poll blocks, in seconds: the module's own limit (`MOST_WAIT` in its index), kept here so the
 *  CLI does not have to read the module. */
const MOST_WAIT = 50

export const commands: RemoteCommandGroup = { id: 'chat', summary: '和页面上的 agent 快速对话（后台 --poll，--reply 说一句）', title: '对话', commands: [chat] }
