/**
 * A board host's console log as boardlab reads it: the `boardctrl dut logs` arguments a log query becomes, and its answer
 * (in the host's words) as a log range. The host keeps each console's log by day and indexes it, so it reads a window
 * around a line, the numbers of every match and the boot lines where the log is.
 */
import { bootStartLine, readLog, type LabConfig, type LogQuery, type BootMark, type LogRange } from 'boardlab'

/** A board host's answer to `boardctrl dut logs`: its lines, numbered and placed (an older host gives only the lines). */
export interface HostLog {
  lines: string[], matched?: number, truncated?: boolean, positions?: Array<string | null>, numbers?: number[], total?: number
  origin?: string | null
  hits?: number[], hits_truncated?: boolean, marks?: Array<{ line: number, id: string, text: string, position?: string }>, marks_truncated?: boolean
  at?: string | null, more_before?: boolean, more_after?: boolean, snapped?: boolean
}

/** The `boardctrl dut logs <device>` arguments for a query: a window around `at`, or a search with what it also asks for. */
export function logArgs(device: string, query: LogQuery): string[] {
  if (query.meta) return ['dut', 'logs', device, '--meta']
  if (query.at != null) return ['dut', 'logs', device, '--at', query.at, '--before', String(query.before ?? 0), '--after', String(query.after ?? 0)]
  return ['dut', 'logs', device,
    ...(query.since ? ['--since', query.since] : []), ...(query.until ? ['--until', query.until] : []),
    ...(query.grep ? ['--grep', query.grep] : []), ...(query.regex ? ['--regex'] : []),
    '--limit', String(query.limit ?? 20000), ...(query.first ? ['--first'] : []),
    ...(query.hits ? ['--hits', ...(query.maxHits ? ['--max-hits', String(query.maxHits)] : [])] : []),
    ...(query.marks ? ['--marks', JSON.stringify(query.marks.map(({ id, pattern, flags }) => ({ id, pattern, flags: flags ?? '' }))), ...(query.maxMarks ? ['--max-marks', String(query.maxMarks)] : [])] : []),
    ...(query.fromLine !== undefined ? ['--from-line', String(query.fromLine)] : []),
  ]
}

/** What the host answered, as a log range: its line numbers start at 0 (its oldest kept line), its positions its own. */
export function logRange(found: HostLog, window: boolean): LogRange {
  // A host from before `origin` (installed before the log's shape named it) still numbers its lines from 0: its first
  // line's position, when this answer is the window at the start of the log, is the origin.
  const origin = found.origin !== undefined ? found.origin
    : window && found.numbers?.[0] === 0 && found.positions?.[0] ? found.positions[0] : undefined
  return {
    lines: found.lines, matched: found.matched ?? found.lines.length, truncated: found.truncated ?? false,
    ...(found.positions ? { positions: found.positions.map(position => position ?? '') } : {}), ...(found.numbers ? { numbers: found.numbers } : {}),
    ...(found.total !== undefined ? { total: found.total, base: 0 } : {}),
    ...(origin !== undefined ? { origin } : {}),
    ...(found.hits ? { hits: found.hits, hitsTruncated: !!found.hits_truncated } : {}),
    ...(found.marks ? { marks: found.marks, marksTruncated: !!found.marks_truncated } : {}),
    ...(window ? { at: found.at ?? null, moreBefore: !!found.more_before, moreAfter: !!found.more_after, snapped: !!found.snapped } : {}),
  }
}

/** A board's boot marks are kept this long: they change only with the site's SoC facts. */
const MARKS_TTL_MS = 10 * 60_000

/** What each board's marks were, and when they were read. One cache for the module: a site sync drops all of it. */
const knownMarks = new Map<string, { at: number, value: Promise<BootMark[]> }>()

/** The site changed (its SoC facts may have): every board's marks are read again when next asked. */
export function forgetBootMarks() { knownMarks.clear() }

/**
 * A board's boot marks (`boardctrl dut boot-marks`: its SoC's boot ROM lines and any the site adds), asked once a while per
 * board. An older host has none, and the core's still apply.
 */
export function bootMarksOf(ask: (config: LabConfig, device: string) => Promise<{ marks?: BootMark[] }>) {
  const known = knownMarks
  return (config: LabConfig, device: string): Promise<BootMark[]> => {
    const key = `${config.url}\0${device}`, now = Date.now(), had = known.get(key)
    if (had && now - had.at < MARKS_TTL_MS) return had.value
    const value = ask(config, device).then(got => Array.isArray(got.marks) ? got.marks : [], () => [])
    known.set(key, { at: now, value })
    return value
  }
}

/** How many of its last lines a host too old to index its logs is asked for, to read them here instead. */
export const OLD_HOST_LINES = 20_000

/** Whether a query asks for what only a host that indexes its logs answers. */
export function newerQuery(query: LogQuery): boolean {
  return query.at != null || !!query.hits || !!query.marks || query.fromLine !== undefined || !!query.meta
}

/** A host's refusal of flags it does not know: one installed before it indexed its logs. */
export function olderHost(error: unknown): boolean {
  return /unknown parameter|unrecognized arguments|invalid choice|no such option/i.test((error as Error)?.message ?? '')
}

/**
 * A query for a host that indexes its logs but predates `--meta` (installed before the meta flag existed, still
 * answering indexed windows): its shape from the indexed index, not from reading twenty thousand lines as the last
 * lines of an ancient host. `at=line:0&after=0` names the log's first line (a window at `start` reads `after` lines
 * past it, so `after=0` returns none), whose position is its origin.
 */
export function oldMetaQuery(device: string): string[] {
  return ['dut', 'logs', device, '--at', 'line:0', '--before', '0', '--after', '0']
}

/** A host's answer to that meta window, as a log's shape: its true size, long numbering and origin. */
export function logMetaOf(found: HostLog): LogRange {
  const total = found.total ?? found.matched ?? 0
  const origin = found.origin ?? (Array.isArray(found.positions) && found.positions[0] && found.numbers?.[0] === 0 ? found.positions[0] : null)
  return {
    lines: [], matched: total, truncated: false, total, base: 0,
    ...(origin !== undefined ? { origin } : {}),
    ...(found.positions && found.positions.length ? { positions: found.positions.map(position => position ?? ''), numbers: found.numbers ?? [0] } : {}),
  }
}

/** Whether a query is a metadata-only read. */
export const isMeta = (query: LogQuery): boolean => query.meta === true

/**
 * A query answered from the last lines of a host too old to index its logs, numbered from the first of them: the same
 * answer the console's buffer gives, so the page reads such a host as it reads a board without a log of its own.
 */
export function oldHostLog(found: HostLog, query: LogQuery): LogRange {
  return readLog(found.lines, 0, 'old', query)
}

/** The first line of the last `boot` boots among a log's marked lines and marks; null when no boot line. */
export function bootCut(marked: readonly { line: number, id: string }[], marks: readonly BootMark[], boot: number): number | null {
  return bootStartLine(marked, marks, boot)
}

/** Whether a query asks for what only a host that indexes its logs answers. */
export function indexedQuery(query: LogQuery): boolean {
  return newerQuery(query) || query.boot !== undefined
}
