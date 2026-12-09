/**
 * The chat module's part of the page: a window over the page where a person and the agent working on a board talk
 * without either of them switching windows.
 *
 * It is a `floating` `page` view whose body is one `custom('chat.panel')` element: a frontend that floats views (the
 * modern page) draws it as a window through its panel layer; one that does not shows the same body as an ordinary page.
 * The fallback beside the custom element is the conversation itself, so every frontend can draw it.
 *
 * Live without a frontend change: this file keeps its own long poll (`api/chat/wait`), the way the debugger module keeps
 * its snapshot — the answer is kept here and the page draws its views again after every call (`onFetched`), so a reply
 * an agent sends appears in the window within a second. What is drawn is this file's latest answer, not the page state,
 * which is why a conversation moves without the page being reloaded.
 *
 * Markdown: an agent writes in it (`code` for pins and flags, a fenced block for a command), and the page draws text as
 * `Rich`. This file parses a small, fixed subset into `Rich` — inline code, bold, links, and fenced blocks as one `code`
 * run — so the common renderer draws it and no HTML is ever taken from a message. Lists, headings and quotes stay a
 * paragraph: a chat is a sentence back and forth.
 */
import { call, custom, text, type Element, type ModuleUi, type PageState, type Rich, type View, type ViewContext } from 'boardlab/ui'

interface ChatMessage { id: number, at: string, by: 'agent' | 'person', holder: string, text: string }
interface ChatSession { name: string, title: string, openedAt: string, openedBy: string, closed: boolean, closedAt: string | null, agent: string | null, person: string, messages: ChatMessage[] }
interface ChatPart { sessions: ChatSession[], agents: number }
interface Wait { session: ChatSession, more: boolean }

/** How long one read waits for a message; the loop then asks again. */
const WAIT = 25
/** When there is no conversation, how often the list is read again (an agent may open one). */
const IDLE_MS = 5000

/** The latest answer this page has, kept between draws (a view is drawn again; this file's memory is not). */
let live: ChatSession | null = null
let known: ChatSession[] = []
let since = 0
let started = false
let following: string | null = null

const sessionsOf = (state: PageState, own?: Record<string, unknown>): ChatPart => {
  // The page hands a module its own part through `context.own` (the contract's way, and the one a frontend uses); the
  // whole state also carries it under the module's id, which is what this file's own test hands it.
  const part = (own ?? (state as unknown as { chat?: ChatPart }).chat) as ChatPart | undefined
  if (part && Array.isArray((part as { sessions?: unknown }).sessions)) return part
  return { sessions: [], agents: 0 }
}
const newest = (list: ChatSession[]) => list.slice().sort((a, b) => b.openedAt.localeCompare(a.openedAt))[0] ?? null
const topId = (session: ChatSession | null) => session?.messages.reduce((at, message) => Math.max(at, message.id), 0) ?? 0

/**
 * Keep the conversation current: wait for its next message, keep the answer; with none, look for a new conversation
 * every few seconds. One loop per page, started by the first draw.
 */
function begin(session: ChatSession | null) {
  const next = session?.name ?? null
  if (started && next === following) return
  following = next
  since = next && live?.name === next ? Math.max(since, topId(live)) : topId(session)
  if (started) return
  started = true
  void loop()
}

async function loop(): Promise<void> {
  for (;;) {
    try {
      if (following) {
        const answer = await call<Wait>('GET', `api/chat/wait?name=${encodeURIComponent(following)}&since=${since}&wait=${WAIT}`)
        if (answer.session.name === following) {
          live = answer.session
          since = Math.max(since, topId(answer.session))
          known = [answer.session, ...known.filter(item => item.name !== answer.session.name)]
          if (answer.session.closed) following = null
        }
      } else {
        const answer = await call<{ sessions: ChatSession[] }>('GET', 'api/chat/sessions')
        known = answer.sessions
        const first = newest(answer.sessions)
        if (first) { following = first.name; live = first; since = topId(first) }
        else await new Promise(resolve => setTimeout(resolve, IDLE_MS))
      }
    } catch {
      // boardd going away is not the conversation ending: wait, and ask again.
      await new Promise(resolve => setTimeout(resolve, 3000))
    }
  }
}

/** A message as `Rich`: inline code, bold and links as inline parts, a fenced block as one `code` part. No HTML. */
export function richText(source: string): Rich {
  const out: Array<unknown> = []
  let code: string[] | null = null
  const close = () => { if (code) { const body = code.join("\n").trim(); if (body) out.push({ code: body }); code = null } }
  for (const line of source.replace(/\r\n?/g, '\n').split('\n')) {
    if (/^\s*```/.test(line)) { if (code) close(); else code = []; continue }
    if (code) { code.push(line); continue }
    if (!line.trim()) continue
    inlineLine(line, out)
  }
  close()
  const trimmed = out.length && out[out.length - 1] === '\n' ? out.slice(0, -1) : out
  return trimmed.length ? trimmed as unknown as Rich : source
}

function inlineLine(line: string, out: Array<unknown>) {
  // `code`, **bold**, [text](href)
  const pattern = /`([^`]+)`|\*\*([^*]+)\*\*|\[([^\]]+)\]\(([^()\s]+(?:\([^()\s]*\)[^()\s]*)*)\)/g
  let last = 0, match: RegExpExecArray | null
  while ((match = pattern.exec(line))) {
    if (match.index > last) out.push(line.slice(last, match.index))
    const [, code, bold, label, href] = match
    if (code !== undefined) out.push({ code })
    else if (bold !== undefined) out.push({ strong: bold })
    else if (label !== undefined && href !== undefined) out.push(/^(https?:\/\/|\.{0,2}\/|#)/i.test(href) ? { link: label, href } : `${label} (${href})`)
    last = pattern.lastIndex
  }
  if (last < line.length) out.push(line.slice(last))
  out.push('\n')
}

/** The conversation as elements: each message with its time and author, in that side's tone. */
function conversation(session: ChatSession, you: string): Element[] {
  const body: Element[] = []
  if (!session.messages.length) {
    body.push(text(session.agent ? `${session.agent} 在听，说一句吧。` : `没有 agent 在听：让它在后台跑 boardlab chat --session ${session.name} --poll`, session.agent ? 'neutral' : 'warn'))
  }
  for (const message of session.messages) {
    const who = message.by === 'person' ? (message.holder === you ? '你' : message.holder) : message.holder
    body.push(text([{ time: message.at }, ` ${who}: `, ...(Array.isArray(richText(message.text)) ? richText(message.text) as Array<never> : [richText(message.text) as never])], message.by === 'person' ? 'mine' : 'neutral'))
  }
  if (session.closed) body.push(text('这次对话已经结束。让 agent 再开一个，或者在下面开一个新的。', 'neutral'))
  return body
}

/** The newest conversation (or none): its messages, and a box to say something. */
function windowBody(session: ChatSession | null, you: string): Element[] {
  const body: Element[] = []
  if (!session) {
    body.push(text('还没有对话。让 agent 在后台跑 boardlab chat --reply "…" 开一个，或者在下面起一个名字开。', 'neutral'))
    // Starting one: the same thing `boardlab chat --reply` does, from the page.
    body.push({
      kind: 'form', submitLabel: '开始',
      note: '起一个短名字，让 agent 用 boardlab chat --session <名字> --poll 加入',
      fields: [{ kind: 'text', id: 'name', label: '对话名字', initial: '', placeholder: '例如 release-check', required: true }],
      submit: { kind: 'action', id: 'open', label: '开始', async run(input) {
        const name = String(input.name ?? '').trim()
        const session = await call<ChatSession>('POST', 'api/chat/open', { name, title: name })
        live = session; known = [session, ...known.filter(item => item.name !== session.name)]; since = topId(session)
        return { message: `对话 ${session.name} 已开：让 agent 跑 boardlab chat --session ${session.name} --poll` }
      } },
    })
    return body
  }
  body.push(...conversation(session, you))
  if (!session.closed) {
    body.push({
      kind: 'form', submitLabel: '说',
      note: session.agent ? `${session.agent} 在听` : '没有 agent 在听：等它打开 boardlab chat --poll',
      fields: [{ kind: 'text', id: 'text', label: '说一句', placeholder: session.agent ? '要问 agent 什么？' : '还没有 agent 在听', ...(session.agent ? {} : { disabled: true }) }],
      submit: { kind: 'action', id: 'say', label: '说', async run(input) {
        const message = await call<{ id: number }>('POST', 'api/chat/reply', { name: session.name, text: String(input.text ?? '') })
        return { message: `已说出去（#${message.id}）` }
      } },
    })
  }
  return body
}

export const ui: ModuleUi = {
  module: 'chat',
  own: (state: unknown): Record<string, unknown> => ((state as { chat?: unknown }).chat ?? {}) as Record<string, unknown>,
  views(state: PageState, context: ViewContext): View[] {
    const fromState = newest(sessionsOf(state, context.own).sessions)
    const session = live ?? known[0] ?? fromState
    // No conversation at all is still a window: it is where a person starts one, and where the agent's opener says
    // what to do. A page with one draws it.
    begin(session)
    const you = (state as unknown as { you?: string }).you ?? ''
    const toolbar: Element[] = session && !session.closed
      ? [{ kind: 'actions', actions: [{ kind: 'action', id: 'close', label: '结束对话', async run() {
        live = await call<ChatSession>('POST', 'api/chat/close', { name: session.name })
        return { message: `对话 ${session.name} 已结束` }
      } }] }]
      : []
    return [{
      id: 'chat',
      // A window over the page rather than a tab: `floating` asks the frontend to draw it as one.
      slot: 'page',
      title: '对话',
      floating: true,
      body: [custom('chat.panel', { title: session?.title ?? '和 agent 对话', icon: 'spark', session: session?.name, agent: session?.agent ?? null, closed: session?.closed ?? false, toolbar }, windowBody(session, you))],
    }]
  },
}
