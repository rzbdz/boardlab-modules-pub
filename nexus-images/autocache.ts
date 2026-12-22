/**
 * Autocache for `nexus-images`: a daily (UTC+8 08:00) check of the configured rules against the Nexus market, and when a
 * rule has a newer matching image than its baseline, cache it on boardd's own store and put it in the artifact cache
 * of the enabled boardctrl hosts so `boardlab flash <board> --image nexus:<path>` hits the host cache.
 *
 * Off by default (`enabled: false` in the rule file), with the storage guard (size, free disk, keep count) in the same
 * file. Every problem along the way is logged, recorded as an action and raised on the alerts bus when it is loaded.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { BoardLab, PluginContext } from 'boardlab'
import { BoardError } from 'boardlab'
import {
  UTC8_OFFSET_MS, cacheDir, configPath, loadConfig, parseConfigYaml, saveConfig, validateConfig, configYaml,
  type AutocacheConfig, type RuleConfig, type ScheduleConfig,
} from './autocache-config.ts'
import { compareVersions, parseBaseline, resolveRule, formatVersion, type RuleCandidate, type RuleResolution } from './autocache-rules.ts'
import { HostReach, selectHosts, hostAddress, type HostReachOptions, type HostTarget } from './autocache-host.ts'
import { find, findBySha, formatBytes, hold, isHeld, roomFor, settle, tempFile, usage, cleanTmp, entries as storeEntries, remove as removeEntry, type CachedEntry, type StoreUsage } from './autocache-store.ts'
import { downloadVerified, type DownloadOptions } from './autocache-download.ts'

export interface RuleRunResult {
  ruleId: string
  ok: boolean
  update: boolean
  version: string | null
  path: string | null
  url: string | null
  sha256: string | null
  dryRun: boolean
  message: string
  hosts?: Array<{ lab: string, host: string, ok: boolean, message: string, url: string }>
  error?: string
}

export interface RunResult {
  at: string
  trigger: 'schedule' | 'manual' | 'api'
  ok: boolean
  dryRun: boolean
  message: string
  results: RuleRunResult[]
}

export interface RuleView extends Omit<RuleConfig, 'baseline'> {
  baseline: string | null
  state: RuleState
}

export interface RuleState {
  baseline?: string
  lastCheckedAt?: string
  lastStatus?: 'cached' | 'no-update' | 'error'
  lastMessage?: string
  lastError?: string
  lastCachedVersion?: string
  lastCachedSha256?: string
  lastCachedPath?: string
  lastCachedAt?: string
  lastHosts?: Array<{ lab: string, host: string, ok: boolean, message: string }>
}

interface Persisted {
  lastCheckDate?: string
  lastCheckAt?: string
  lastRun?: RunResult
  configProblem?: string
  rules: Record<string, RuleState>
}

export interface AutocacheState {
  configPath: string
  configYaml: string
  raw: string | null
  problem: string | null
  enabled: boolean
  schedule: ScheduleConfig
  nextCheckAt: string | null
  limits: AutocacheConfig['limits']
  rules: RuleView[]
  cache: StoreUsage
  running: boolean
  lastCheckDate: string | null
  lastCheckAt: string | null
  lastRun: RunResult | null
  configWarning: string | null
}

export interface AutocacheApi {
  config(): AutocacheConfig
  configProblem(): string | null
  state(): AutocacheState
  setYaml(actor: string, yaml: string): AutocacheState
  setEnabled(actor: string, enabled: boolean): AutocacheState
  status(ruleId: string, options?: { refresh?: boolean, signal?: AbortSignal }): Promise<RuleResolution & { url: string | null }>
  getUrl(ruleId: string, options?: { refresh?: boolean, signal?: AbortSignal }): Promise<{ ruleId: string, url: string, path: string, version: string, sha256: string, size: number, baseline: string | null }>
  preview(ruleId: string, options?: { refresh?: boolean, signal?: AbortSignal }): Promise<RuleResolution & { url: string | null }>
  run(options?: { ruleId?: string, dryRun?: boolean, refresh?: boolean, trigger?: 'schedule' | 'manual' | 'api', actor?: string, signal?: AbortSignal, onLine?: (line: string) => void }): Promise<RunResult>
  tick(now?: number): Promise<void>
  listCache(): CachedEntry[]
  removeCache(actor: string, ruleId: string, sha256: string): { removed: boolean }
  nextCheckAt(now?: number): number | null
}

export interface AutocacheOptions {
  tickMs?: number
  now?: () => number
  reach?: HostReachOptions
  download?: (url: string, dest: string, expect: { sha256: string, size: number }, options: DownloadOptions) => Promise<void>
  /** Turn off the background timer (tests that drive tick() themselves). */
  manualTimer?: boolean
}

const SETTINGS_KEY = 'nexus-images.autocache.state'
const RULE_KEY = (id: string) => `nexus-images.autocache.rule.${id}`

/** The UTC+8 date and minutes-of-day of an absolute time. */
export function utc8Parts(now: number): { date: string, minutes: number, parts: { year: number, month: number, day: number, hour: number, minute: number } } {
  const date = new Date(now + UTC8_OFFSET_MS)
  const parts = { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate(), hour: date.getUTCHours(), minute: date.getUTCMinutes() }
  return { date: `${parts.year}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`, minutes: parts.hour * 60 + parts.minute, parts }
}

/** The next UTC+8 `HH:MM` at or after `now` (the next day when today's has passed). */
export function nextDailyAt(now: number, schedule: ScheduleConfig): number {
  const { parts, minutes } = utc8Parts(now)
  const [hour, minute] = schedule.time.split(':').map(Number) as [number, number]
  const targetMinutes = hour * 60 + minute
  let dayOffset = 0
  if (minutes >= targetMinutes) dayOffset = 1
  return Date.UTC(parts.year, parts.month - 1, parts.day + dayOffset, hour, minute, 0, 0) - UTC8_OFFSET_MS
}

function emptyPersisted(): Persisted { return { rules: {} } }

function readPersisted(lab: BoardLab): Persisted {
  const raw = lab.kernel.setting(SETTINGS_KEY)
  if (!raw) return emptyPersisted()
  try {
    const parsed = JSON.parse(raw) as Partial<Persisted>
    return { ...parsed, rules: parsed.rules && typeof parsed.rules === 'object' ? parsed.rules : {} }
  } catch { return emptyPersisted() }
}

function writePersisted(lab: BoardLab, state: Persisted) {
  lab.kernel.setSetting(SETTINGS_KEY, JSON.stringify(state))
}

/** The higher of the rule's configured baseline and its stored baseline, both normalised; null when neither says. */
function effectiveBaseline(rule: RuleConfig, stored: RuleState | undefined): string | null {
  const list: number[][] = []
  for (const value of [rule.baseline, stored?.baseline]) {
    if (!value) continue
    try { list.push(parseBaseline(value).split('.').map(Number)) } catch {}
  }
  if (!list.length) return null
  let best = list[0]!
  for (const item of list.slice(1)) if (compareVersions(item, best) > 0) best = item
  return formatVersion(best)
}

export function setupAutocache(lab: BoardLab, ctx: PluginContext, options: AutocacheOptions = {}): AutocacheApi {
  const stateDir = ctx.stateDir
  const now = options.now ?? (() => lab.kernel.now())
  const reach = new HostReach({
    sshKey: (options.reach?.sshKey ?? null) || (stateDir ? join(stateDir, 'ssh', 'id_ed25519') : null),
    ...options.reach,
  })
  const download = options.download ?? downloadVerified
  let running: Promise<RunResult> | null = null

  ctx.effect(() => () => reach.closeAll())

  const read = () => loadConfig(stateDir)
  const config = () => read().config
  const configProblem = () => read().problem

  const raise = async (title: string, body: string, tags: string[] = []): Promise<void> => {
    ctx.log(`${title}${body ? `：${body}` : ''}`)
    try {
      if (lab.has('alerts')) {
        const alerts = lab.service<{ raise(alert: { topic: 'failed', title: string, body?: string, board?: string | null, tags?: string[], actor?: string }): Promise<unknown> }>('alerts')
        await alerts.raise({ topic: 'failed', title, body, board: null, tags: ['nexus-images', 'autocache', ...tags], actor: 'nexus-images' })
      }
    } catch (error) { ctx.log(`上报通知失败：${(error as Error).message}`) }
  }

  const ruleState = (persisted: Persisted, id: string): RuleState => persisted.rules[id] ?? {}

  const findRule = (cfg: AutocacheConfig, id: string): RuleConfig => {
    const rule = cfg.rules.find(item => item.id === id)
    if (!rule) throw new BoardError('not-found', `没有自动缓存规则 ${id}（有：${cfg.rules.map(item => item.id).join('、') || '（无）'}）`)
    return rule
  }

  const nextCheckAt = (at = now()): number | null => {
    const loaded = read()
    if (loaded.problem || !loaded.config.enabled) return null
    return nextDailyAt(at, loaded.config.schedule)
  }

  const state = (): AutocacheState => {
    const loaded = read()
    const persisted = readPersisted(lab)
    const next = loaded.problem || !loaded.config.enabled ? null : nextDailyAt(now(), loaded.config.schedule)
    return {
      configPath: loaded.path, configYaml: loaded.raw ?? configYaml(loaded.config), raw: loaded.raw, problem: loaded.problem,
      enabled: loaded.config.enabled, schedule: loaded.config.schedule, nextCheckAt: next === null ? null : new Date(next).toISOString(),
      limits: loaded.config.limits,
      rules: loaded.config.rules.map(rule => ({ ...rule, baseline: effectiveBaseline(rule, ruleState(persisted, rule.id)), state: ruleState(persisted, rule.id) })),
      cache: usage(stateDir, loaded.config.limits),
      running: running !== null, lastCheckDate: persisted.lastCheckDate ?? null, lastCheckAt: persisted.lastCheckAt ?? null, lastRun: persisted.lastRun ?? null,
      configWarning: loaded.problem ? `规则文件有问题：${loaded.problem}（不会自动缓存，也不会覆盖这个文件；改了再保存即可）` : null,
    }
  }

  const setYaml = (actor: string, yaml: string): AutocacheState => {
    const checked = parseConfigYaml(yaml)
    saveConfig(stateDir, checked)
    const persisted = readPersisted(lab)
    if (persisted.configProblem) { persisted.configProblem = undefined; writePersisted(lab, persisted) }
    lab.kernel.record(actor, null, 'nexus-autocache-config', `${checked.rules.length} 条规则，${checked.enabled ? '开启' : '关闭'}`, true, null)
    lab.kernel.changed(null)
    return state()
  }

  const setEnabled = (actor: string, enabled: boolean): AutocacheState => {
    const loaded = read()
    if (loaded.problem) throw new BoardError('invalid', `规则文件有问题，先修好再开关：${loaded.problem}`)
    saveConfig(stateDir, validateConfig({ ...loaded.config, enabled }))
    lab.kernel.record(actor, null, 'nexus-autocache-config', enabled ? '开启' : '关闭', true, null)
    lab.kernel.changed(null)
    return state()
  }

  /** Resolve a rule against its effective baseline; adds the candidate's URL (or the baseline's latest URL when no newer). */
  const resolveWithUrl = async (rule: RuleConfig, baseline: string | null, opts: { refresh?: boolean, signal?: AbortSignal } = {}): Promise<RuleResolution & { url: string | null }> => {
    const resolution = await resolveRule(lab, rule, baseline, opts)
    if (resolution.candidate) return { ...resolution, url: resolution.candidate.url }
    return { ...resolution, url: null }
  }

  const status = async (ruleId: string, opts: { refresh?: boolean, signal?: AbortSignal } = {}) => {
    const cfg = read().config
    const rule = findRule(cfg, ruleId)
    const persisted = readPersisted(lab)
    const baseline = effectiveBaseline(rule, ruleState(persisted, ruleId))
    return resolveWithUrl(rule, baseline, opts)
  }

  const preview = async (ruleId: string, opts: { refresh?: boolean, signal?: AbortSignal } = {}) => status(ruleId, opts)

  /** The latest matching image a rule resolves to right now (highest version), as a URL — `autocache rule <id> get`. */
  const getUrl = async (ruleId: string, opts: { refresh?: boolean, signal?: AbortSignal } = {}) => {
    const cfg = read().config
    const rule = findRule(cfg, ruleId)
    const persisted = readPersisted(lab)
    const baseline = effectiveBaseline(rule, ruleState(persisted, ruleId))
    const highest = await resolveRule(lab, rule, null, opts)
    if (highest.candidate) {
      return { ruleId, url: highest.candidate.url, path: highest.candidate.path, version: highest.candidate.version, sha256: highest.candidate.sha256, size: highest.candidate.size, baseline }
    }
    throw new BoardError('not-found', `规则 ${ruleId} 现在没有匹配的镜像：${highest.reason ?? '没有版本目录'}`)
  }

  /** Acquire the cross-process run lock (stale pid locks are removed). */
  const acquireLock = (): { release: () => void } => {
    if (!stateDir) return { release: () => {} }
    const dir = join(stateDir, 'nexus-images', 'autocache')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const file = join(dir, 'run.lock')
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        writeFileSync(file, JSON.stringify({ pid: process.pid, at: new Date(now()).toISOString() }), { flag: 'wx', mode: 0o600 })
        return { release: () => { try { rmSync(file, { force: true }) } catch {} } }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        let pid: number | null = null
        try { pid = Number(JSON.parse(readFileSync(file, 'utf8'))?.pid) || null } catch {}
        if (pid && pid !== process.pid) {
          let alive = true
          try { process.kill(pid, 0) } catch { alive = false }
          if (alive) throw new BoardError('conflict', `自动缓存正由另一个 boardd 进程（pid ${pid}）跑着，等它结束`)
        }
        try { rmSync(file, { force: true }) } catch {}
      }
    }
    throw new BoardError('conflict', '拿不到自动缓存的运行锁，稍后再试')
  }

  /** Update one rule's persisted state inside the shared persisted document. */
  const persistingState = (persisted: Persisted, id: string, next: RuleState) => {
    persisted.rules[id] = next
    writePersisted(lab, persisted)
  }

  const runRule = async (
    rule: RuleConfig, persisted: Persisted, trigger: string, opts: { dryRun?: boolean, refresh?: boolean, signal?: AbortSignal, onLine?: (line: string) => void },
  ): Promise<RuleRunResult> => {
    const say = opts.onLine ?? (() => {})
    const id = rule.id
    const prev = ruleState(persisted, id)
    const baseline = effectiveBaseline(rule, prev)
    const base: RuleRunResult = { ruleId: id, ok: false, update: false, version: null, path: null, url: null, sha256: null, dryRun: !!opts.dryRun, message: '' }
    let resolution: RuleResolution
    try { resolution = await resolveRule(lab, rule, baseline, { refresh: opts.refresh ?? true, signal: opts.signal }) }
    catch (error) {
      const message = (error as Error).message
      persistingState(persisted, id, { ...prev, lastCheckedAt: new Date(now()).toISOString(), lastStatus: 'error', lastError: message, lastMessage: message })
      lab.kernel.record('nexus-images', null, 'nexus-autocache', `${id} 检查失败`, false, message, { ruleId: id, trigger })
      await raise(`Nexus 自动缓存检查失败：${id}`, message, [id])
      return { ...base, ok: false, error: message, message }
    }
    if (!resolution.update || !resolution.candidate) {
      const message = resolution.reason ?? '没有更新'
      persistingState(persisted, id, { ...prev, lastCheckedAt: new Date(now()).toISOString(), lastStatus: 'no-update', lastMessage: message, lastError: undefined })
      say(`[${id}] ${message}（基线 ${baseline ?? '无'}）`)
      return { ...base, ok: true, update: false, message }
    }
    const candidate: RuleCandidate = resolution.candidate
    const found = { ...base, update: true, version: candidate.version, path: candidate.path, url: candidate.url, sha256: candidate.sha256 }
    say(`[${id}] 发现新版本 ${candidate.version}：${candidate.path}（${formatBytes(candidate.size)}）`)
    if (opts.dryRun) {
      return { ...found, ok: true, message: `预览：${candidate.version} 可缓存 ${candidate.path}` }
    }
    const startedAt = new Date(now()).toISOString()
    let cached: CachedEntry | null = null
    let downloaded = false
    let temp: string | null = null
    try {
      // Which hosts must receive it first, so a lab with no reachable host fails before old cache files are dropped.
      const targets = await selectHosts(lab, reach, rule, candidate.sha256, opts.signal)
      const hostErrors = targets.filter(target => target.error)
      if (targets.every(target => target.error)) throw new Error(`没有可用的板卡主机：${hostErrors.map(target => `${target.lab}/${target.host}: ${target.error}`).join('；')}`)
      // Storage guard: retention and room for the package, before any download or upload.
      const limits = read().config.limits
      const room = roomFor(stateDir, limits, { ruleId: id, sha256: candidate.sha256, bytes: candidate.size })
      if (room.removed.length) say(`[${id}] 清理了 ${room.removed.length} 个旧缓存文件（${formatBytes(room.removed.reduce((sum, entry) => sum + entry.size, 0))}）`)
      cached = find(stateDir, id, candidate.sha256)
      if (cached) {
        say(`[${id}] 本地已有 ${candidate.name}（sha256 ${candidate.sha256.slice(0, 12)}…），不再下载`)
      } else {
        const existing = findBySha(stateDir, candidate.sha256)
        const source = existing && existsSync(existing.path) ? existing.path : null
        if (source) {
          temp = tempFile(stateDir, candidate.name)
          copyFileSync(source, temp)
          say(`[${id}] 本地缓存里已有相同 sha256（${candidate.sha256.slice(0, 12)}…），不再下载`)
        } else {
          temp = tempFile(stateDir, candidate.name)
          const caFile = lab.kernel.setting('ca.cert')
          let lastPct = -1
          const t0 = now()
          await download(candidate.url, temp, { sha256: candidate.sha256, size: candidate.size }, {
            caFile: typeof caFile === 'string' && caFile ? caFile : null, signal: opts.signal,
            onProgress: (received, total) => {
              const pct = Math.floor((received / total) * 10) * 10
              if (pct !== lastPct && (pct === 100 || now() - t0 > 1000)) { lastPct = pct; say(`[${id}] 下载 ${candidate.name}：${pct}%（${formatBytes(received)} / ${formatBytes(total)}）`) }
            },
          })
          downloaded = true
          say(`[${id}] 下载完成并校验通过：sha256 ${candidate.sha256.slice(0, 12)}…`)
        }
        cached = settle(stateDir, { ruleId: id, sha256: candidate.sha256, name: candidate.name, tempPath: temp, size: candidate.size, version: candidate.version, pathInMarket: candidate.path })
        temp = null
      }
      if (!cached) throw new Error('缓存文件没有落盘')
      if (downloaded) lab.kernel.record('nexus-images', null, 'nexus-autocache-download', `${id} ${candidate.path}`, true, `${formatBytes(candidate.size)}`, { ruleId: id, sha256: candidate.sha256, version: candidate.version })

      // Put it on every selected host; confirm the sha256 is present there before a baseline advances.
      const hostResults: Array<{ lab: string, host: string, ok: boolean, message: string, url: string }> = []
      const release = hold(cached.path)
      try {
        for (const target of targets) {
          const label = `${target.lab}/${target.host}`
          const hostUrl = target.url
          if (target.error) {
            hostResults.push({ lab: target.lab, host: target.host, ok: false, message: target.error, url: hostUrl })
            say(`[${id}] ${label}：${target.error}`)
            continue
          }
          try {
            if (target.exists) {
              hostResults.push({ lab: target.lab, host: target.host, ok: true, message: '主机已有这份文件', url: hostUrl })
              say(`[${id}] ${label} 已有 sha256 ${candidate.sha256.slice(0, 12)}…`)
              continue
            }
            // Check the host's own cache guard first: never upload into a disk below the host's free-space floor.
            const cache = target.cache
            if (cache) {
              if (cache.max_bytes > 0 && candidate.size > cache.max_bytes) throw new Error(`镜像 ${formatBytes(candidate.size)} 比主机缓存上限 ${formatBytes(cache.max_bytes)} 还大`)
              if (cache.free !== null && cache.free !== undefined && cache.min_free_bytes > 0 && cache.free - candidate.size < cache.min_free_bytes) {
                throw new Error(`主机磁盘余量不够：还剩 ${formatBytes(cache.free)}，上传 ${formatBytes(candidate.size)} 后会低于主机下限 ${formatBytes(cache.min_free_bytes)}`)
              }
            }
            say(`[${id}] 上传到主机 ${label}…`)
            await reach.put(target.lab, target.url, target.token, cached.path, cached.name, candidate.sha256, opts.signal)
            const check = await reach.has(target.lab, target.url, target.token, candidate.sha256, opts.signal)
            if (!check.present) throw new Error('上传后主机缓存里仍然找不到这份 sha256')
            hostResults.push({ lab: target.lab, host: target.host, ok: true, message: '已上传并确认在主机缓存里', url: hostUrl })
            say(`[${id}] ${label} 上传完成，sha256 ${candidate.sha256.slice(0, 12)}… 已在主机缓存`)
          } catch (error) {
            const message = (error as Error).message
            hostResults.push({ lab: target.lab, host: target.host, ok: false, message, url: hostUrl })
            say(`[${id}] ${label} 失败：${message}`)
            lab.kernel.record('nexus-images', null, 'nexus-autocache-host', `${id} ${label}`, false, message, { ruleId: id, lab: target.lab, host: target.host, sha256: candidate.sha256 })
            await raise(`Nexus 自动缓存上传主机失败：${label}`, `${id} ${candidate.path}：${message}`, [id, target.lab])
          }
        }
      } finally { release() }
      const failedHosts = hostResults.filter(item => !item.ok)
      if (failedHosts.length) {
        const message = `${failedHosts.length}/${hostResults.length} 台主机没有拿到文件：${failedHosts.map(item => `${item.lab}/${item.host}（${item.message}）`).join('；')}`
        persistingState(persisted, id, { ...prev, baseline: baseline ?? undefined, lastCheckedAt: startedAt, lastStatus: 'error', lastError: message, lastMessage: message, lastHosts: hostResults.map(({ url: _url, ...rest }) => rest) })
        lab.kernel.record('nexus-images', null, 'nexus-autocache', `${id} ${candidate.path}`, false, message, { ruleId: id, version: candidate.version, sha256: candidate.sha256, hosts: hostResults })
        return { ...found, ok: false, hosts: hostResults, error: message, message: `已缓存到本机，但${message}` }
      }
      const version = candidate.version
      const message = `已缓存 ${candidate.version}：${candidate.path}（${formatBytes(candidate.size)}），${hostResults.length} 台主机已有`
      persistingState(persisted, id, {
        ...prev, baseline: version, lastCheckedAt: startedAt, lastStatus: 'cached', lastMessage: message, lastError: undefined,
        lastCachedVersion: version, lastCachedSha256: candidate.sha256, lastCachedPath: candidate.path, lastCachedAt: startedAt,
        lastHosts: hostResults.map(({ url: _url, ...rest }) => rest),
      })
      lab.kernel.record('nexus-images', null, 'nexus-autocache', `${id} ${candidate.path}`, true, message, { ruleId: id, version, sha256: candidate.sha256, size: candidate.size, hosts: hostResults })
      say(`[${id}] ${message}`)
      return { ...found, ok: true, hosts: hostResults, message }
    } catch (error) {
      if (temp) { try { rmSync(temp, { force: true }) } catch {} }
      const message = (error as Error).message
      persistingState(persisted, id, { ...prev, baseline: baseline ?? undefined, lastCheckedAt: startedAt, lastStatus: 'error', lastError: message, lastMessage: message })
      lab.kernel.record('nexus-images', null, 'nexus-autocache', `${id} ${candidate.path}`, false, message, { ruleId: id, version: candidate.version, sha256: candidate.sha256 })
      await raise(`Nexus 自动缓存失败：${id}`, `${candidate.path}：${message}`, [id])
      return { ...found, ok: false, error: message, message }
    }
  }

  const run = async (opts: { ruleId?: string, dryRun?: boolean, refresh?: boolean, trigger?: 'schedule' | 'manual' | 'api', actor?: string, signal?: AbortSignal, onLine?: (line: string) => void } = {}): Promise<RunResult> => {
    if (running) throw new BoardError('conflict', '自动缓存正在跑着，等它结束')
    const trigger = opts.trigger ?? 'manual'
    const actor = opts.actor ?? 'nexus-images'
    const say = opts.onLine ?? (() => {})
    const work = async (): Promise<RunResult> => {
      const loaded = read()
      const at = new Date(now()).toISOString()
      const persisted = readPersisted(lab)
      const base: RunResult = { at, trigger, ok: true, dryRun: !!opts.dryRun, message: '', results: [] }
      if (loaded.problem) {
        const message = `规则文件有问题：${loaded.problem}`
        if (persisted.configProblem !== loaded.problem) {
          persisted.configProblem = loaded.problem
          writePersisted(lab, persisted)
          await raise('Nexus 自动缓存规则文件有问题', message, [])
        }
        lab.kernel.record(actor, null, 'nexus-autocache', '规则文件', false, message)
        if (trigger === 'schedule') { persisted.lastCheckDate = utc8Parts(now()).date; persisted.lastCheckAt = at; writePersisted(lab, persisted) }
        return { ...base, ok: false, results: [], message }
      }
      if (persisted.configProblem) { persisted.configProblem = undefined; writePersisted(lab, persisted) }
      if (trigger === 'schedule' && !loaded.config.enabled) return { ...base, ok: true, results: [], message: '自动缓存没有开启' }
      let rules = loaded.config.rules
      if (opts.ruleId) rules = [findRule(loaded.config, opts.ruleId)]
      if (!rules.length) return { ...base, ok: false, results: [], message: '规则文件里没有规则' }
      cleanTmp(stateDir)
      const lock = acquireLock()
      try {
        const results: RuleRunResult[] = []
        for (const rule of rules) {
          opts.signal?.throwIfAborted()
          const result = await runRule(rule, persisted, trigger, { ...opts, onLine: say })
          results.push(result)
        }
        const ok = results.every(item => item.ok)
        const message = ok
          ? results.every(item => !item.update) ? '检查完成：没有需要缓存的新版本' : `检查完成：${results.filter(item => item.update).map(item => `${item.ruleId}→${item.version}`).join('、')} 已缓存`
          : `检查完成但有失败：${results.filter(item => !item.ok).map(item => `${item.ruleId}（${item.error ?? item.message}）`).join('；')}`
        const result: RunResult = { at, trigger, ok, dryRun: !!opts.dryRun, message, results }
        if (!opts.dryRun) {
          const latest = readPersisted(lab)
          latest.rules = persisted.rules
          latest.lastCheckAt = at
          if (trigger === 'schedule' || trigger === 'api') latest.lastCheckDate = utc8Parts(now()).date
          latest.lastRun = { ...result, results: result.results.map(item => ({ ...item, hosts: item.hosts?.map(({ url: _url, ...rest }) => ({ ...rest, url: '' })) })) }
          writePersisted(lab, latest)
          lab.kernel.changed(null)
        }
        return result
      } finally { lock.release() }
    }
    const promise = work().finally(() => { running = null })
    running = promise
    return promise
  }

  /** One scheduler tick: run the daily check when enabled, due in UTC+8, and not already attempted today. */
  const tick = async (at = now()): Promise<void> => {
    if (running) return
    const loaded = read()
    if (loaded.problem) {
      const persisted = readPersisted(lab)
      if (persisted.configProblem !== loaded.problem) {
        persisted.configProblem = loaded.problem
        writePersisted(lab, persisted)
        await raise('Nexus 自动缓存规则文件有问题', `规则文件有问题：${loaded.problem}`, [])
      }
      return
    }
    if (!loaded.config.enabled) return
    const persisted = readPersisted(lab)
    const { date, minutes } = utc8Parts(at)
    const [hour, minute] = loaded.config.schedule.time.split(':').map(Number) as [number, number]
    if (minutes < hour * 60 + minute) return
    if (persisted.lastCheckDate === date) return
    await run({ trigger: 'schedule', refresh: true, actor: 'nexus-images' }).catch(error => ctx.log(`定时检查失败：${(error as Error).message}`))
  }

  const listCache = () => storeEntries(stateDir)
  const removeCache = (actor: string, ruleId: string, sha256: string): { removed: boolean } => {
    const entry = storeEntries(stateDir).find(item => item.ruleId === ruleId && item.sha256 === sha256)
    if (!entry) return { removed: false }
    if (isHeld(entry.path)) throw new BoardError('conflict', '这份缓存正被用着，等它结束再删')
    removeEntry(stateDir, entry)
    lab.kernel.record(actor, null, 'nexus-autocache-cache', `${ruleId} ${sha256.slice(0, 12)}`, true, '已删除')
    return { removed: true }
  }

  const api: AutocacheApi = {
    config, configProblem, state, setYaml, setEnabled, status: async (id, opts) => status(id, opts), getUrl: async (id, opts) => getUrl(id, opts), preview: async (id, opts) => preview(id, opts),
    run, tick, listCache, removeCache, nextCheckAt,
  }

  if (stateDir) {
    mkdirSync(cacheDir(stateDir), { recursive: true, mode: 0o700 })
    mkdirSync(join(stateDir, 'nexus-images', 'autocache'), { recursive: true, mode: 0o700 })
  }
  lab.addState(() => ({ autocache: state() }))
  if (!options.manualTimer) {
    const timer = setInterval(() => { void tick().catch(error => ctx.log(`定时检查失败：${(error as Error).message}`)) }, options.tickMs ?? 30_000)
    timer.unref?.()
    lab.addService(() => {
      const first = setTimeout(() => { void tick().catch(error => ctx.log(`定时检查失败：${(error as Error).message}`)) }, 1_000)
      first.unref?.()
      return () => { clearInterval(timer); clearTimeout(first) }
    })
  }
  return api
}

// Kept for tests and the rule-file docs: the default rule file's path and cache directory.
export { configPath, cacheDir, hostAddress, selectHosts }
