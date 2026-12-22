/**
 * The nexus-images autocache page: the switch (off by default), the rules, the rules file form, the last check and
 * the local cache, rendered from the module's own part of the page state. Boardd calls are replaced with fakes, so no
 * request leaves the test.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AutocacheState } from './autocache.ts'

const state: AutocacheState = {
  configPath: '/var/lib/boardlab/nexus-images/autocache.yaml',
  configYaml: 'enabled: false\nrules: []\n',
  raw: null,
  problem: null,
  enabled: false,
  schedule: { time: '08:00', timezone: 'Asia/Shanghai' },
  nextCheckAt: null,
  limits: { maxBytes: 10 * 1024 ** 3, minFreeBytes: 2 * 1024 ** 3, keep: 2 },
  rules: [{
    id: 'bianbu-version', title: 'Bianbu 4.0.x（K3）', market: 'nexus', root: 'k3/version/bianbu', match: '*/Bianbu-LXQt-UEFI-K3-v4.0.*-*.tar.gz',
    series: '4.0', baseline: '4.0.10', state: { lastStatus: 'no-update', lastMessage: '没有比当前基线 4.0.10 更新的版本', lastCheckedAt: '2026-12-21T00:00:00Z' },
  }],
  cache: { root: '/var/lib/boardlab/nexus-images/autocache/cache', used: 0, maxBytes: 10 * 1024 ** 3, minFreeBytes: 2 * 1024 ** 3, keep: 2, entries: 0, free: 50 * 1024 ** 3 },
  running: false, lastCheckDate: '2026-12-21', lastCheckAt: '2026-12-21T00:00:00Z',
  lastRun: { at: '2026-12-21T00:00:00Z', trigger: 'schedule', ok: true, dryRun: false, message: '检查完成：没有需要缓存的新版本', results: [] },
  configWarning: null,
}

const calls: Array<{ method: string, path: string, body: unknown }> = []
const cacheEntries = [{ ruleId: 'bianbu-version', sha256: 'a'.repeat(64), name: 'Bianbu-LXQt-UEFI-K3-v4.0.11-20261220.tar.gz', size: 1024, version: '4.0.11', pathInMarket: 'k3/version/bianbu/v4.0.11/Bianbu-LXQt-UEFI-K3-v4.0.11-20261220.tar.gz', cachedAt: '2026-12-21T00:00:00Z', usedAt: '2026-12-21T00:00:00Z' }]

async function loadUi(withState: AutocacheState | null = state) {
  vi.resetModules()
  vi.doMock('boardlab/ui', async importOriginal => ({
    ...(await importOriginal() as object),
    call: async (method: string, path: string, body?: unknown) => {
      calls.push({ method, path, body })
      if (path.endsWith('/cache')) return { entries: cacheEntries, usage: withState?.cache ?? state.cache }
      if (path.endsWith('/enabled')) return { ...(withState ?? state), enabled: (body as { enabled: boolean }).enabled }
      if (path.endsWith('/config')) return { ...(withState ?? state), configYaml: (body as { yaml: string }).yaml }
      if (path.endsWith('/url?refresh=1')) return { url: 'http://nexus.test/repository/raw/k3/version/bianbu/v4.0.11/Bianbu-LXQt-UEFI-K3-v4.0.11-20261220.tar.gz' }
      return { update: true, reason: null, baseline: '4.0.10', candidate: { version: '4.0.11', path: 'k3/version/bianbu/v4.0.11/x.tar.gz', url: 'http://nexus.test/x', size: 1024 } }
    },
    events: () => ({ listen: () => () => {} }),
    stream: async (_path: string, _body: unknown, sink: { line(text: string): void }) => { sink.line('检查中…'); return { ok: true, message: '检查完成' } },
  }))
  return import('./ui.ts')
}

afterEach(() => { vi.doUnmock('boardlab/ui'); calls.length = 0 })

describe('the nexus-images autocache page', () => {
  it('is a settings section with its help page, the switch off, the rule and the cache', async () => {
    const { ui } = await loadUi()
    const own = ui.own!({ 'nexus-images': { autocache: state } })
    const views = ui.views({} as never, { own })
    expect(views.map(view => [view.id, view.slot, view.help])).toEqual([['nexus-autocache', 'settings', 'nexus-images/autocache']])
    expect(views[0]!.status).toMatchObject({ text: '关闭' })
    const text = JSON.stringify(views[0]!.body)
    expect(text).toContain('关闭（默认）')
    expect(text).toContain('bianbu-version')
    expect(text).toContain('Bianbu 4.0.x（K3）')
    expect(text).toContain('4.0.10')
    expect(text).toContain('08:00')
    expect(text).toContain('Asia/Shanghai')
    expect(text).toContain(state.configPath)
    const group = views[0]!.body.find((element: any) => element.kind === 'group' && element.title === '规则') as any
    const list = group.body.find((element: any) => element.kind === 'list')
    expect(list.items[0].actions.map((op: any) => op.id)).toEqual(['url-bianbu-version', 'preview-bianbu-version', 'run-bianbu-version'])
  })

  it('shows a broken rule file as a problem without hiding the form or the switch', async () => {
    const { ui } = await loadUi({ ...state, problem: '规则 bad 要写 market', enabled: false, configWarning: '规则文件有问题：规则 bad 要写 market' })
    const views = ui.views({} as never, { own: { autocache: { ...state, problem: '规则 bad 要写 market', enabled: false } } })
    expect(views[0]!.status).toMatchObject({ tone: 'error' })
    const text = JSON.stringify(views[0]!.body)
    expect(text).toContain('规则文件有问题')
    expect(text).toContain('"kind":"form"')
    expect(text).toContain('save-yaml')
  })

  it('turns the switch on through the API, saves the rules file, asks for a rule URL and removes a cache entry', async () => {
    const { ui } = await loadUi()
    const views = ui.views({} as never, { own: { autocache: state } })
    const actions = views[0]!.body.find((element: any) => element.kind === 'actions') as any
    const toggle = actions.actions.find((op: any) => op.id === 'toggle')
    const out = await toggle.run({})
    expect(out.message).toContain('自动缓存已开启')
    expect(calls.at(-1)).toMatchObject({ method: 'POST', path: 'api/nexus-images/autocache/enabled', body: { enabled: true } })

    const form = views[0]!.body.find((element: any) => element.kind === 'form') as any
    const saved = await form.submit.run({ yaml: 'enabled: true\nrules: []\n' })
    expect(saved.message).toContain('规则文件已保存')
    expect(calls.at(-1)).toMatchObject({ method: 'POST', path: 'api/nexus-images/autocache/config' })

    const rulesGroup = views[0]!.body.find((element: any) => element.kind === 'group' && element.title === '规则') as any
    const rules = rulesGroup.body.filter((element: any) => element.kind === 'list') as any[]
    const urlAction = rules[0].items[0].actions.find((op: any) => op.id === 'url-bianbu-version')
    expect((await urlAction.run({})).message).toContain('http://nexus.test/repository/raw/')
    const preview = rules[0].items[0].actions.find((op: any) => op.id === 'preview-bianbu-version')
    expect((await preview.run({})).message).toContain('4.0.11')

    // The second render has the cache list loaded; its remove action goes through the API.
    const again = ui.views({} as never, { own: { autocache: state } })
    const cacheGroup = again[0]!.body.find((element: any) => element.kind === 'group' && element.title === '本机缓存') as any
    const cacheList = cacheGroup.body.find((element: any) => element.kind === 'list')
    expect(cacheList.items).toHaveLength(1)
    const removed = await cacheList.items[0].actions[0].run({})
    expect(removed.message).toContain('删了')
    expect(calls).toContainEqual({ method: 'POST', path: 'api/nexus-images/autocache/cache/remove', body: { rule: 'bianbu-version', sha256: 'a'.repeat(64) } })
  })

  it('offers a manual check as a job streaming the run endpoint, which reports its lines', async () => {
    const { ui } = await loadUi()
    const views = ui.views({} as never, { own: { autocache: state } })
    const actions = views[0]!.body.find((element: any) => element.kind === 'actions') as any
    const runAll = actions.actions.find((op: any) => op.id === 'run-all')
    const lines: string[] = []
    const out = await runAll.start({}, { line: (text: string) => lines.push(text), progress: () => {} }, new AbortController().signal)
    expect(out.message).toBe('检查完成')
    expect(lines).toContain('检查中…')
  })
})
