/**
 * The tool set against a real BoardLab and fake hardware: a module registers a tool, the set offers it on every board,
 * a run takes the board's lock exactly when the tool asks for one, the output comes line by line, and the run is what
 * the state and the history say it was.
 *
 * The tools here are made up (`sample`, `peek`): the registry must work for any module's tool, not only the ones this
 * market ships.
 */
import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from 'boardlab-core/core/db.ts'
import { BoardLab } from 'boardlab-core/core/lab.ts'
import boardtoolset, { toolsIn } from './index.ts'

const dirs: string[] = []
function dir(): string {
  const made = mkdtempSync(join(tmpdir(), 'boardlab-tools-'))
  dirs.push(made)
  return made
}
process.on('exit', () => { for (const made of dirs) rmSync(made, { recursive: true, force: true }) })

async function call(lab: BoardLab, method: 'GET' | 'POST', path: string, body: Record<string, unknown> = {}, holder = 'claude:task-1'): Promise<any> {
  const url = new URL(path, 'http://boardd')
  const found = lab.api.match(method, url.pathname)
  if (!found) throw new Error(`no ${method} ${url.pathname}`)
  return found.endpoint.handle({ query: url.searchParams, params: found.params, body, caller: { holder, local: true } } as never)
}

/** A streaming endpoint's answer: what it emitted, and its `exit`. */
async function streamed(reply: { start: (emit: (event: string, data: unknown) => void, end: () => void, signal: AbortSignal) => Promise<void> }): Promise<{ lines: string[], exit: any }> {
  const lines: string[] = []
  // The endpoint's final event is its `exit`; every `out` before it is a line of the run.
  let exit: any = null
  await reply.start((_event, data) => {
    const value = data as { text?: string }
    if (typeof value.text === 'string') lines.push(value.text.trimEnd())
    else exit = data
  }, () => {}, new AbortController().signal)
  return { lines, exit }
}

/** A lab with one board in slot 1, and the tool set loaded with no tools of its own (the modules add theirs). */
function bench(name: string) {
  const lab = new BoardLab({ db: openDatabase(join(dir(), `${name}.sqlite`)), now: () => Date.parse('2026-12-07T10:00:00Z'), modules: [] })
  lab.boards.add('user:dana', { name: 'board-1', slot: 1 })
  lab.boards.add('user:dana', { name: 'board-2', slot: 2 })
  const tools = lab.use(boardtoolset({ tools: [] })) as {
    add(tool: { id: string, title: string, locks?: boolean, run: (context: { lab: BoardLab, board: string, say: (line: string) => void }) => Promise<{ ok: boolean, message: string }> }, module?: string): () => void
    list(): Array<{ module: string, id: string }>
  }
  return { lab, tools }
}

describe('the tool set', () => {
  it('offers the tools its modules registered, under each module\'s own id, and a tool goes when its module unloads', () => {
    const { lab, tools } = bench('registry')
    const off = tools.add({ id: 'sample', title: '样例工具', run: async () => ({ ok: true, message: '好' }) }, 'sample-module')
    expect(tools.list()).toEqual([{ module: 'sample-module', id: 'sample', title: '样例工具', run: expect.any(Function) }])
    off()
    expect(tools.list()).toEqual([])
    // Two modules may each have a `sample`: the page picks one by `module/tool`, and a bare id found in both is refused.
    tools.add({ id: 'sample', title: 'A', run: async () => ({ ok: true, message: '' }) }, 'one')
    tools.add({ id: 'sample', title: 'B', run: async () => ({ ok: true, message: '' }) }, 'two')
    expect(tools.list().map(tool => `${tool.module}/${tool.id}`)).toEqual(['one/sample', 'two/sample'])
    void lab
  })

  it('takes the board\'s lock for a tool that asks for one and gives it back, and leaves the lock alone for a read-only tool', async () => {
    const { lab, tools } = bench('locks')
    let held: string | null = null
    tools.add({ id: 'typed', title: '会打字的', run: async ({ lab: running, board }) => { held = running.locks.held(board)?.holder ?? null; return { ok: true, message: `${board} 的锁` } } }, 'm')
    tools.add({ id: 'peek', title: '只读', locks: false, run: async ({ lab: running, board }) => { held = running.locks.held(board)?.holder ?? null; return { ok: true, message: `${board} 的锁` } } }, 'm')
    const reply = await call(lab, 'POST', '/api/boardtoolset/run', { board: 'board-1', tool: 'm/typed' })
    const { lines, exit } = await streamed(reply)
    expect(exit).toMatchObject({ ok: true, module: 'm', tool: 'typed', board: 'board-1', actor: 'claude:task-1' })
    expect(lines.join('\n')).toContain('拿到了 board-1 的锁')
    // It ran under the lock, and the lock is back to nobody when it ended.
    expect(held).toBe('claude:task-1')
    expect(lab.locks.held('board-1')).toBeNull()
    // A read-only tool runs without one.
    await streamed(await call(lab, 'POST', '/api/boardtoolset/run', { board: 'board-1', tool: 'peek' }))
    expect(held).toBeNull()
    expect(lab.locks.held('board-1')).toBeNull()
  })

  it('says the board is someone else\'s rather than running a tool under another holder\'s lock', async () => {
    const { lab, tools } = bench('busy')
    tools.add({ id: 'typed', title: '会打字的', run: async () => ({ ok: true, message: '' }) }, 'm')
    // Another agent's lock: the run's own attempt is refused at once (a person's would first be asked to yield).
    await lab.locks.lock('board-1', 'claude:other-task', '占着')
    const { lines, exit } = await streamed(await call(lab, 'POST', '/api/boardtoolset/run', { board: 'board-1', tool: 'typed' }))
    expect(exit.ok).toBe(false)
    expect(exit.error).toContain('claude:other-task')
    expect(lines.join('\n')).toContain('没有做成')
    // The other holder's lock is untouched.
    expect(lab.locks.held('board-1')?.holder).toBe('claude:other-task')
  })

  it('keeps what a run printed and how it ended, in its state and its history', async () => {
    const { lab, tools } = bench('remember')
    tools.add({ id: 'talks', title: '会说话的', locks: false, run: async ({ say }) => { say('第一行'); say('第二行'); return { ok: false, message: '没做成，原因在输出里' } } }, 'm')
    await streamed(await call(lab, 'POST', '/api/boardtoolset/run', { board: 'slot:1', tool: 'talks' }))
    const state = (await call(lab, 'GET', '/api/state'))['boardtoolset']
    expect(state.tools).toEqual([{ module: 'm', id: 'talks', title: '会说话的', about: null, locks: false }])
    expect(state.runs[0]).toMatchObject({ board: 'board-1', tool: 'talks', ok: false, title: '会说话的', actor: 'claude:task-1' })
    expect(state.runs[0].lines).toEqual(['第一行', '第二行', '没做成，原因在输出里'])
    // The board's page and the CLI both see it in the history.
    expect(lab.history().actions.find(action => action.kind === 'boardtoolset')).toMatchObject({ board: 'board-1', ok: false })
  })

  it('reads tools from a directory, naming a file that is not a tool instead of loading it silently', async () => {
    const made = dir()
    writeFileSync(join(made, 'ok.ts'), 'export default { id: "peek", title: "看一眼", run: async () => ({ ok: true, message: "" }) }\n')
    writeFileSync(join(made, 'bad.ts'), 'export default { id: "bad" }\n')
    const said: string[] = []
    const found = await toolsIn(made, line => said.push(line))
    expect(found.map(tool => tool.id)).toEqual(['peek'])
    expect(said.join('\n')).toContain('bad.ts')
    expect(said.join('\n')).toContain('没有默认导出一个工具')
  })
})
