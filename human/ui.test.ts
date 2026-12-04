/**
 * The human page: what it read once it is drawn from a later state, so a refresh (every event makes one) does not go
 * back to "reading" and read again.
 */
import { describe, expect, it, vi } from 'vitest'
import type { View } from 'boardlab/ui'

describe('the human page reads its history', () => {
  it('treats an answer without the list as a failed read, not as a reason to throw', async () => {
    // boardd answered, but not with a list (an old boardd, a proxy's empty body): the page drew again from a broken
    // answer rather than taking the screen down with an unhandled rejection.
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} })
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({})))
    vi.resetModules()
    const { ui } = await import('./ui.ts')
    const page = () => ({ boards: [], labs: [], modules: [], human: { open: 0, items: [] } } as never)
    const view = () => ui.views(page(), {}).find((item: View) => item.id === 'human')?.body.find(element => element.kind === 'group' && element.title === '历史')
    expect(view()).toMatchObject({ body: [{ kind: 'text', text: '正在读历史…' }] })
    await new Promise(done => setTimeout(done, 20))
    // An answer without a list reads as an empty one: the page says there is no history, and no rejection escapes
    // (vitest fails the run for one).
    expect(view()).toMatchObject({ body: [{ kind: 'text', text: '还没有处理过的人工请求。' }] })
    vi.unstubAllGlobals()
  })

  it('treats a failed read the same way', async () => {
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} })
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'no' }, { status: 500 })))
    vi.resetModules()
    const { ui } = await import('./ui.ts')
    const page = () => ({ boards: [], labs: [], modules: [], human: { open: 0, items: [] } } as never)
    ui.views(page(), {})
    await new Promise(done => setTimeout(done, 20))
    expect(() => ui.views(page(), {})).not.toThrow()
    vi.unstubAllGlobals()
  })
})

describe('the human page keeps its history while the page refreshes', () => {
  const historyOf = (view: View | undefined) => view?.body.find(element => element.kind === 'group' && element.title === '历史')
  it('shows the history it already read on the next state, and reads it once', async () => {
    const asked: string[] = []
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} })
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      asked.push(String(url))
      return Response.json({ open: 0, items: [{ id: 7, at: '2026-11-25T10:00:00Z', actor: 'claude:a', kind: 'plug', title: '拔线', body: '', status: 'done', resolution: '拔好了', resolvedAt: '2026-11-25T10:05:00Z', resolvedBy: 'user:dana', subject: null, source: 'ask' }] })
    }))
    vi.resetModules()
    const { ui } = await import('./ui.ts')
    const page = () => ({ boards: [], labs: [], modules: [], human: { open: 0, items: [] } } as never)
    const view = () => historyOf(ui.views(page(), {}).find((item: View) => item.id === 'human'))
    expect(view()).toMatchObject({ body: [{ kind: 'text', text: '正在读历史…' }] })
    await new Promise(done => setTimeout(done, 20))
    expect(view()).toMatchObject({ body: [{ kind: 'timeline', items: [{ tag: '做好了' }] }] })
    // A later state draws the same list from what was read, and does not ask again.
    expect(view()).toMatchObject({ body: [{ kind: 'timeline' }] })
    expect(asked.filter(url => url.includes('api/human/requests')).length).toBe(1)
    vi.unstubAllGlobals()
  })
})
