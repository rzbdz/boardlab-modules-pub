/**
 * `boardlab autocache`: the daily auto-cache of the `nexus-images` module, its rule file, and asking what a rule points
 * at. Rules live in `<boardd state>/nexus-images/autocache.yaml`; a person or an agent edits the file (or saves it
 * through the page / `autocache config`) and runs `autocache rule <id> get` to see the URL a rule resolves to.
 */
import type { BoardsClient } from 'boardlab/client'
import type { RemoteCommand, RemoteCommandGroup } from 'boardlab'

interface RuleState { baseline?: string, lastCheckedAt?: string, lastStatus?: string, lastMessage?: string, lastError?: string, lastCachedVersion?: string, lastCachedAt?: string }
interface Rule { id: string, title: string, market: string, root: string, match: string, series?: string, baseline: string | null, hosts?: string[], state: RuleState }
interface CacheUsage { root: string, used: number, maxBytes: number, minFreeBytes: number, keep: number, entries: number, free: number | null }
interface AutocacheState { configPath: string, raw: string | null, problem: string | null, enabled: boolean, schedule: { time: string, timezone: string }, nextCheckAt: string | null, limits: { maxBytes: number, minFreeBytes: number, keep: number }, rules: Rule[], cache: CacheUsage, running: boolean, lastCheckAt: string | null, lastCheckDate: string | null, lastRun: { at: string, ok: boolean, message: string } | null, configWarning: string | null }

const bytes = (n: number | null | undefined) => n === null || n === undefined ? '?' : n >= 1 << 30 ? `${(n / (1 << 30)).toFixed(1)} GiB` : n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(1)} MiB` : n >= 1024 ? `${Math.round(n / 1024)} KiB` : `${n} B`

function ruleLine(rule: Rule): string {
  const state = rule.state
  const bits = [`${rule.id}`, rule.title === rule.id ? '' : rule.title, `${rule.market}:${rule.root}`, rule.match]
  if (rule.series) bits.push(`系列 ${rule.series}`)
  bits.push(`基线 ${rule.baseline ?? '（无）'}`)
  if (state.lastStatus) bits.push(`上次 ${state.lastStatus === 'cached' ? `缓存 ${state.lastCachedVersion ?? ''}` : state.lastStatus === 'no-update' ? '无更新' : `失败：${state.lastError ?? state.lastMessage ?? ''}`}`)
  return `  ${bits.filter(Boolean).join('  ')}`
}

async function readState(client: BoardsClient): Promise<AutocacheState> {
  return client.call<AutocacheState>('GET', '/api/nexus-images/autocache')
}

const autocache: RemoteCommand = {
  name: 'autocache', noBoard: true,
  usage: [
    'autocache [status]\t自动缓存的开关、规则、上次检查和本机缓存用量（默认关闭）',
    'autocache config [--yaml]\t显示规则文件的内容和路径',
    'autocache config --set <文件> | --stdin\t保存规则文件（先校验；写坏了不会覆盖原文件）',
    'autocache enable | disable\t打开或关闭自动缓存（默认关闭）',
    'autocache rule <id> get [--refresh]\t规则现在匹配的最新镜像地址（就是它对 Nexus 的 URL）',
    'autocache rule <id> preview [--refresh]\t规则的下一个候选版本、基线、路径、大小、sha256 和 URL',
    'autocache run [<id>] [--dry-run]\t现在按规则检查并缓存（--dry-run 只预览）；带 --refresh 重新读市场',
    'autocache cache [remove <id> <sha256>]\t本机自动缓存了哪些文件；remove 删掉其中一个',
  ],
  async run({ args, client, flag, flags, json, out }) {
    const [what, ...rest] = args
    const call = <T>(method: 'GET' | 'POST', path: string, body?: unknown) => client.call<T>(method, path, body)
    if (!what || what === 'status') {
      const state = await readState(client)
      return out(state, () => {
        console.log(`自动缓存：${state.enabled ? '开启' : '关闭（默认）'}${state.running ? '（正在跑）' : ''}`)
        console.log(`规则文件：${state.configPath}${state.problem ? `（有问题：${state.problem}）` : ''}`)
        if (state.enabled) console.log(`每天 ${state.schedule.time}（${state.schedule.timezone}）检查${state.nextCheckAt ? `，下次 ${state.nextCheckAt}` : ''}`)
        if (state.lastCheckAt) console.log(`上次检查：${state.lastCheckAt}${state.lastRun ? ` · ${state.lastRun.ok ? '成功' : '有失败'} · ${state.lastRun.message}` : ''}`)
        console.log(`缓存：${bytes(state.cache.used)} / 上限 ${bytes(state.cache.maxBytes)}（${state.cache.entries} 个文件，保留最近 ${state.cache.keep} 个，磁盘剩 ${bytes(state.cache.free)}，下限 ${bytes(state.cache.minFreeBytes)}）`)
        if (!state.rules.length) console.log('  没有规则：在规则文件里加 rules')
        for (const rule of state.rules) console.log(ruleLine(rule))
      })
    }
    if (what === 'config') {
      const file = flag('set')
      if (file) {
        const { readFileSync } = await import('node:fs')
        const state = await call<AutocacheState>('POST', '/api/nexus-images/autocache/config', { yaml: readFileSync(file, 'utf8') })
        return out(state, () => console.log(`已保存规则文件 ${state.configPath}（${state.rules.length} 条规则，${state.enabled ? '开启' : '关闭'}）`))
      }
      if (flags.has('stdin')) {
        const { readFileSync } = await import('node:fs')
        const state = await call<AutocacheState>('POST', '/api/nexus-images/autocache/config', { yaml: readFileSync(0, 'utf8') })
        return out(state, () => console.log(`已保存规则文件 ${state.configPath}（${state.rules.length} 条规则，${state.enabled ? '开启' : '关闭'}）`))
      }
      const state = await readState(client)
      return out(state, () => {
        console.log(`# ${state.configPath}${state.problem ? `\n# 有问题：${state.problem}` : ''}`)
        process.stdout.write(state.raw ?? '')
        if (!state.raw) console.log('（文件还不存在：首次保存时会按默认规则写出来，默认关闭）')
      })
    }
    if (what === 'enable' || what === 'disable') {
      const state = await call<AutocacheState>('POST', '/api/nexus-images/autocache/enabled', { enabled: what === 'enable' })
      return out(state, () => console.log(`自动缓存已${state.enabled ? '开启' : '关闭'}${state.enabled && state.nextCheckAt ? `，下次 ${state.nextCheckAt} 检查` : ''}`))
    }
    if (what === 'rule') {
      const [id, action = 'get'] = rest
      if (!id) throw new Error('用法：boardlab autocache rule <id> get|preview [--refresh]')
      if (action === 'get') {
        const answer = await call<{ ruleId: string, url: string, path: string, version: string, sha256: string, size: number, baseline: string | null }>('GET', `/api/nexus-images/autocache/rules/${encodeURIComponent(id)}/url${flags.has('refresh') ? '?refresh=1' : ''}`)
        // The URL alone is what a script wants unless --json: a rule's URL is the contract.
        if (json) return out(answer, () => {})
        return console.log(answer.url)
      }
      if (action === 'preview') {
        const answer = await call<{ ruleId: string, update: boolean, reason: string | null, baseline: string | null, candidate: { version: string, path: string, url: string, sha256: string, size: number, modified: string | null } | null }>('GET', `/api/nexus-images/autocache/rules/${encodeURIComponent(id)}${flags.has('refresh') ? '?refresh=1' : ''}`)
        return out(answer, () => {
          if (!answer.candidate) return console.log(`${answer.ruleId}：没有更新（基线 ${answer.baseline ?? '无'}）：${answer.reason ?? ''}`)
          const c = answer.candidate
          console.log(`${answer.ruleId}：${answer.update ? '有更新' : '无更新'} → ${c.version}${answer.baseline ? `（基线 ${answer.baseline}）` : ''}`)
          console.log(`  路径：${c.path}`)
          console.log(`  大小：${bytes(c.size)}  sha256：${c.sha256}${c.modified ? `  时间：${c.modified}` : ''}`)
          console.log(`  URL：${c.url}`)
        })
      }
      throw new Error(`不认识的用法：boardlab autocache rule ${id} ${action}（有 get、preview）`)
    }
    if (what === 'run') {
      const ruleId = rest.find(arg => !arg.startsWith('-'))
      const output = (stream: 'stdout' | 'stderr', text: string) => { (stream === 'stdout' ? process.stdout : process.stderr).write(text) }
      const result = await client.streamCommand('/api/nexus-images/autocache/run', { ...(ruleId ? { rule: ruleId } : {}), dryRun: flags.has('dry-run') }, output) as { code?: number, ok?: boolean, message?: string }
      // An event stream's `exit` is `{ok, message}`; the CLI's own streamed command carries a numeric `code` instead.
      if (typeof result.code === 'number') { if (result.code !== 0) process.exitCode = result.code }
      else if (result.ok === false) { process.exitCode = 1 }
      return
    }
    if (what === 'cache') {
      if (rest[0] === 'remove') {
        const [, id, sha] = rest
        if (!id || !sha) throw new Error('用法：boardlab autocache cache remove <id> <sha256>')
        const result = await call<{ removed: boolean }>('POST', '/api/nexus-images/autocache/cache/remove', { rule: id, sha256: sha })
        return out(result, () => console.log(result.removed ? '删了这份本机缓存' : '本机缓存里没有这一份'))
      }
      const answer = await call<{ entries: Array<{ ruleId: string, sha256: string, name: string, size: number, version: string, pathInMarket: string, cachedAt: string, usedAt: string }>, usage: CacheUsage }>('GET', '/api/nexus-images/autocache/cache')
      return out(answer, () => {
        console.log(`本机自动缓存：${bytes(answer.usage.used)} / ${bytes(answer.usage.maxBytes)}（${answer.usage.entries} 个文件）；${answer.usage.root}`)
        if (!answer.entries.length) console.log('  （空）')
        for (const entry of answer.entries) console.log(`  [${entry.ruleId}] v${entry.version}  ${entry.name}  ${bytes(entry.size)}  ${entry.sha256.slice(0, 12)}…  最近使用 ${entry.usedAt}`)
      })
    }
    throw new Error(`不认识的用法：boardlab autocache ${[what, ...rest].join(' ')}（boardlab help autocache 看用法）`)
  },
}

export const commands: RemoteCommandGroup = {
  id: 'autocache', title: '镜像自动缓存', summary: 'Nexus 镜像市场每日自动缓存：规则文件、开关、规则解析和缓存（默认关闭）', commands: [autocache],
}

export default commands
