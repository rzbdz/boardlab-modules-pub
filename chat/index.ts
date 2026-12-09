/**
 * The `chat` module: a short conversation between whoever is at the boardlab page and the agent working on a board.
 *
 * An agent runs `boardlab chat --poll` in the background while it works. That process blocks here whenever there is
 * nothing to say, so a person who types into the chat window reaches a running agent in a second without switching to
 * the agent's own window (and back). If there is no such agent, the page says so, and typing anyway is an error the
 * window shows — no silent queue into nothing.
 *
 * What a session is: one conversation, named by the person who opened it, and an agent joins by that name. The protocol
 * is a list of messages and nothing else:
 *
 *   person types  ──POST /api/chat/reply──►  session.messages  ──GET /api/chat/next (blocks)──►  agent prints it
 *   agent talks   ──POST /api/chat/send───►  session.messages  ──GET /api/chat/wait (blocks)──►  page shows it
 *
 * Nothing is stored: a session lives in this process, so a restart or a different session name is a fresh conversation.
 * That is the whole point (a quick "which pin?", "the log says X, is that right?", "try --reset" while a person is
 * looking at the page), and a module that needs a transcript can read `history` before it goes.
 */
import { BoardError, EventStream, type Module } from 'boardlab'

/** One side of the conversation. `agent` is the tool (its holder, so the page can draw its own colour), `person` is
 *  whoever writes in the page. */
export type ChatSide = 'agent' | 'person'

export interface ChatMessage {
  /** 1, 2, 3 … within a session; never 0, so a client can pass the last one it has as `since`. */
  id: number
  at: string
  by: ChatSide
  /** The holder that wrote it: `claude:<session>` for an agent, `user:<name>` for a person. */
  holder: string
  text: string
}

export interface ChatSessionView {
  /** What the person named it when they opened it (`release-check`); what an agent passes to `--session`. */
  name: string
  title: string
  openedAt: string
  openedBy: string
  /** Said when the conversation is finished: nothing new is taken, and the page draws it as over. */
  closed: boolean
  closedAt: string | null
  /** The agent's holder currently listening, if one is: the page uses it to say "an agent is here" or "no one is". */
  agent: string | null
  /** The holder that opened it (the page shows it as the person the conversation is with). */
  person: string
  messages: ChatMessage[]
}

export interface ChatState {
  /** Sessions, newest first, as `GET /api/chat/sessions` and the page state carry them. */
  sessions: ChatSessionView[]
  /** How many have an agent listening right now. */
  agents: number
}

interface Session {
  name: string
  title: string
  openedAt: string
  openedBy: string
  closed: boolean
  closedAt: string | null
  agent: string | null
  messages: ChatMessage[]
  nextId: number
  /** Wake every blocked waiter in this session (a new message, a close, an agent joining or leaving). */
  wake: Set<() => void>
}

/** How long an idler is kept: long enough that a person's reload or an agent's reconnect lands in the same session. */
const OPEN_FOR_MS = 2 * 60 * 60_000
/** The most messages one session keeps: a quick chat, not a log (the board's log is the log). */
const MOST = 500
const MOST_TEXT = 16_000
/** The longest one wait may block, in seconds: a long poll stays under any proxy's timeout. */
const MOST_WAIT = 50

/** A session name: what a person types, and what an agent's `--session` must match exactly. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const clean = (value: unknown): string => typeof value === 'string' ? value.replace(/\r\n?/g, '\n').trim() : ''
const oneLine = (value: string, most: number) => value.replace(/\s+/g, ' ').trim().slice(0, most)

export const chat: Module<{ sessions(): ChatSessionView[], find(name: string): ChatSessionView, close(name: string): ChatSessionView }> = {
  id: 'chat',
  title: '和 agent 对话',
  about: '和 agent 快速对话：agent 在工作时后台跑 boardlab chat --poll，人在页面上一个窗口里说，不必切到 agent 的窗口再切回来',
  tags: ['chat', 'people', 'agent', 'own'],
  setup(lab) {
    const sessions = new Map<string, Session>()
    const now = () => lab.kernel.iso()

    const view = (session: Session): ChatSessionView => ({
      name: session.name, title: session.title, openedAt: session.openedAt, openedBy: session.openedBy,
      closed: session.closed, closedAt: session.closedAt, agent: session.agent, person: session.openedBy,
      messages: session.messages.map(message => ({ ...message })),
    })
    const all = () => [...sessions.values()].sort((a, b) => b.openedAt.localeCompare(a.openedAt) || b.name.localeCompare(a.name))
    const tell = (session: Session) => { for (const wake of session.wake) wake() }

    /** An idle session still waiting for its agent is kept; one nobody came back to is forgotten after `OPEN_FOR_MS`. */
    const sweep = () => {
      const limit = Date.now() - OPEN_FOR_MS
      for (const [name, session] of sessions) {
        const idle = Date.parse(session.openedAt) < limit
        if (idle && !session.agent && (session.closed || !session.messages.length)) sessions.delete(name)
      }
    }

    const open = (name: string, title: string, holder: string): Session => {
      const found = sessions.get(name)
      if (found) {
        // A closed, empty conversation reopens (a person pressed 新对话 and said nothing, then came back).
        if (found.closed && !found.messages.length) {
          found.closed = false; found.closedAt = null; found.openedAt = now(); found.openedBy = holder
          if (title) found.title = title
          tell(found)
        }
        return found
      }
      const session: Session = { name, title: title || name, openedAt: now(), openedBy: holder, closed: false, closedAt: null, agent: null, messages: [], nextId: 1, wake: new Set() }
      sessions.set(name, session)
      return session
    }

    const find = (name: string): Session => {
      const found = sessions.get(name)
      if (!found) throw new BoardError('not-found', `没有对话 ${name}：在页面上开一个，或让 agent 用 boardlab chat --session ${name} --reply "…" 开始`)
      return found
    }

    const add = (session: Session, by: ChatSide, holder: string, text: string): ChatMessage => {
      const body = clean(text).slice(0, MOST_TEXT)
      if (!body) throw new BoardError('invalid', '消息不能为空')
      if (session.closed) throw new BoardError('conflict', `对话 ${session.name} 已经结束`)
      const message: ChatMessage = { id: session.nextId++, at: now(), by, holder, text: body }
      session.messages.push(message)
      if (session.messages.length > MOST) session.messages.splice(0, session.messages.length - MOST)
      tell(session)
      return message
    }

    /**
     * Wait until there is something a client with `since` has not seen (or the session closes), at most `waitSeconds`.
     * `listening` says the caller is an agent: it is counted as the session's agent while it waits, and the page can
     * say whether anybody is there. `wait=0` answers at once — the page's first read uses that.
     */
    const next = async (name: string, since: number, waitSeconds: number, holder: string, listening: boolean): Promise<{ session: ChatSessionView, more: boolean }> => {
      const session = find(name)
      if (listening) { session.agent = holder; tell(session) }
      const fresh = () => session.messages.some(message => message.id > since)
      const deadline = waitSeconds > 0 ? Date.now() + Math.min(waitSeconds, MOST_WAIT) * 1000 : null
      try {
        while (!fresh() && !session.closed && deadline !== null) {
          const left = deadline - Date.now()
          if (left <= 0) break
          await new Promise<void>(resolve => {
            const timer = setTimeout(() => { session.wake.delete(go); resolve() }, left)
            timer.unref?.()
            const go = () => { clearTimeout(timer); session.wake.delete(go); resolve() }
            session.wake.add(go)
          })
        }
        return { session: view(session), more: fresh() }
      } finally {
        // An agent that stopped polling is no longer listening: the page says so rather than sending into nothing.
        if (listening && session.agent === holder) { session.agent = null; tell(session) }
      }
    }

    const interval = setInterval(sweep, 5 * 60_000)
    interval.unref?.()
    lab.track(() => clearInterval(interval))

    lab.addState(() => ({ sessions: all().map(view), agents: all().filter(session => session.agent).length } as unknown as Record<string, unknown>))

    lab.api.add('chat', [
      {
        method: 'POST', path: '/api/chat/open',
        about: '在页面上开一个对话（或回到同名的那个）：name（短名字，字母数字和 . _ -）、title（窗口标题，可选）。别人开着的同名对话不回给这个人',
        handle: ({ body, caller }) => {
          const name = typeof body?.name === 'string' ? body.name.trim() : ''
          if (!NAME.test(name)) throw new BoardError('invalid', 'name 用字母数字和 . _ -，1–64 个字符')
          const existing = sessions.get(name)
          if (existing && !existing.closed && !existing.agent && existing.openedBy !== caller.holder && existing.messages.length) {
            throw new BoardError('conflict', `对话 ${name} 属于 ${existing.openedBy}：换一个名字`)
          }
          return view(open(name, oneLine(clean(body?.title), 120), caller.holder))
        },
      },
      {
        method: 'GET', path: '/api/chat/sessions',
        about: '看对话：新的在前，每条带消息、有没有 agent 在听',
        handle: () => ({ sessions: all().map(view), agents: all().filter(session => session.agent).length }),
      },
      {
        method: 'GET', path: '/api/chat/history',
        about: '一个对话的消息（只在这个进程里，重启就没了）：name、since（默认 0）、limit（默认全部，最多 500）。用来快速补上没有看到的几句',
        handle: ({ query }) => {
          const session = find(String(query.get('name') ?? ''))
          const since = Number(query.get('since') ?? 0) || 0
          const limit = Math.min(Number(query.get('limit') ?? MOST) || MOST, MOST)
          const messages = session.messages.filter(message => message.id > since).slice(-limit)
          return { name: session.name, messages: messages.map(message => ({ ...message })) }
        },
      },
      {
        method: 'POST', path: '/api/chat/reply',
        about: '人在对话里说一句：name、text。没有 agent 在听时拒绝（别让人对着空气说话）',
        handle: ({ body, caller }) => {
          const session = find(String(body?.name ?? ''))
          if (!session.agent) throw new BoardError('conflict', `对话 ${session.name} 现在没有 agent 在听：让它在后台跑 boardlab chat --session ${session.name} --poll`)
          return add(session, 'person', caller.holder, String(body?.text ?? ''))
        },
      },
      {
        method: 'POST', path: '/api/chat/send',
        about: 'agent 在对话里说一句：name、text、title（会话不在时新开的名字）。人跑到这里也算 agent 的话，页面照样显示',
        handle: ({ body, caller }) => {
          const name = String(body?.name ?? '').trim()
          if (!NAME.test(name)) throw new BoardError('invalid', 'name 用字母数字和 . _ -，1–64 个字符')
          // A closed conversation is not written into: an agent saying something under its name starts a new one
          // (the name is free again on the page, and a person's old window simply says this one is over).
          let session = open(name, oneLine(clean(body?.title), 120), caller.holder)
          if (session.closed) { sessions.delete(name); session = open(name, oneLine(clean(body?.title), 120), caller.holder) }
          return add(session, 'agent', caller.holder, String(body?.text ?? ''))
        },
      },
      {
        method: 'GET', path: '/api/chat/next',
        about: 'agent 等人在对话里说下一句：name、since（上次看到的消息号，默认 0）、wait（最多等几秒，0–60，默认 0）。等着的这段时间里它算“在听”',
        handle: async ({ query, caller }) => next(String(query.get('name') ?? ''), Number(query.get('since') ?? 0) || 0, Number(query.get('wait') ?? 0) || 0, caller.holder, true),
      },
      {
        method: 'GET', path: '/api/chat/wait',
        about: '页面等 agent 说下一句：name、since、wait。和 /api/chat/next 一样，但不把自己算成 agent',
        handle: async ({ query, caller }) => next(String(query.get('name') ?? ''), Number(query.get('since') ?? 0) || 0, Number(query.get('wait') ?? 0) || 0, caller.holder, false),
      },
      {
        method: 'GET', path: '/api/chat/stream',
        about: '一个对话的实时流（页面用）：name；每次变化发 session（全部消息），对话没了发 gone 并结束',
        handle: ({ query }) => new EventStream((emit, end, signal) => {
          const name = String(query.get('name') ?? '')
          const send = () => {
            const session = sessions.get(name)
            if (!session) { emit('gone', { name }); end(); return }
            emit('session', view(session))
          }
          send()
          const session = sessions.get(name)
          if (!session) return
          session.wake.add(send)
          signal.addEventListener('abort', () => session.wake.delete(send), { once: true })
        }),
      },
      {
        method: 'POST', path: '/api/chat/close',
        about: '结束一个对话：name。还在等的人收到它已经结束',
        handle: ({ body }) => {
          const session = find(String(body?.name ?? ''))
          if (!session.closed) { session.closed = true; session.closedAt = now(); tell(session) }
          return view(session)
        },
      },
    ])

    return {
      sessions: () => all().map(view),
      find: name => view(find(name)),
      close: name => { const session = find(name); if (!session.closed) { session.closed = true; session.closedAt = now(); tell(session) } return view(session) },
    }
  },
}

export default chat
