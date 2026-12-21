/**
 * Autocache settings for `nexus-images`: one YAML file under boardd's state directory that a person or an agent edits.
 *
 * The file holds the switch (`enabled`, off unless set), the daily check time, the storage guard (this module's own
 * boardd-side cache, independent of `files.maxBytes`) and rules. A rule names a market, the folder whose sub-folders
 * are versions, and the pattern an image's full market path must match. A site adds or changes rules in the file, so
 * the module itself knows no vendor or version.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parse, stringify } from 'yaml'
import { checkPattern, parseBaseline } from './autocache-rules.ts'

export interface RuleConfig {
  /** Rule id, also its CLI name (`boardlab autocache rule <id> get`). */
  id: string
  title: string
  /** The core market id (for example `nexus`). */
  market: string
  /** Folder whose immediate version-named sub-folders are checked (`k3/version/bianbu`). Empty is the market root. */
  root: string
  /** `*` wildcard or `re:<regex>`, matched against an image's full market path inside the target version folder. */
  match: string
  /** Version line to stay in (`4.0`); absent derives it from the baseline, or accepts every numeric version. */
  series?: string
  /** The version cached last (a starting point when no state is stored yet). */
  baseline?: string
  /** Optional target selectors: boardctrl lab ids or host names. Absent or empty means every enabled boardctrl host. */
  hosts?: string[]
}

export interface ScheduleConfig {
  /** Daily check time, `HH:MM` in the configured timezone. */
  time: string
  /** Fixed UTC+8 timezone: `Asia/Shanghai`, `UTC+8` or `+08:00` (this version schedules no DST timezones). */
  timezone: string
}

export interface LimitsConfig {
  /** Maximum bytes in this module's boardd-side cache. */
  maxBytes: number
  /** Keep at least this much free disk under the cache; never start a download that would cross it. */
  minFreeBytes: number
  /** Keep the newest N local cached images per rule (older ones are removed before a new cache). */
  keep: number
}

export interface AutocacheConfig {
  enabled: boolean
  schedule: ScheduleConfig
  limits: LimitsConfig
  rules: RuleConfig[]
}

export const GiB = 1024 * 1024 * 1024
export const DEFAULT_LIMITS: LimitsConfig = { maxBytes: 10 * GiB, minFreeBytes: 2 * GiB, keep: 2 }
export const DEFAULT_SCHEDULE: ScheduleConfig = { time: '08:00', timezone: 'Asia/Shanghai' }

/** Timezones this version schedules in, all fixed UTC+8 (China has no daylight saving). */
export const UTC8_TIMEZONES = ['Asia/Shanghai', 'UTC+8', '+08:00', 'UTC+08:00'] as const
export const UTC8_OFFSET_MS = 8 * 60 * 60_000
const RULE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/
const isMap = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

/** The default rule file: off, an example daily Bianbu 4.0.x rule, and conservative storage bounds. */
export function defaultConfig(): AutocacheConfig {
  return {
    enabled: false,
    schedule: { ...DEFAULT_SCHEDULE },
    limits: { ...DEFAULT_LIMITS },
    rules: [{
      id: 'bianbu-version',
      title: 'Bianbu 4.0.x（K3）',
      market: 'nexus',
      root: 'k3/version/bianbu',
      match: '*/Bianbu-LXQt-UEFI-K3-v4.0.*-*.tar.gz',
      series: '4.0',
      baseline: '4.0.10',
    }],
  }
}

export const autocacheDir = (stateDir: string): string => join(stateDir, 'nexus-images')
export const configPath = (stateDir: string): string => join(autocacheDir(stateDir), 'autocache.yaml')
export const cacheDir = (stateDir: string): string => join(autocacheDir(stateDir), 'autocache', 'cache')
export const tmpDir = (stateDir: string): string => join(autocacheDir(stateDir), 'autocache', 'tmp')

function positiveInteger(value: unknown, name: string, min: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) throw new Error(`${name} 要是大于等于 ${min} 的整数：${String(value)}`)
  return value
}

function checkTime(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!TIME.test(text)) throw new Error(`schedule.time 要写成 HH:MM（例如 08:00）：${String(value)}`)
  return text
}

function checkTimezone(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!(UTC8_TIMEZONES as readonly string[]).includes(text)) throw new Error(`schedule.timezone 只支持 ${UTC8_TIMEZONES.join('/')}（UTC+8）：${String(value)}`)
  return text
}

/** Validate one rule; errors name the rule and field so a hand-edited YAML file is easy to fix. */
export function validateRule(raw: unknown, index = 0): RuleConfig {
  if (!isMap(raw)) throw new Error(`rules[${index}] 要是一组设置`)
  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  if (!RULE_ID.test(id)) throw new Error(`rules[${index}].id 只能用字母、数字、点、下划线和短横线：${String(raw.id ?? '（没写）')}`)
  const market = typeof raw.market === 'string' ? raw.market.trim() : ''
  if (!market) throw new Error(`规则 ${id} 要写 market（镜像市场名）`)
  const root = typeof raw.root === 'string' ? raw.root.trim().replace(/^\/+|\/+$/g, '') : ''
  if (root.split('/').some(part => part === '.' || part === '..')) throw new Error(`规则 ${id} 的 root 不合法：${root}`)
  const match = typeof raw.match === 'string' ? raw.match.trim() : ''
  if (!match) throw new Error(`规则 ${id} 要写 match（* 通配或 re:正则）`)
  try { checkPattern(match) } catch (error) { throw new Error(`规则 ${id}：${(error as Error).message}`) }
  const series = raw.series === undefined || raw.series === null || raw.series === '' ? undefined : parseBaseline(String(raw.series))
  const baseline = raw.baseline === undefined || raw.baseline === null || raw.baseline === '' ? undefined : parseBaseline(String(raw.baseline))
  if (series && baseline && !baseline.startsWith(`${series}.`)) throw new Error(`规则 ${id} 的 baseline ${baseline} 不在 series ${series} 里`)
  let hosts: string[] | undefined
  if (raw.hosts !== undefined && raw.hosts !== null) {
    if (!Array.isArray(raw.hosts) || raw.hosts.some(item => typeof item !== 'string' || !item.trim())) throw new Error(`规则 ${id} 的 hosts 要是非空的字符串数组`)
    hosts = raw.hosts.map(item => (item as string).trim())
  }
  return { id, title: typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : id, market, root, match, ...(series ? { series } : {}), ...(baseline ? { baseline } : {}), ...(hosts?.length ? { hosts } : {}) }
}

/** Parse and validate a whole config document; missing settings take their defaults, and the switch is off unless true. */
export function validateConfig(raw: unknown): AutocacheConfig {
  if (raw === null || raw === undefined) raw = {}
  if (!isMap(raw)) throw new Error('配置要是一个 YAML 对象（enabled、schedule、limits、rules）')
  const scheduleRaw = raw.schedule === undefined ? {} : raw.schedule
  if (!isMap(scheduleRaw)) throw new Error('schedule 要是一组设置')
  const limitsRaw = raw.limits === undefined ? {} : raw.limits
  if (!isMap(limitsRaw)) throw new Error('limits 要是一组设置')
  const enabled = raw.enabled === undefined ? false : raw.enabled
  if (typeof enabled !== 'boolean') throw new Error(`enabled 要写 true 或 false：${String(enabled)}`)
  const schedule: ScheduleConfig = {
    time: scheduleRaw.time === undefined ? DEFAULT_SCHEDULE.time : checkTime(scheduleRaw.time),
    timezone: scheduleRaw.timezone === undefined ? DEFAULT_SCHEDULE.timezone : checkTimezone(scheduleRaw.timezone),
  }
  const limits: LimitsConfig = {
    maxBytes: limitsRaw.maxBytes === undefined ? DEFAULT_LIMITS.maxBytes : positiveInteger(limitsRaw.maxBytes, 'limits.maxBytes', 1),
    minFreeBytes: limitsRaw.minFreeBytes === undefined ? DEFAULT_LIMITS.minFreeBytes : positiveInteger(limitsRaw.minFreeBytes, 'limits.minFreeBytes', 0),
    keep: limitsRaw.keep === undefined ? DEFAULT_LIMITS.keep : positiveInteger(limitsRaw.keep, 'limits.keep', 1),
  }
  const rulesRaw = raw.rules === undefined ? [] : raw.rules
  if (!Array.isArray(rulesRaw)) throw new Error('rules 要是规则的数组')
  const rules = rulesRaw.map((item, index) => validateRule(item, index))
  const seen = new Set<string>()
  for (const rule of rules) {
    if (seen.has(rule.id)) throw new Error(`规则 id 重复了：${rule.id}`)
    seen.add(rule.id)
  }
  return { enabled, schedule, limits, rules }
}

/** Parse YAML text into a validated config; a syntactic or validation error says what to fix. */
export function parseConfigYaml(text: string): AutocacheConfig {
  let raw: unknown
  try { raw = parse(text) } catch (error) { throw new Error(`YAML 写法不对：${(error as Error).message}`) }
  return validateConfig(raw)
}

export function configYaml(config: AutocacheConfig): string {
  return stringify(config)
}

export interface LoadedConfig { path: string, config: AutocacheConfig, raw: string | null, problem: string | null }

/** Read the rule file. A missing file is the defaults (switch off); a broken file is reported, never silently replaced. */
export function loadConfig(stateDir: string): LoadedConfig {
  const path = configPath(stateDir)
  if (!existsSync(path)) return { path, config: defaultConfig(), raw: null, problem: null }
  try {
    const raw = readFileSync(path, 'utf8')
    return { path, config: parseConfigYaml(raw), raw, problem: null }
  } catch (error) {
    return { path, config: defaultConfig(), raw: null, problem: (error as Error).message }
  }
}

/** Write the rule file atomically, keeping the directory private to boardd. */
export function saveConfig(stateDir: string, config: AutocacheConfig): LoadedConfig {
  const checked = validateConfig(config)
  const path = configPath(stateDir)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const raw = configYaml(checked)
  const temp = `${path}.tmp.${process.pid}`
  writeFileSync(temp, raw, { mode: 0o600 })
  renameSync(temp, path)
  return { path, config: checked, raw, problem: null }
}
