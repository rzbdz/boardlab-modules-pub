/**
 * The `nexus-images` page: the module's autocache settings, its rules file, the last check and what the local cache
 * holds. The switch is off unless someone turns it on; the rules file is YAML a person or an agent can edit (the same
 * file the `boardlab autocache` commands read and write), and saving validates it before replacing the file.
 *
 * The view reads its own part of boardd's state (`state['nexus-images'].autocache`, `lab.addState`); the cache list is
 * loaded when the view is first built and after changing it, and kept in the module for the next render.
 */
import { action, call, events, job, notice, stream, text, type Element, type ModuleUi, type PageState, type View, type ViewContext } from 'boardlab/ui'

interface RuleState { baseline?: string, lastCheckedAt?: string, lastStatus?: string, lastMessage?: string, lastError?: string, lastCachedVersion?: string, lastCachedAt?: string }
interface Rule { id: string, title: string, market: string, root: string, match: string, series?: string, baseline: string | null, hosts?: string[], state: RuleState }
interface CacheUsage { root: string, used: number, maxBytes: number, minFreeBytes: number, keep: number, entries: number, free: number | null }
interface AutocacheState {
  configPath: string, configYaml: string, raw: string | null, problem: string | null, enabled: boolean, schedule: { time: string, timezone: string },
  nextCheckAt: string | null, limits: { maxBytes: number, minFreeBytes: number, keep: number }, rules: Rule[],
  cache: CacheUsage, running: boolean, lastCheckAt: string | null, lastCheckDate: string | null,
  lastRun: { at: string, ok: boolean, message: string } | null, configWarning: string | null,
}
interface CacheEntry { ruleId: string, sha256: string, name: string, size: number, version: string, pathInMarket: string, cachedAt: string, usedAt: string }

let cacheEntries: CacheEntry[] = []
let cacheLoaded = false
let listening = false

async function loadCache() {
  const answer = await call<{ entries: CacheEntry[] }>('GET', 'api/nexus-images/autocache/cache')
  cacheEntries = answer.entries
  cacheLoaded = true
  return cacheEntries
}

const bytes = (n: number | null | undefined) => n === null || n === undefined ? '?' : n >= 1 << 30 ? `${(n / (1 << 30)).toFixed(1)} GiB` : n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(1)} MiB` : n >= 1024 ? `${Math.round(n / 1024)} KiB` : `${n} B`
const stateWord = (rule: Rule) => !rule.state.lastStatus ? '还没检查' : rule.state.lastStatus === 'cached' ? `已缓存 ${rule.state.lastCachedVersion ?? ''}` : rule.state.lastStatus === 'no-update' ? '没有更新' : '上次失败'

/** Refresh the cache list whenever boardd says something changed (once per module load; the shared stream reconnects). */
function listen() {
  if (listening) return
  listening = true
  events().listen({ names: ['changed'], event: name => { if (name === 'changed' || name === 'module-alerts') void loadCache().catch(() => {}) }, back: () => { void loadCache().catch(() => {}) } })
}

export const ui: ModuleUi = {
  module: 'nexus-images',
  own: (state: unknown): Record<string, unknown> => ((state as { 'nexus-images'?: { autocache?: AutocacheState } })['nexus-images'] ?? {}) as Record<string, unknown>,
  views(_state: PageState, context: ViewContext): View[] {
    listen()
    const data = (context.own as { autocache?: AutocacheState } | undefined)?.autocache ?? null
    if (!cacheLoaded) void loadCache().catch(() => {})
    const entries = cacheEntries
    if (!data) return [{
      id: 'nexus-autocache', slot: 'settings', title: 'Nexus 自动缓存', order: 25,
      body: [text('读取中…'), { kind: 'actions', actions: [action('reload', '重新读取', async () => { await loadCache(); return '重新读了自动缓存缓存列表；页面状态会在下一次更新时刷新' })] }],
    }]
    const body: Element[] = [
      text('每天定时检查规则里有没有更新的镜像：有就下载到本机，并放到板卡主机的刷机包缓存里，刷机时不用再下载。默认关闭；打开前先看规则和存储上限。'),
      ...(data.problem ? [notice(`规则文件有问题：${data.problem}。这里不会自动缓存，也不会覆盖这个文件；修好再保存。`, 'error')] : []),
      {
        kind: 'facts',
        items: [
          { label: '开关', value: data.enabled ? '已开启' : '关闭（默认）', tone: data.enabled ? 'ok' : 'neutral' },
          { label: '每天检查', value: `${data.schedule.time}（${data.schedule.timezone}）` },
          { label: '下次检查', value: data.nextCheckAt ?? (data.enabled ? '等定时器' : '关闭时不检查') },
          { label: '上次检查', value: data.lastCheckAt ? `${data.lastCheckAt}${data.lastRun ? ` · ${data.lastRun.ok ? '成功' : '有失败'} · ${data.lastRun.message}` : ''}` : '还没检查过', tone: data.lastRun && !data.lastRun.ok ? 'error' : undefined },
          { label: '本机缓存', value: `${bytes(data.cache.used)} / 上限 ${bytes(data.cache.maxBytes)}（${data.cache.entries} 个，每条规则留最近 ${data.cache.keep} 个；磁盘剩 ${bytes(data.cache.free)}，下限 ${bytes(data.cache.minFreeBytes)}）` },
          { label: '规则文件', value: [{ code: data.configPath }] },
        ],
      },
      {
        kind: 'actions',
        actions: [
          action('toggle', data.enabled ? '关闭自动缓存' : '打开自动缓存', async () => {
            const next = await call<AutocacheState>('POST', 'api/nexus-images/autocache/enabled', { enabled: !data.enabled })
            return next.enabled ? `自动缓存已开启，下次检查 ${next.nextCheckAt ?? '等下次定时'}` : '自动缓存已关闭'
          }, data.enabled ? {} : { intent: 'primary' }),
          job('run-all', '现在检查并缓存所有规则', async (_input, sink, signal) => {
            const answer = await stream('api/nexus-images/autocache/run', {}, sink, signal)
            await loadCache().catch(() => {})
            return answer.message
          }, { intent: 'primary', cancellable: true }),
          job('run-dry', '只检查（不下载）', async (_input, sink, signal) => {
            const answer = await stream('api/nexus-images/autocache/run', { dryRun: true }, sink, signal)
            return answer.message
          }, { cancellable: true }),
        ],
      },
      {
        kind: 'group',
        title: '规则',
        status: data.rules.length ? { tone: 'ok', text: `${data.rules.length} 条` } : { tone: 'warn', text: '没有规则' },
        body: [
          text('每条规则盯住一个市场目录下的版本子目录（例如 v4.0.10、v4.0.11），match 用 * 通配或 re:正则匹配镜像路径；缓存成功后基线顺延到该版本。'),
          { kind: 'list', empty: '规则文件里没有规则',
            items: data.rules.map(rule => ({
              key: rule.id,
              title: rule.title,
              description: [
                `${rule.market}:${rule.root || '/'}`, `match ${rule.match}`, rule.series ? `系列 ${rule.series}` : '', `基线 ${rule.baseline ?? '（无）'}`,
                rule.hosts?.length ? `目标主机 ${rule.hosts.join('、')}` : '所有启用的 boardctrl 主机',
                rule.state.lastMessage ?? '',
              ].filter(Boolean).join(' · '),
              tag: rule.id,
              status: { tone: !rule.state.lastStatus ? 'neutral' : rule.state.lastStatus === 'error' ? 'error' : rule.state.lastStatus === 'cached' ? 'ok' : 'info', text: stateWord(rule) },
              actions: [
                action(`url-${rule.id}`, '查看 URL', async () => {
                  const answer = await call<{ url: string }>('GET', `api/nexus-images/autocache/rules/${encodeURIComponent(rule.id)}/url?refresh=1`)
                  return answer.url
                }),
                action(`preview-${rule.id}`, '看下一个版本', async () => {
                  const answer = await call<{ update: boolean, reason: string | null, baseline: string | null, candidate: { version: string, path: string, url: string, size: number } | null }>('GET', `api/nexus-images/autocache/rules/${encodeURIComponent(rule.id)}?refresh=1`)
                  if (!answer.candidate) return `${rule.id}：没有更新（基线 ${answer.baseline ?? '无'}）：${answer.reason ?? ''}`
                  return `${rule.id}：${answer.update ? '有更新' : '无更新'} → ${answer.candidate.version}（基线 ${answer.baseline ?? '无'}）${answer.candidate.path}，${bytes(answer.candidate.size)}`
                }),
                job(`run-${rule.id}`, '现在缓存这个规则', async (_input, sink, signal) => {
                  const answer = await stream('api/nexus-images/autocache/run', { rule: rule.id }, sink, signal)
                  await loadCache().catch(() => {})
                  return answer.message
                }, { intent: 'default', cancellable: true }),
              ],
            })) },
        ],
      },
      {
        kind: 'form',
        submitLabel: '保存规则文件',
        fields: [{ kind: 'code', id: 'yaml', label: '规则文件（YAML）', initial: data.configYaml, rows: 20 }],
        note: '保存前会校验：市场、目录、match、版本号、存储上限都要对；写坏了不会覆盖原文件。也可以用命令行或直接改上面的文件。',
        submit: action('save-yaml', '保存规则', async input => {
          const next = await call<AutocacheState>('POST', 'api/nexus-images/autocache/config', { yaml: String(input.yaml ?? '') })
          return `规则文件已保存（${next.rules.length} 条规则，${next.enabled ? '开启' : '关闭'}）`
        }, { intent: 'primary' }),
      },
      {
        kind: 'group',
        title: '本机缓存',
        status: { tone: 'neutral', text: bytes(data.cache.used) },
        body: [
          text([{ muted: `目录 ${data.cache.root}（独立于 files.maxBytes）` }]),
          { kind: 'list', empty: cacheLoaded ? '还没有缓存的镜像' : '读取中…',
            items: entries.map(entry => ({
              key: `${entry.ruleId}:${entry.sha256}`,
              title: entry.name,
              description: `[${entry.ruleId}] v${entry.version} · ${bytes(entry.size)} · ${entry.pathInMarket} · 上次使用 ${entry.usedAt}`,
              actions: [action(`remove-${entry.ruleId}-${entry.sha256.slice(0, 8)}`, '删掉', async () => {
                await call('POST', 'api/nexus-images/autocache/cache/remove', { rule: entry.ruleId, sha256: entry.sha256 })
                await loadCache()
                return '删了这个本机缓存文件'
              }, { intent: 'danger', confirm: { title: `删掉 ${entry.name}`, body: '只删本机自动缓存里的这份文件；主机上的副本和刷机不受影响。', action: '删掉' } })],
            })) },
        ],
      },
    ]
    return [{
      id: 'nexus-autocache', slot: 'settings', title: 'Nexus 自动缓存', order: 25, help: 'nexus-images/autocache',
      status: data.problem ? { tone: 'error', text: '规则文件有问题' } : data.enabled ? { tone: 'ok', text: '已开启' } : { tone: 'neutral', text: '关闭' },
      body,
    }]
  },
}
