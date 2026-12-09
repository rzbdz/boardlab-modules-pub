/**
 * The tool set: the small jobs a person runs on a board from its page — sign its serial console in without a password,
 * read a chip's DRO, apply a session's settings — as one list a page offers, instead of one section per job.
 *
 * A tool is not a page: it is a step someone takes on a board they are standing at, it says what it is doing line by
 * line, and it may take the board's lock while it type on it. So a tool registers here (in its own module: `login-disable`
 * puts its console login here, a vendor's module its DRO reader), this module runs it under the board's lock if it asks
 * for one, records the run in the history, and offers one view for every board: pick a tool, run it, read its output.
 *
 * The tools live in the module's own directory (`tools/`): a boardlab release and a market put files there, each a file
 * whose default export is a tool (`{ id, title, about, run }`). A release holds the ones every lab needs; a market's
 * copies stay in the market's directory and are read from there, so a lab's tool list is the same one whichever module
 * brought a tool.
 *
 * The load order is why this module is a market one, not a core one: a tool module `requires` it, so boardd sets it up
 * first, and its registry is then where the tools are put.
 */
import { existsSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BoardError, EventStream, required, type BoardLab, type Module } from 'boardlab'

/** What one run of a tool says about itself while it runs, and what it ends with. */
export interface ToolRun {
  board: string
  /** The module that offered it, and the tool's own id in that module. */
  module: string
  tool: string
  title: string
  /** Each line the tool printed, in order, as a person reads them (progress included). */
  lines: string[]
  /** Whether it ended well, and what it said last (`message` is the tool's own; `error` says why it broke). */
  ok: boolean
  message: string
  error: string | null
  /** When it started and ended. */
  at: string
  endedAt: string
  actor: string
}

/**
 * A tool as a module registers it. `run` is called only while the board is held (the board's lock was taken here, or
 * the caller's token proves it), so a tool that types on the console or loads a program may do so directly.
 */
export interface Tool {
  /** Short and stable within its module (`login-disable` -> `console-login`): what a run names and the page picks. */
  id: string
  /** What it does, one line, as the page's list shows it. */
  title: string
  /** A longer line for the page (what it changes, what it needs). */
  about?: string
  /** Whether the tool types on the board or loads a program: its run takes the board's lock (a check may set it false). */
  locks?: boolean
  /** What the tool does: `say` is the page's output line by line, `signal` stops it when the board's lock ends. */
  run(context: { lab: BoardLab, board: string, caller: { holder: string, token: string | null }, say: (line: string) => void, signal: AbortSignal }): Promise<{ ok: boolean, message: string } | void>
}

/** The registry a tool module reaches with `lab.site('boardtoolset')`. */
export interface ToolsetApi {
  /** Add a tool, under the id of the module that is setting up now (or the one named). Returns the way to take it away. */
  add(tool: Tool, module?: string): () => void
  /** The tools of one module, or of every module that has registered, each by its own id. */
  list(): Array<Tool & { module: string }>
  /** A tool by `module/tool`, or by `tool` when only one module offers it. */
  find(name: string): Tool & { module: string }
  /**
   * Run a tool on a board: the lock taken here (and given back) when the tool says it locks, the output as it comes, and
   * the run written to the history. Resolves with what the run ended as.
   */
  run(board: string, name: string, caller: { holder: string, token: string | null }, say: (line: string) => void, signal?: AbortSignal): Promise<ToolRun>
  /** The runs this module remembers (the newest first, `limit` of them), for the page's list. */
  runs(limit?: number): ToolRun[]
}

const here = dirname(fileURLToPath(import.meta.url))
const NAME = /^[a-z0-9][a-z0-9_-]*$/
const ROW = (run: ToolRun) => [run.board, run.module, run.tool, run.title, run.lines.join('\n'), run.ok ? 1 : 0, run.message, run.error, run.at, run.endedAt, run.actor] as const

/** A tool file's default export, as a tool: `{ id, title, run }`. A file with none is named as the problem it is. */
function asTool(value: unknown, file: string): Tool {
  const tool = value as Tool | undefined
  if (!tool || typeof tool !== 'object' || !NAME.test(String(tool.id ?? '')) || typeof tool.title !== 'string' || typeof tool.run !== 'function') {
    throw new Error(`${file} 没有默认导出一个工具（{ id, title, run }）`)
  }
  return tool
}

/**
 * The tools the files of a directory describe, in the order of their file names. A directory that is not there is a
 * module with no tools of its own, not a failure; a file that is not a tool is, and names itself.
 */
export async function toolsIn(dir: string, log: (line: string) => void = () => {}): Promise<Tool[]> {
  if (!existsSync(dir)) return []
  const tools: Tool[] = []
  for (const name of readdirSync(dir).filter(file => /\.(ts|js)$/.test(file) && !file.startsWith('.')).sort()) {
    const file = join(dir, name)
    try {
      const loaded = await import(pathToFileURL(file).href) as { default?: unknown }
      tools.push(asTool(loaded.default, file))
    } catch (error) {
      log(`工具 ${name} 没有加载：${(error as Error).message}`)
    }
  }
  return tools
}

/** The module: a registry of tools, one runner, and the runs it remembers. */
export function boardtoolset(options: { dirs?: string[], tools?: Tool[] } = {}): Module<ToolsetApi> {
  return {
    id: 'boardtoolset',
    title: '板子工具集',
    about: '在板子页面上一处运行的小工具：串口免密登录、读芯片 DRO、会话设置……工具由各自的模块注册到这里',
    tags: ['board', 'tools', 'console'],
    setup(lab, ctx) {
      lab.kernel.schema(`CREATE TABLE IF NOT EXISTS tool_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT, board TEXT NOT NULL, module TEXT NOT NULL, tool TEXT NOT NULL, title TEXT NOT NULL,
        lines TEXT NOT NULL, ok INTEGER NOT NULL, message TEXT NOT NULL, error TEXT, at TEXT NOT NULL, ended_at TEXT NOT NULL, actor TEXT NOT NULL)`)
      // Every tool module is set up after this one (`requires`), so the registry is read after them all: the state part
      // and the view ask for it when they draw, not once here.
      const tools = new Map<string, Tool & { module: string }>()
      const offered = new Map<string, string[]>()
      const add = (tool: Tool, module: string): (() => void) => {
        if (!NAME.test(tool.id)) throw new BoardError('invalid', `工具 id 不合法：${tool.id}`)
        if (tools.has(`${module}/${tool.id}`)) throw new BoardError('invalid', `${module} 已经有一个工具 ${tool.id}`)
        tools.set(`${module}/${tool.id}`, { ...tool, module })
        offered.set(module, [...(offered.get(module) ?? []), tool.id])
        return () => { tools.delete(`${module}/${tool.id}`); offered.set(module, (offered.get(module) ?? []).filter(id => id !== tool.id)) }
      }
      const list = () => [...tools.values()]
      const find = (name: string): Tool & { module: string } => {
        const named = tools.get(name) ?? tools.get([...tools.keys()].find(key => key.endsWith(`/${name}`)) ?? '')
        if (named) return named
        const same = list().filter(tool => tool.id === name)
        if (same.length === 1) return same[0]!
        if (same.length > 1) throw new BoardError('invalid', `${name} 有 ${same.length} 个模块提供：${same.map(tool => `${tool.module}/${name}`).join('、')}，写全`)
        throw new BoardError('not-found', `没有工具 ${name}（有：${list().map(tool => `${tool.module}/${tool.id}`).join('、') || '无'}）`)
      }
      const runs = (limit = 50): ToolRun[] => (lab.kernel.db.prepare('SELECT * FROM tool_runs ORDER BY id DESC LIMIT ?').all(Math.max(1, Math.min(limit, 500))) as Array<Record<string, unknown>>).map(row => ({
        board: String(row.board), module: String(row.module), tool: String(row.tool), title: String(row.title), lines: String(row.lines).split('\n').filter(Boolean),
        ok: Number(row.ok) === 1, message: String(row.message), error: row.error === null || row.error === undefined ? null : String(row.error),
        at: String(row.at), endedAt: String(row.ended_at), actor: String(row.actor),
      }))
      const remember = (run: ToolRun) => {
        lab.kernel.db.prepare('INSERT INTO tool_runs(board, module, tool, title, lines, ok, message, error, at, ended_at, actor) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
          .run(...ROW({ ...run, lines: [run.lines.join('\n')] } as unknown as ToolRun))
      }

      async function run(board: string, name: string, caller: { holder: string, token: string | null }, say: (line: string) => void, signal?: AbortSignal): Promise<ToolRun> {
        const tool = find(name)
        const at = new Date().toISOString()
        const lines: string[] = []
        const out = (line: string) => { lines.push(line); say(line) }
        const run: ToolRun = { board, module: tool.module, tool: tool.id, title: tool.title, lines, ok: false, message: '', error: null, at, endedAt: at, actor: caller.holder }
        // The lock: a tool that types or loads takes the board's (taken here and given back), and its signal ends when
        // the lock does. A tool that only looks runs under no lock, as a read of a board does.
        let taken: string | null = null
        const abort = new AbortController()
        const gone = () => abort.abort()
        signal?.addEventListener('abort', gone, { once: true })
        try {
          if (tool.locks !== false) {
            const held = caller.token
            if (!held) {
              const result = await lab.locks.lock(board, caller.holder, tool.title, { signal })
              taken = result.token
              if (!taken) throw new BoardError('locked', `${board} 正被 ${result.lease?.holder ?? '别人'} 使用，没有拿到锁`)
              out(`拿到了 ${board} 的锁`)
            }
          }
          const done = await tool.run({ lab, board, caller: { holder: caller.holder, token: taken ?? caller.token }, say: out, signal: abort.signal })
          run.ok = done?.ok ?? true
          run.message = done?.message ?? ''
          out(run.message || (run.ok ? '完成' : '没有做成'))
        } catch (error) {
          run.ok = false
          run.error = error instanceof BoardError ? error.message : (error as Error).message
          run.message = run.error
          out(`没有做成：${run.error}`)
        } finally {
          signal?.removeEventListener('abort', gone)
          // The lock goes back in the background, now that the tool is done: the run's own answer is already known, and
          // a board host that is slow to give its lease back must not keep the page's spinner turning. `release` ends
          // the lock here (boards read free at once) and then waits for the backend to give its own lease; that wait is
          // the lock's, not this run's. A lock taken away meanwhile is not this run's failure either.
          if (taken) void lab.locks.release(board, { holder: caller.holder, token: taken }).catch(() => {})
        }
        run.endedAt = new Date().toISOString()
        remember(run)
        lab.kernel.record(caller.holder, board, 'boardtoolset', `${tool.title}`, run.ok, run.ok ? null : (run.error ?? run.message).slice(0, 300))
        return run
      }

      const api: ToolsetApi = { add, list, find, run, runs }
      // This module's own tools, from its files (a release's and a market's both put them in `tools/`); a module's tools
      // arrive through `add` from that module's own setup, which boardd runs after this one (`requires`). A tool that
      // arrives twice (a file and a module's own `add`) keeps the module's: it was asked for by name.
      const dirs = options.dirs ?? [join(here, 'tools')]
      const read = async () => {
        for (const dir of dirs) for (const tool of await toolsIn(dir, ctx.log)) if (!tools.has(`boardtoolset/${tool.id}`)) add(tool, 'boardtoolset')
        for (const tool of options.tools ?? []) if (!tools.has(`boardtoolset/${tool.id}`)) add(tool, 'boardtoolset')
      }
      // A tool file is read as soon as boardd starts (a few files); a first request before then waits for it.
      const ready = read().catch(error => { ctx.log(`工具没有读完：${(error as Error).message}`) })
      // A module reaches this by requiring it: `lab.module('boardtoolset')` is this same value, so `provide` is not
      // needed (and a tool module that named an `inject` service would wait on a module that has the same id).
      lab.addState(() => ({ tools: list().map(tool => ({ module: tool.module, id: tool.id, title: tool.title, about: tool.about ?? null, locks: tool.locks !== false })), runs: runs(30) }) as unknown as Record<string, unknown>)
      lab.api.add('boardtoolset', [
        { method: 'GET', path: '/api/boardtoolset', about: '板子工具集：有哪几个工具（各自的模块和 id），最近在哪些板子上跑过、结果如何', handle: () => ({ tools: list().map(tool => ({ module: tool.module, id: tool.id, title: tool.title, about: tool.about ?? null, locks: tool.locks !== false })), runs: runs(50) }) },
        {
          method: 'POST', path: '/api/boardtoolset/run', about: '在板子上跑一个工具（body: { board, tool }；要拿锁的工具会自己拿、自己放）：事件流 out 每一行，最后 exit 是这次运行',
          handle: ({ body, caller }) => {
            const board = lab.boards.resolve(required(body.board, 'board'))
            const name = required(body.tool, 'tool')
            const who = { holder: caller.holder, token: typeof body.token === 'string' ? body.token : null }
            // The tools' own files are read first, so the first run after a start finds them.
            return new EventStream(async (emit, end) => {
              // A run that fails outside `run` itself (the tools not read, or a throw the run did not catch) still ends
              // the stream with its `exit`: an open stream with no answer is a page that spins for ever.
              try {
                await ready
                const done = await run(board, name, who, line => emit('out', { text: `${line}\n` }))
                emit('exit', done)
              } catch (error) {
                // The tool's own id and title when it can be found, so the page names what broke rather than `m/id`.
                const known = (() => { try { return find(name) } catch { return null } })()
                emit('exit', { board, module: known?.module ?? '', tool: known?.id ?? name, title: known?.title ?? name, lines: [], ok: false, message: (error as Error).message, error: (error as Error).message, at: new Date().toISOString(), endedAt: new Date().toISOString(), actor: who.holder })
              } finally { end() }
            })
          },
        },
      ])
      return api
    },
  }
}

export default boardtoolset
