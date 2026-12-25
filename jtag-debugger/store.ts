/**
 * Persistence for the jtag-debugger module beyond attachments: per-debugger setting overrides (scenario / topology /
 * timeout / cfg / log), saved profiles, and named snapshots (register snapshots and segmented memory dumps).
 *
 * The database handle is the module's own `lab.kernel.db` (SQLite through node:sqlite); this file only names the
 * tables and JSON encode/decode, so it is easy to test with an in-memory database.
 */
import type { HostOverride, Profile } from './profiles.ts'

export interface DbLike {
  prepare(sql: string): {
    run(...args: unknown[]): unknown
    get(...args: unknown[]): unknown
    all(...args: unknown[]): unknown[]
  }
}

export interface StoredSnapshot {
  debugger: string
  name: string
  board: string | null
  kind: 'registers' | 'dump'
  createdAt: string
  /** Settings / topology / scenario in effect when the snapshot was taken. */
  meta: Record<string, unknown>
  /** Register snapshot: label → value. Dump: `{ address, length, width, segments: [{ address, words, error? }] }`. */
  data: Record<string, unknown>
}

export const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS jtag_overrides (debugger TEXT PRIMARY KEY, data TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS jtag_profiles (name TEXT PRIMARY KEY, data TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS jtag_snapshots (debugger TEXT NOT NULL, name TEXT NOT NULL, board TEXT, kind TEXT NOT NULL, created_at TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(debugger, name))',
]

export function ensureSchema(db: DbLike): void {
  for (const sql of SCHEMA) db.prepare(sql).run()
}

const parse = <T>(text: unknown, fallback: T): T => {
  if (typeof text !== 'string' || !text) return fallback
  try { return JSON.parse(text) as T } catch { return fallback }
}

export function readOverride(db: DbLike, debuggerId: string): HostOverride | undefined {
  const row = db.prepare('SELECT data FROM jtag_overrides WHERE debugger=?').get(debuggerId) as { data?: string } | undefined
  const data = parse<HostOverride | null>(row?.data, null)
  return data && typeof data === 'object' ? data : undefined
}

export function writeOverride(db: DbLike, debuggerId: string, override: HostOverride | undefined): void {
  if (!override || Object.keys(override).length === 0) { db.prepare('DELETE FROM jtag_overrides WHERE debugger=?').run(debuggerId); return }
  db.prepare('INSERT INTO jtag_overrides(debugger, data) VALUES(?,?) ON CONFLICT(debugger) DO UPDATE SET data=excluded.data').run(debuggerId, JSON.stringify(override))
}

export function clearOverride(db: DbLike, debuggerId: string): void {
  db.prepare('DELETE FROM jtag_overrides WHERE debugger=?').run(debuggerId)
}

export function readProfiles(db: DbLike, builtin: Profile[]): Profile[] {
  const rows = db.prepare('SELECT name, data FROM jtag_profiles ORDER BY name').all() as Array<{ name: string, data: string }>
  const saved = rows.flatMap(row => {
    const data = parse<Profile | null>(row.data, null)
    return data && typeof data === 'object' ? [{ ...data, name: String(row.name), builtin: false }] : []
  })
  return [...builtin.map(item => ({ ...item, builtin: true })), ...saved]
}

export function saveProfile(db: DbLike, profile: Profile): void {
  const { name, about, builtin: _builtin, ...settings } = profile
  db.prepare('INSERT INTO jtag_profiles(name, data) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET data=excluded.data').run(name, JSON.stringify({ ...settings, ...(about ? { about } : {}) }))
}

export function deleteProfile(db: DbLike, name: string): boolean {
  const found = db.prepare('SELECT name FROM jtag_profiles WHERE name=?').get(name)
  if (!found) return false
  db.prepare('DELETE FROM jtag_profiles WHERE name=?').run(name)
  return true
}

export function listSnapshots(db: DbLike, debuggerId?: string): StoredSnapshot[] {
  const rows = (debuggerId
    ? db.prepare('SELECT debugger, name, board, kind, created_at, data FROM jtag_snapshots WHERE debugger=? ORDER BY created_at DESC').all(debuggerId)
    : db.prepare('SELECT debugger, name, board, kind, created_at, data FROM jtag_snapshots ORDER BY created_at DESC').all()) as Array<{ debugger: string, name: string, board: string | null, kind: string, created_at: string, data: string }>
  return rows.map(row => {
    const data = parse<Record<string, unknown>>(row.data, {})
    return {
      debugger: row.debugger, name: row.name, board: row.board ?? null,
      kind: row.kind === 'dump' ? 'dump' as const : 'registers' as const,
      createdAt: row.created_at, meta: (data.meta as Record<string, unknown>) ?? {}, data: (data.data as Record<string, unknown>) ?? {},
    }
  })
}

export function readSnapshotByName(db: DbLike, debuggerId: string, name: string): StoredSnapshot | null {
  const rows = db.prepare('SELECT debugger, name, board, kind, created_at, data FROM jtag_snapshots WHERE debugger=? AND name=?').all(debuggerId, name) as Array<{ debugger: string, name: string, board: string | null, kind: string, created_at: string, data: string }>
  const row = rows[0]
  if (!row) return null
  const parsed = parse<{ meta?: Record<string, unknown>, data?: Record<string, unknown> }>(row.data, {})
  return {
    debugger: row.debugger, name: row.name, board: row.board ?? null,
    kind: row.kind === 'dump' ? 'dump' : 'registers', createdAt: row.created_at,
    meta: parsed.meta ?? {}, data: parsed.data ?? {},
  }
}

export function saveSnapshot(db: DbLike, snap: StoredSnapshot): void {
  db.prepare('INSERT INTO jtag_snapshots(debugger, name, board, kind, created_at, data) VALUES(?,?,?,?,?,?) ' +
    'ON CONFLICT(debugger, name) DO UPDATE SET board=excluded.board, kind=excluded.kind, created_at=excluded.created_at, data=excluded.data')
    .run(snap.debugger, snap.name, snap.board, snap.kind, snap.createdAt, JSON.stringify({ meta: snap.meta, data: snap.data }))
}

export function deleteSnapshot(db: DbLike, debuggerId: string, name: string): boolean {
  const found = db.prepare('SELECT name FROM jtag_snapshots WHERE debugger=? AND name=?').get(debuggerId, name)
  if (!found) return false
  db.prepare('DELETE FROM jtag_snapshots WHERE debugger=? AND name=?').run(debuggerId, name)
  return true
}

/** A snapshot name safe to use in a file name and a URL path: letters, digits, dot, dash, underscore. */
export const snapshotNameOk = (name: string) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)
