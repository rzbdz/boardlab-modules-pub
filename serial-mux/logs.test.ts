import { describe, expect, it } from 'vitest'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { bootSliceLines, BOOT_MARKS, bootStartLine, findBootLines } from 'boardlab'
import { readMuxLog } from './logs.ts'
import { bootMarksForSoc } from './boot.ts'
import { dir, useTempDir } from '../test/bench.ts'

useTempDir()

const K3 = bootMarksForSoc('k3')
const K1 = bootMarksForSoc('k1')
const ALL = [...BOOT_MARKS, ...K3]

/** Write a port's serial-mux day files; lines are written exactly as the daemon would append them. */
function writeLog(alias: string, files: Record<string, string>) {
  const at = join(dir, 'mux', 'logs', alias)
  mkdirSync(at, { recursive: true })
  for (const [day, body] of Object.entries(files)) writeFileSync(join(at, day), body)
  return join(dir, 'mux')
}

describe('serial-mux day logs', () => {
  it('reads lines across day files with stable `<day>:<offset>` positions and skips blank trailing lines', () => {
    const home = writeLog('com260', {
      '2026-12-19.log': '[2026-12-19 09:00:00] first\r\n[2026-12-19 09:00:01] second\n',
      '2026-12-20.log': '[2026-12-20 09:00:00] third',
    })
    const read = readMuxLog(home, 'com260', { meta: true })
    expect(read).toMatchObject({ total: 3, matched: 3, origin: '2026-12-19:0', base: 0 })
    const all = readMuxLog(home, 'com260', {})
    expect(all.lines).toEqual(['[2026-12-19 09:00:00] first', '[2026-12-19 09:00:01] second', '[2026-12-20 09:00:00] third'])
    expect(all.positions).toEqual(['2026-12-19:0', '2026-12-19:29', '2026-12-20:0'])
    expect(all.numbers).toEqual([0, 1, 2])
    expect(all.total).toBe(3)
    expect(readMuxLog(home, 'no-such-port', { meta: true })).toMatchObject({ total: 0, matched: 0 })
    expect(readMuxLog(home, 'no-such-port', {}).lines).toEqual([])
  })

  it('resolves a position inside a line, past a day or from a purged day to the nearest line, and reports snapped', () => {
    const home = writeLog('com260', {
      '2026-12-19.log': 'aaa\nbbb\n',
      '2026-12-20.log': 'ccc\nddd\n',
    })
    // Exact positions keep their day and offset.
    expect(readMuxLog(home, 'com260', { at: '2026-12-19:0', before: 0, after: 0 })).toMatchObject({ lines: ['aaa'], snapped: false, at: '2026-12-19:0' })
    expect(readMuxLog(home, 'com260', { at: '2026-12-20:4', before: 0, after: 0 })).toMatchObject({ lines: ['ddd'], snapped: false, at: '2026-12-20:4' })
    // Offset inside a line names that line, and says it snapped.
    expect(readMuxLog(home, 'com260', { at: '2026-12-19:1', before: 0, after: 0 })).toMatchObject({ lines: ['aaa'], snapped: true, at: '2026-12-19:0' })
    // Past a day's end: the next day's first line. Past the last day: the last kept line.
    expect(readMuxLog(home, 'com260', { at: '2026-12-19:99', before: 0, after: 0 })).toMatchObject({ lines: ['ccc'], snapped: true, at: '2026-12-20:0' })
    expect(readMuxLog(home, 'com260', { at: '2026-12-20:99', before: 0, after: 0 })).toMatchObject({ lines: ['ddd'], snapped: true, at: '2026-12-20:4' })
    // A day no longer kept: the next kept day's first line.
    expect(readMuxLog(home, 'com260', { at: '2026-12-18:0', before: 0, after: 0 })).toMatchObject({ lines: ['aaa'], snapped: true, at: '2026-12-19:0' })
    // A window around a position keeps the position it was asked for and the log's total.
    const window = readMuxLog(home, 'com260', { at: '2026-12-20:0', before: 1, after: 1 })
    expect(window).toMatchObject({ lines: ['bbb', 'ccc', 'ddd'], numbers: [1, 2, 3], positions: ['2026-12-19:4', '2026-12-20:0', '2026-12-20:4'], moreBefore: true, moreAfter: false })
  })

  it('searches, finds hits, finds boot marks and slices the last N boots from multiple boots across days', () => {
    // Three boots; the first crosses midnight, and the last has not printed its kernel line yet. Lines from the day
    // files read as one stream with positions and numbers that keep meaning the same lines.
    const first = [
      '[2026-12-19 23:59:58] sys: 0x10001200',
      '[2026-12-19 23:59:59] U-Boot SPL 2022.10',
    ].join('\n') + '\n'
    const second = [
      'OpenSBI v1.3',
      'sys: 0x10001200',
      'U-Boot SPL 2022.10',
      'OpenSBI v1.3',
      'U-Boot 2022.10 (Dec 21 2026)',
      'Linux version 6.6.0 (builder)',
      'sys: 0x10001200',
      'U-Boot SPL 2022.10',
      'OpenSBI v1.3',
      'U-Boot 2022.10 (Dec 21 2026)',
      'Linux version 6.6.0 (builder)',
      'login:',
    ].join('\n') + '\n'
    const home = writeLog('com260', { '2026-12-19.log': first, '2026-12-20.log': second })
    const lines = readMuxLog(home, 'com260', {}).lines
    const marked = readMuxLog(home, 'com260', { marks: ALL, maxMarks: 100_000 })
    expect(marked.marks?.map(mark => `${mark.line}:${mark.id}`)).toEqual(['0:rom', '1:spl', '2:opensbi', '3:rom', '4:spl', '5:opensbi', '6:uboot', '7:linux', '8:rom', '9:spl', '10:opensbi', '11:uboot', '12:linux'])
    const find = marked.marks!
    expect(find[0]).toMatchObject({ position: '2026-12-19:0', text: '[2026-12-19 23:59:58] sys: 0x10001200' })
    expect(bootStartLine(find, ALL, 1)).toBe(8)
    expect(bootStartLine(find, ALL, 2)).toBe(3)
    expect(bootStartLine(find, ALL, 3)).toBe(0)
    expect(bootStartLine(find, ALL, 99)).toBe(0)
    expect(bootSliceLines(lines, ALL, 1)[0]).toBe('sys: 0x10001200')
    expect(bootSliceLines(lines, ALL, 1)).toHaveLength(6)
    expect(bootSliceLines(lines, ALL, 2)).toHaveLength(11)
    expect(bootSliceLines(lines, ALL, 99)).toEqual(lines)
    // Search is case-insensitive unless regex, hits give every matching line number, and fromLine only searches after it.
    expect(readMuxLog(home, 'com260', { grep: 'Linux', limit: 10 })).toMatchObject({ matched: 2, lines: ['Linux version 6.6.0 (builder)', 'Linux version 6.6.0 (builder)'] })
    expect(readMuxLog(home, 'com260', { grep: 'linux', limit: 10 })).toMatchObject({ matched: 2 })
    expect(readMuxLog(home, 'com260', { grep: 'linux', regex: true, limit: 10 })).toMatchObject({ matched: 0, lines: [] })
    expect(readMuxLog(home, 'com260', { grep: 'login', hits: true })).toMatchObject({ hits: [13], matched: 1, lines: [] })
    expect(readMuxLog(home, 'com260', { grep: 'Linux', fromLine: 8, limit: 10 })).toMatchObject({ matched: 1, lines: ['Linux version 6.6.0 (builder)'] })
    // Marks with fromLine only cover the part of the log from that line on (the log reader's contract).
    const afterStart = readMuxLog(home, 'com260', { marks: ALL, maxMarks: 100_000, fromLine: 8 })
    expect(afterStart.marks?.map(mark => `${mark.line}:${mark.id}`)).toEqual(['8:rom', '9:spl', '10:opensbi', '11:uboot', '12:linux'])
    expect(afterStart.marks?.[0]?.position).toBe('2026-12-20:120')
  })

  it('recognizes the K3 and K1 boot ROM masks and leaves unknown SoCs to the core banners', () => {
    expect(K3).toEqual([{ id: 'rom', title: 'Boot ROM', pattern: 'sys: 0x10001200', flags: '', stage: 0, tone: 'rom' }])
    expect(K1.map(mark => mark.pattern)).toEqual(['sys: 0x1200\\b'])
    expect(bootMarksForSoc('unknown')).toEqual([])
    expect(bootMarksForSoc(null)).toEqual([])
    expect(bootMarksForSoc('K3')).toEqual(K3)
    expect(bootMarksForSoc('k1x')).toEqual([])
    expect(bootMarksForSoc('K1_board')).toEqual(K1)
    // A reboot line repeats the K3 sys line in a board record; only the boot ROM's own line at the start of a boot
    // matches the same mask, and a later stage no later than the previous starts a new boot.
    const lines = ['sys: 0x10001200', 'U-Boot SPL 2022.10', 'U-Boot 2022.10 (x)', 'sys: 0x10001200', 'U-Boot SPL 2022.10']
    expect(ALL.flatMap(mark => mark.id === 'rom' ? [mark.pattern] : [])).toEqual(['sys: 0x10001200'])
    expect(bootSliceLines(lines, ALL, 1)).toEqual(lines.slice(3))
    expect(bootStartLine(findBootLines({ length: lines.length, at: i => lines[i]! }, 0, ALL).marks, ALL, 2)).toBe(0)
  })
})
