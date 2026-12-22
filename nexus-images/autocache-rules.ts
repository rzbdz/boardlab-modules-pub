/**
 * Rule matching and version succession for `nexus-images` autocache, without touching the network or the filesystem.
 *
 * A rule names a market, a root folder whose sub-folders are versions (`v4.0.10`, `v4.0.11`, ...), and a pattern
 * (`*` wildcard or `re:<regular expression>`) applied to each image's full market path. `series` (`4.0`) keeps a rule
 * inside one version line. From a baseline (`4.0.10`), the next candidate is the highest matching version greater than
 * it; without a baseline, the highest matching version is the first one cached.
 */
import type { BoardLab, MarketEntry, MarketImage } from 'boardlab'
import type { RuleConfig } from './autocache-config.ts'

export interface RuleCandidate {
  ruleId: string
  market: string
  version: string
  folderPath: string
  folderName: string
  path: string
  name: string
  url: string
  sha256: string
  size: number
  modified: string | null
}

export interface RuleResolution {
  ruleId: string
  update: boolean
  reason: string | null
  baseline: string | null
  candidate: RuleCandidate | null
}

const NUMERIC_VERSION = /^[vV]?(\d+(?:\.\d+)*)$/
const ANY_VERSION = /[vV]?(\d+(?:\.\d+)+)/g

/** Numeric components of a version, a version folder name, a baseline or a path containing one (`v4.0.10`). */
export function versionParts(text: string | null | undefined): number[] | null {
  if (!text) return null
  const trimmed = text.trim()
  const direct = NUMERIC_VERSION.exec(trimmed)
  if (direct) return direct[1]!.split('.').map(Number)
  const found = [...trimmed.matchAll(ANY_VERSION)]
  if (!found.length) return null
  return found[found.length - 1]![1]!.split('.').map(Number)
}

/** A folder directly under a rule's root is a version only when its whole name is a numeric version (`v4.0.10`). */
export function folderVersion(name: string): number[] | null {
  const match = NUMERIC_VERSION.exec(name.trim())
  return match ? match[1]!.split('.').map(Number) : null
}

export function formatVersion(parts: number[]): string {
  return parts.join('.')
}

/** Normalise a baseline from config or state (`v4.0.10`, `4.0.10`, or a path containing one) to `4.0.10`. */
export function parseBaseline(value: string): string {
  const parts = versionParts(value)
  if (!parts) throw new Error(`基线不是版本号：${value}（要写成 4.0.10 或 v4.0.10）`)
  return formatVersion(parts)
}

/** Compare numeric versions component by component; missing trailing components count as zero. */
export function compareVersions(a: number[], b: number[]): number {
  const length = Math.max(a.length, b.length)
  for (let i = 0; i < length; i++) {
    const x = a[i] ?? 0
    const y = b[i] ?? 0
    if (x !== y) return x < y ? -1 : 1
  }
  return 0
}

/** `*` matches any run of characters (including `/`), anything else itself. */
export function matchesGlob(pattern: string, text: string): boolean {
  const parts = pattern.split('*')
  if (parts.length === 1) return text === pattern
  const first = parts[0]!, last = parts.at(-1)!
  if (!text.startsWith(first)) return false
  let at = first.length
  for (const part of parts.slice(1, -1)) {
    const found = text.indexOf(part, at)
    if (found < 0) return false
    at = found + part.length
  }
  return text.length - last.length >= at && text.endsWith(last)
}

/** A rule's `match`: `re:<regular expression>` or a `*` wildcard, applied to the image's full market path. */
export function matchesImagePattern(pattern: string, path: string): boolean {
  if (pattern.startsWith('re:')) return new RegExp(pattern.slice(3)).test(path)
  return matchesGlob(pattern, path)
}

/** Validate a rule pattern now, so a broken regular expression is reported when the config is saved, not at 08:00. */
export function checkPattern(pattern: string): void {
  if (!pattern.trim()) throw new Error('match 不能为空')
  if (!pattern.startsWith('re:')) return
  try { new RegExp(pattern.slice(3)) } catch (error) { throw new Error(`match 不是合法的正则：${(error as Error).message}`) }
}

function inSeries(parts: number[], series: number[] | null): boolean {
  if (!series || !series.length) return true
  if (parts.length <= series.length) return false
  return series.every((part, index) => parts[index] === part)
}

function cleanFolder(root: string): string {
  return root.replace(/^\/+|\/+$/g, '')
}

function wrapMarketError(what: string, error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error)
  return new Error(`${what}：${message}`)
}

function normaliseSha(value: string | null | undefined): string | null {
  const sha = (value ?? '').trim().toLowerCase()
  return /^[0-9a-f]{64}$/.test(sha) ? sha : null
}

/**
 * Resolve a rule to its next image. Read-only: it lists the market's folders and locates the one matching image,
 * never downloads, caches or advances a baseline.
 *
 * Throws with a clear message for every problem the caller should report: market unreachable, a newer version folder
 * without a matching image, a rule matching several images in one version, or an image without the sha256/size the
 * storage guard and cache hit depend on.
 */
export async function resolveRule(
  lab: Pick<BoardLab, 'markets'>,
  rule: RuleConfig,
  baseline: string | null,
  options: { refresh?: boolean, signal?: AbortSignal } = {},
): Promise<RuleResolution> {
  const market = rule.market
  const configured = lab.markets.list().some(item => item.id === market)
  if (!configured) throw new Error(`市场 ${market} 没有配置：规则 ${rule.id} 要在市场设置里先配置这个市场`)

  const refresh = options.refresh ?? true
  const root = cleanFolder(rule.root)
  const baselineParts = baseline ? versionParts(baseline) : null
  const series = rule.series ? versionParts(rule.series) : baselineParts && baselineParts.length > 1 ? baselineParts.slice(0, -1) : null
  if (rule.series && !series) throw new Error(`规则 ${rule.id} 的 series 不是版本号：${rule.series}`)

  let rootEntries: MarketEntry[]
  try { rootEntries = (await lab.markets.folder(market, root, { refresh, signal: options.signal })).entries }
  catch (error) { throw wrapMarketError(`读不了市场 ${market}:${root || '（根）'}（Nexus 可能连不上）`, error) }

  const versions: Array<{ entry: MarketEntry, parts: number[], version: string }> = []
  const seenVersions = new Map<string, string>()
  for (const entry of rootEntries) {
    if (entry.kind !== 'folder') continue
    const parts = folderVersion(entry.name)
    if (!parts) continue
    if (!inSeries(parts, series)) continue
    const version = formatVersion(parts)
    const had = seenVersions.get(version)
    if (had) throw new Error(`规则 ${rule.id} 在 ${root} 下发现两个同版本目录：${had}、${entry.path}`)
    seenVersions.set(version, entry.path)
    versions.push({ entry, parts, version })
  }
  versions.sort((a, b) => compareVersions(a.parts, b.parts))

  const newer = baselineParts ? versions.filter(item => compareVersions(item.parts, baselineParts) > 0) : versions
  if (!newer.length) {
    return {
      ruleId: rule.id, update: false, baseline,
      reason: baseline ? `没有比当前基线 ${baseline} 更新的版本` : '没有找到版本目录',
      candidate: null,
    }
  }
  const target = newer[newer.length - 1]!

  let entries: MarketEntry[]
  try { entries = (await lab.markets.folder(market, target.entry.path, { refresh, signal: options.signal })).entries }
  catch (error) { throw wrapMarketError(`读不了版本目录 ${market}:${target.entry.path}`, error) }

  const matching = entries.filter(entry => entry.kind === 'image' && matchesImagePattern(rule.match, entry.path))
  if (!matching.length) throw new Error(`版本 ${target.entry.name} 里没有匹配规则 ${rule.id} 的镜像（match: ${rule.match}）`)
  if (matching.length > 1) {
    const shown = matching.slice(0, 6).map(entry => entry.path).join('、')
    throw new Error(`规则 ${rule.id} 在版本 ${target.entry.name} 匹配到 ${matching.length} 个镜像，无法确定缓存哪一个：${shown}${matching.length > 6 ? '…' : ''}`)
  }
  const image = matching[0]!

  let located: MarketImage
  try { located = await lab.markets.locate(market, image.path, options.signal) }
  catch (error) { throw wrapMarketError(`定位不了镜像 ${market}:${image.path}`, error) }

  const sha256 = normaliseSha(located.sha256 ?? image.sha256 ?? null)
  if (!sha256) throw new Error(`镜像 ${image.path} 没有 sha256：市场没有给出校验和，无法确认刷机时按 sha256 命中主机缓存`)
  const size = located.size ?? image.size ?? null
  if (typeof size !== 'number' || !Number.isFinite(size) || size <= 0) throw new Error(`镜像 ${image.path} 没有大小：无法在下载前检查存储余量，也没有下载上限`)
  const url = located.url
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) throw new Error(`镜像 ${image.path} 的下载地址不是 http(s)：${String(url)}`)

  return {
    ruleId: rule.id, update: true, reason: null, baseline,
    candidate: {
      ruleId: rule.id, market, version: target.version, folderPath: target.entry.path, folderName: target.entry.name,
      path: image.path, name: located.name || image.name, url, sha256, size, modified: image.modified ?? null,
    },
  }
}
