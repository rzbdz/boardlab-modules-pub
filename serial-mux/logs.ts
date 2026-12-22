/**
 * Reading a serial-mux daemon's day logs as a log range: the append-only files `<home>/logs/<alias>/YYYY-MM-DD.log`
 * serial-mux writes for every port, read across days with line numbers and `<day>:<byte offset>` positions. The
 * daemon stays the writer; this is the read side shared by the serial adaptation layer (the local backend and any
 * other client of serial-mux logs). Boot slicing (`boot=N`) is done by core from `marks` and `fromLine`, so this
 * reader answers searches, windows, marks and metadata over the day files without any board-specific knowledge.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { readLog, type LogQuery, type LogRange } from 'boardlab'

const DAY = /^\d{4}-\d{2}-\d{2}\.log$/

/** All lines of a serial-mux port's kept day files, oldest day first, with their positions. */
export function muxLogLines(home: string, alias: string): { lines: string[], positions: string[], files: string[], sizes: Map<string, number> } {
  const dir = join(home, 'logs', alias)
  const lines: string[] = [], positions: string[] = [], files: string[] = []
  const sizes = new Map<string, number>()
  if (!existsSync(dir)) return { lines, positions, files, sizes }
  for (const name of readdirSync(dir).filter(name => DAY.test(name)).sort()) {
    const day = name.slice(0, 10)
    const bytes = readFileSync(join(dir, name))
    sizes.set(day, bytes.length)
    files.push(name)
    let start = 0
    for (let at = 0; at <= bytes.length; at++) {
      if (at < bytes.length && bytes[at] !== 0x0a) continue
      if (at === start && at === bytes.length) break
      const raw = bytes.subarray(start, at).toString('utf8').replace(/\r$/, '')
      lines.push(raw)
      positions.push(`${day}:${start}`)
      start = at + 1
    }
  }
  return { lines, positions, files, sizes }
}

/** A day file's line starts and size: line numbers are 0-based across the day files, in name order. */
function dayIndex(positions: string[], sizes: Map<string, number>): Map<string, { first: number, offsets: number[], size: number }> {
  const days = new Map<string, { first: number, offsets: number[], size: number }>()
  positions.forEach((position, number) => {
    const split = position.indexOf(':')
    const day = position.slice(0, split), offset = Number(position.slice(split + 1))
    let entry = days.get(day)
    if (!entry) { entry = { first: number, offsets: [], size: sizes.get(day) ?? 0 }; days.set(day, entry) }
    entry.offsets.push(offset)
  })
  return days
}

/**
 * Resolve a serial-mux position (`<day>:<byte offset>`) to a line number and whether it snapped. An offset inside a
 * line names that line; an offset past the end, or a day no longer kept, names the next line there is (the last one at
 * the end), as the host's own log reader does.
 */
function lineOfPosition(positions: string[], days: Map<string, { first: number, offsets: number[], size: number }>, at: string): { line: number, snapped: boolean } {
  const exact = positions.indexOf(at)
  if (exact >= 0) return { line: exact, snapped: false }
  const match = /^(\d{4}-\d{2}-\d{2}):(\d+)$/.exec(at)
  if (!match) return { line: Math.max(0, positions.length - 1), snapped: true }
  const [, day, offText] = match
  const off = Number(offText)
  const own = days.get(day)
  if (own && off < own.size) {
    // An offset inside a line names that line (the last offset <= the byte in the day file).
    let index = -1
    for (let at = 0; at < own.offsets.length; at++) { if (own.offsets[at]! <= off) index = at; else break }
    if (index >= 0) return { line: own.first + index, snapped: own.offsets[index] !== off }
    return { line: own.first, snapped: true }
  }
  // Past the day's end, or a day no longer kept: the next day's first line, or the last kept line at the end of the log.
  const later = [...days.keys()].filter(name => name > day).sort()[0]
  if (later !== undefined) return { line: days.get(later)!.first, snapped: true }
  return { line: Math.max(0, positions.length - 1), snapped: true }
}

/** The line `at` names in a mux window (`readLog` gives its at as `bmux:<line>`), or undefined when it names none. */
function atLine(at: string | null | undefined): number | undefined {
  const match = at ? /^bmux:(\d+)$/.exec(at) : null
  return match ? Number(match[1]) : undefined
}

/** A serial-mux port's log as a `LogQuery` asks: meta, a window, marks or a search. */
export function readMuxLog(home: string, alias: string, query: LogQuery, signal?: AbortSignal): LogRange {
  const { lines, positions, sizes } = muxLogLines(home, alias)
  const total = lines.length
  const origin = positions[0] ?? null
  if (query.meta) return { lines: [], matched: total, truncated: false, total, base: 0, ...(origin !== null ? { origin } : {}) }
  let asked = query
  let snappedAt: boolean | undefined
  if (query.at != null && query.at !== 'start' && query.at !== 'end' && !query.at.startsWith('line:')) {
    const resolved = lineOfPosition(positions, dayIndex(positions, sizes), query.at)
    asked = { ...query, at: `line:${resolved.line}` }
    snappedAt = resolved.snapped
  }
  const found = readLog(lines, 0, 'mux', asked, undefined, signal)
  const positionOf = (number: number | undefined) => number === undefined ? undefined : positions[number] ?? ''
  const out: LogRange = {
    ...found,
    total, base: 0, ...(origin !== null ? { origin } : {}),
    ...(found.numbers ? { positions: found.numbers.map(number => positionOf(number) ?? '') } : found.positions ? { positions: found.positions.map((_, at) => positionOf(found.numbers?.[at] ?? at) ?? '') } : {}),
    ...(found.marks ? { marks: found.marks.map(mark => ({ ...mark, position: positionOf(mark.line) })) } : {}),
    ...(found.at !== undefined && found.at !== null ? { at: positionOf(atLine(found.at)) ?? found.at } : {}),
    ...(snappedAt !== undefined && query.at != null ? { snapped: snappedAt || !!found.snapped } : {}),
  }
  return out
}
