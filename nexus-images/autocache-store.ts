/**
 * The boardd-side autocache store of `nexus-images`: downloaded packages kept under `<state>/nexus-images/autocache/`
 * by rule and sha256, with its own size, free-disk and retention guard — independent of `files.maxBytes` (boardd's
 * upload store). Cleaning never touches a file a running cache job holds.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statfsSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { cacheDir, tmpDir, type LimitsConfig } from './autocache-config.ts'

export interface CachedEntry {
  ruleId: string
  sha256: string
  name: string
  path: string
  size: number
  version: string
  pathInMarket: string
  cachedAt: string
  usedAt: string
}

interface Index { entries: CachedEntry[] }

/** What the cache holds now. */
export interface StoreUsage {
  root: string
  used: number
  entries: number
  maxBytes: number
  minFreeBytes: number
  keep: number
  free: number | null
}

const indexFile = (stateDir: string) => join(cacheDir(stateDir), 'index.json')
const inflight = new Set<string>()

function readIndex(stateDir: string): Index {
  const path = indexFile(stateDir)
  if (!existsSync(path)) return { entries: [] }
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<Index>
    return { entries: Array.isArray(raw.entries) ? raw.entries.filter(entry => entry && typeof entry.sha256 === 'string' && typeof entry.path === 'string') : [] }
  } catch { return { entries: [] } }
}

function writeIndex(stateDir: string, index: Index) {
  mkdirSync(cacheDir(stateDir), { recursive: true, mode: 0o700 })
  const path = indexFile(stateDir)
  const temp = `${path}.tmp.${process.pid}`
  writeFileSync(temp, JSON.stringify(index, null, 2), { mode: 0o600 })
  renameSync(temp, path)
}

/** Free bytes on the filesystem holding `dir`, or null when it cannot be read. */
export function freeBytes(dir: string): number | null {
  try {
    let at = dir
    while (!existsSync(at) && at !== '/') at = join(at, '..')
    const disk = statfsSync(at)
    return Number(disk.bavail) * Number(disk.bsize)
  } catch { return null }
}

/** The entries as they really are on disk: a missing file is dropped from the index, sizes read from the files. */
export function entries(stateDir: string): CachedEntry[] {
  const index = readIndex(stateDir)
  const kept: CachedEntry[] = []
  let changed = false
  for (const entry of index.entries) {
    try {
      const stat = statSync(entry.path)
      if (!stat.isFile()) { changed = true; continue }
      kept.push({ ...entry, size: stat.size })
    } catch { changed = true }
  }
  if (changed) writeIndex(stateDir, { entries: kept })
  return kept
}

export function usage(stateDir: string, limits: LimitsConfig): StoreUsage {
  const list = entries(stateDir)
  return { root: cacheDir(stateDir), used: list.reduce((sum, entry) => sum + entry.size, 0), entries: list.length, maxBytes: limits.maxBytes, minFreeBytes: limits.minFreeBytes, keep: limits.keep, free: freeBytes(cacheDir(stateDir)) }
}

/** Find a cached file by rule and sha256, if it is still on disk; marks it used now. */
export function find(stateDir: string, ruleId: string, sha256: string): CachedEntry | null {
  const index = readIndex(stateDir)
  const entry = index.entries.find(item => item.ruleId === ruleId && item.sha256 === sha256)
  if (!entry) return null
  try { if (!statSync(entry.path).isFile()) throw new Error('gone') }
  catch {
    writeIndex(stateDir, { entries: index.entries.filter(item => item !== entry) })
    return null
  }
  entry.usedAt = new Date().toISOString()
  const now = new Date()
  try { utimesSync(entry.path, now, now) } catch {}
  writeIndex(stateDir, index)
  return entry
}

/** Find any cached file with this sha256 (from any rule), marking it used now. */
export function findBySha(stateDir: string, sha256: string): CachedEntry | null {
  const entry = entries(stateDir).find(item => item.sha256 === sha256)
  if (!entry) return null
  const index = readIndex(stateDir)
  const hit = index.entries.find(item => item.path === entry.path)
  if (hit) { hit.usedAt = new Date().toISOString(); writeIndex(stateDir, index) }
  return entry
}

/** Hold a cached file while something reads it (a host upload, a flash), so the guard's cleanup leaves it alone. */
export function isHeld(path: string): boolean { return inflight.has(path) }

export function hold(path: string): () => void {
  inflight.add(path)
  let done = false
  return () => { if (!done) { done = true; inflight.delete(path) } }
}

/** A fresh temp path under the module's own tmp directory. */
export function tempFile(stateDir: string, name: string): string {
  const dir = tmpDir(stateDir)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const safe = name.replace(/[^A-Za-z0-9._+-]/g, '_').slice(0, 120) || 'download'
  return join(dir, `${process.pid}-${Date.now()}-${safe}`)
}

export interface Room { removed: CachedEntry[], usage: StoreUsage }

/**
 * Clean the store before a cache: remove this rule's entries beyond `keep` (oldest used first), then the oldest used
 * entries of any rule while the total would cross `maxBytes` or the disk would drop below `minFreeBytes` once `bytes`
 * more arrive. A file held (in use) is skipped. Throws when room cannot be made: the caller reports it and refuses.
 */
export function roomFor(stateDir: string, limits: LimitsConfig, needed: { ruleId: string, sha256: string, bytes: number }): Room {
  const removed: CachedEntry[] = []
  let list = entries(stateDir)
  const drop = (entry: CachedEntry): boolean => {
    if (inflight.has(entry.path)) return false
    try { rmSync(entry.path, { force: true }) } catch { return false }
    removed.push(entry)
    list = list.filter(item => item !== entry)
    return true
  }
  if (needed.bytes > limits.maxBytes) throw new Error(`镜像 ${formatBytes(needed.bytes)} 比自动缓存上限 ${formatBytes(limits.maxBytes)} 还大（limits.maxBytes）：拒绝缓存`)
  // Retention: this rule keeps its newest `keep` entries by last use (the incoming sha counts as one of them).
  const mine = list.filter(entry => entry.ruleId === needed.ruleId)
  const incomingKnown = mine.some(entry => entry.sha256 === needed.sha256)
  const ranked = [...mine].sort((a, b) => Date.parse(b.usedAt) - Date.parse(a.usedAt) || Date.parse(b.cachedAt) - Date.parse(a.cachedAt))
  const keepOthers = ranked.filter(entry => entry.sha256 !== needed.sha256).slice(0, Math.max(0, limits.keep - 1))
  const keepPaths = new Set(keepOthers.map(entry => entry.path))
  for (const entry of mine) {
    if (entry.sha256 === needed.sha256 && incomingKnown) continue
    if (!keepPaths.has(entry.path)) drop(entry)
  }
  // Size and disk: oldest used first across every rule until `bytes` more fit.
  const ordered = [...list].sort((a, b) => Date.parse(a.usedAt) - Date.parse(b.usedAt) || Date.parse(a.cachedAt) - Date.parse(b.cachedAt))
  let used = list.reduce((sum, entry) => sum + entry.size, 0) - (incomingKnown ? mine.find(entry => entry.sha256 === needed.sha256)!.size : 0)
  let free = freeBytes(cacheDir(stateDir))
  for (const entry of ordered) {
    const over = used + needed.bytes > limits.maxBytes
    const short = free !== null && free - needed.bytes < limits.minFreeBytes
    if (!over && !short) break
    const was = entry.size
    if (!drop(entry)) continue
    used -= was
    if (free !== null) free += was
  }
  if (removed.length) writeIndex(stateDir, { entries: list })
  const after = usage(stateDir, limits)
  const left = after.free
  if (after.used + needed.bytes > limits.maxBytes) throw new Error(`自动缓存放不下：已用 ${formatBytes(after.used)}，还要 ${formatBytes(needed.bytes)}，上限 ${formatBytes(limits.maxBytes)}；旧文件清不掉或被占用`)
  if (left !== null && left - needed.bytes < limits.minFreeBytes) throw new Error(`磁盘余量不够：还剩 ${formatBytes(left)}，缓存 ${formatBytes(needed.bytes)} 后会低于下限 ${formatBytes(limits.minFreeBytes)}（limits.minFreeBytes）`)
  return { removed, usage: after }
}

/** Move a verified temp file into the store and record it (replacing an older copy of the same sha for the rule). */
export function settle(stateDir: string, input: { ruleId: string, sha256: string, name: string, tempPath: string, size: number, version: string, pathInMarket: string }): CachedEntry {
  mkdirSync(cacheDir(stateDir), { recursive: true, mode: 0o700 })
  const dir = join(cacheDir(stateDir), input.ruleId)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const safe = input.name.replace(/[^A-Za-z0-9._+-]/g, '_').replace(/^\.+/, '_').slice(0, 120) || 'image'
  const path = join(dir, `${input.sha256.slice(0, 16)}-${safe}`)
  const index = readIndex(stateDir)
  // The same content cached under this rule before: the old file goes with the new entry.
  for (const old of index.entries.filter(item => item.ruleId === input.ruleId && item.sha256 === input.sha256 && item.path !== path)) {
    try { rmSync(old.path, { force: true }) } catch {}
  }
  renameSync(input.tempPath, path)
  const now = new Date().toISOString()
  const entry: CachedEntry = { ruleId: input.ruleId, sha256: input.sha256, name: safe, path, size: input.size, version: input.version, pathInMarket: input.pathInMarket, cachedAt: now, usedAt: now }
  const kept = index.entries.filter(item => !(item.ruleId === input.ruleId && item.sha256 === input.sha256))
  writeIndex(stateDir, { entries: [...kept, entry] })
  return entry
}

/** Remove one entry from the store. */
export function remove(stateDir: string, entry: CachedEntry): void {
  const index = readIndex(stateDir)
  writeIndex(stateDir, { entries: index.entries.filter(item => item.path !== entry.path) })
  try { rmSync(entry.path, { force: true }) } catch {}
}

/** Forget temp downloads left behind by a failed or cancelled run. */
export function cleanTmp(stateDir: string): void {
  const dir = tmpDir(stateDir)
  if (!existsSync(dir)) return
  for (const name of readdirSync(dir)) {
    try { rmSync(join(dir, name), { recursive: true, force: true }) } catch {}
  }
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1 << 30) return `${(bytes / (1 << 30)).toFixed(1)} GiB`
  if (bytes >= 1 << 20) return `${(bytes / (1 << 20)).toFixed(1)} MiB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KiB`
  return `${bytes} B`
}
