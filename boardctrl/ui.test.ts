/**
 * The boardctrl module's part of the page: the debug block. What it offers comes from the path the board's backend
 * reports — every kind gets a button, and one this module has no label for is shown under the backend's own word
 * rather than dropped from the page.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DebugPath } from 'boardlab'

const PATH: DebugPath = { provider: 'fake', title: 'fake path', kinds: ['halt', 'gdb', 'trace-snoop'], running: true, endpoint: '127.0.0.1:3333', state: [] }

/** The module with its `call` answering the given path, as boardd would after `api/debug` `path`. */
async function withPath(answer: DebugPath | null) {
  vi.resetModules()
  vi.doMock('boardlab/ui', async importOriginal => ({ ...(await importOriginal() as object), call: async () => ({ debug: answer }) }))
  return import('./ui.ts')
}

afterEach(() => vi.doUnmock('boardlab/ui'))

describe('the debug block', () => {
  it('offers every kind the path reports, naming one it has no label for by the path\'s own word', async () => {
    const { debugView, readDebug } = await withPath(PATH)
    const board = { name: 'k3-a', lab: { id: 'h1', debug: { provider: 'fake', kinds: ['halt'] } } } as never
    await readDebug('k3-a', true)
    const group = debugView(board)[0] as any
    expect(group.title).toBe('调试（fake path）')
    const actions = group.body.find((element: any) => element.kind === 'actions').actions
    expect(actions.map((action: any) => action.label)).toEqual(expect.arrayContaining(['暂停', 'gdb', 'trace-snoop']))
  })

  it('shows nothing for a board whose backend reports no path', async () => {
    const { debugView, readDebug } = await withPath(null)
    const board = { name: 'k3-b', lab: { id: 'h1' } } as never
    await readDebug('k3-b', true)
    expect(debugView(board)).toEqual([])
  })
})
