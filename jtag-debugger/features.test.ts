/**
 * The pure parts of feedback #128/#129 and #132/#134, no hardware and no ssh:
 *
 * - scenario profiles map to explicit gdb monitors / OpenOCD TCL sets; overrides are validated, merged with profiles
 *   and applied to the effective host (status shows what OpenOCD/gdb really run);
 * - the error quick-reference (ERROR_SHEET) matches OpenOCD/gdb log patterns and filters benign noise; slow-DMI
 *   timeouts are told apart from DM-busy ones;
 * - segmented dump: stop-on-error with what was read so far, benign `unsupported access size` filtered out, named
 *   snapshots exported to text and a minimal zip, and compared;
 * - the module store (overrides, profiles, snapshots) works in an in-memory SQLite database.
 */
import { describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import {
  BUILTIN_PROFILES, DEFAULT_COMMAND_TIMEOUT_SEC, RELAXED_COMMAND_TIMEOUT_SEC, SCENARIOS, HALTED_HINT, applyOverride,
  customTopologySets, describeSettings, effectiveSets, extractOverrideFields, normalizeOverride, openocdArgv, parseTimeoutSec,
  replaceConfig, scenarioOf, shellWords, targetStateOf, topologySets,
} from './profiles.ts'
import { ERROR_SHEET, diagnoseSummary, filterBenignLines, isSlowDmi, logErrors, matchErrors } from './diagnose.ts'
import {
  DEFAULT_SEGMENT_BYTES, MAX_DUMP_BYTES, compareSnapshots, crc32, diffWords, dumpFromText, dumpToText, dumpWords,
  makeZip, parseAddress, parseWords, segmentCommand, segmentedDump, snapshotText,
} from './dump.ts'
import { clearOverride, deleteProfile, deleteSnapshot, ensureSchema, listSnapshots, readOverride, readProfiles, readSnapshotByName, saveProfile, saveSnapshot, snapshotNameOk, writeOverride } from './store.ts'

const HOST = {
  id: 'k3-75', ssh: 'root@board-host', tcl: '127.0.0.1:16663', gdb: '127.0.0.1:3340',
  openocd: '/opt/jtag/openocd -f /opt/jtag/run/k3.cfg', openocdLog: '/var/log/openocd-k3.log',
}

describe('scenario profiles (#128/#129)', () => {
  it('maps the three scenarios to explicit virt2phys / mem_access settings', () => {
    expect(SCENARIOS.map(item => item.id)).toEqual(['physical', 'linux-virtual', 'firmware'])
    expect(scenarioOf('physical')).toMatchObject({ virt2phys: 'off', memAccess: 'sysbus' })
    expect(scenarioOf('linux-virtual')).toMatchObject({ virt2phys: 'sw', memAccess: 'none' })
    expect(scenarioOf('firmware')).toMatchObject({ virt2phys: 'off', memAccess: 'sysbus' })
    expect(scenarioOf('MMIO')?.id).toBe('physical')
    expect(scenarioOf('kernel')?.id).toBe('linux-virtual')
    expect(scenarioOf('nonsense')).toBeNull()
  })

  it('offers the built-in profiles the page/CLI load', () => {
    expect(BUILTIN_PROFILES.map(item => item.name)).toEqual(['k3-brom-1x1', 'k3-linux-virtual', 'physical-mmio'])
    expect(BUILTIN_PROFILES[0]).toMatchObject({ scenario: 'firmware', topology: '1x1', timeoutSec: DEFAULT_COMMAND_TIMEOUT_SEC })
    expect(BUILTIN_PROFILES[1]).toMatchObject({ scenario: 'linux-virtual', topology: '4x4' })
  })

  it('validates overrides and rejects unknown values with a reason', () => {
    const good = normalizeOverride({ scenario: 'linux-virtual', topology: '2x2', virt2phys: 'hw', memAccess: 'abstract', timeoutSec: '12', cfg: '/a/k3.cfg', log: '/var/log/oc.log' })
    expect(good.problems).toEqual([])
    expect(good.override).toEqual({ scenario: 'linux-virtual', topology: '2x2', virt2phys: 'hw', memAccess: 'abstract', timeoutSec: 12, cfg: '/a/k3.cfg', log: '/var/log/oc.log' })
    const bad = normalizeOverride({ scenario: 'nope', topology: 'weird', virt2phys: 'full', memAccess: 'magic', timeoutSec: '-1' })
    expect(bad.problems.join('\n')).toContain('不认识的场景 nope')
    expect(bad.problems.join('\n')).toContain('不认识的拓扑 weird')
    expect(bad.problems.join('\n')).toContain('virt2phys "full"')
    expect(bad.problems.join('\n')).toContain('mem-access "magic"')
    expect(bad.problems.join('\n')).toContain('timeout "-1"')
    expect(parseTimeoutSec('2.5')).toBe(2.5)
    expect(parseTimeoutSec('0')).toBeNull()
    expect(parseTimeoutSec('abc')).toBeNull()
  })

  it('builds custom topology sets (CLUSTERS + CLUSTERx_COREIDS) and rejects malformed ones', () => {
    expect(customTopologySets('0 1', '0 1 2 3')).toEqual({ CLUSTERS: '{0 1}', CLUSTER0_COREIDS: '{0 1 2 3}', CLUSTER1_COREIDS: '{0 1 2 3}' })
    expect(customTopologySets('0 2', '0 1;2 3')).toEqual({ CLUSTERS: '{0 2}', CLUSTER0_COREIDS: '{0 1}', CLUSTER2_COREIDS: '{2 3}' })
    expect(customTopologySets('0 1', '0 1;2 3;4')).toBeNull()
    expect(customTopologySets('x', '0')).toBeNull()
    expect(topologySets('custom', '0', '0 1')).toEqual({ sets: { CLUSTERS: '{0}', CLUSTER0_COREIDS: '{0 1}' } })
    expect(topologySets('custom', '0', '')).toBeNull()
    expect(topologySets('1x1')).toEqual({ cores: '1x1', sets: { CLUSTERS: '{0}', CLUSTER0_COREIDS: '{0}' } })
  })

  it('applies an override to the effective host: monitors, OpenOCD argv sets, timeout, -f cfg and log', () => {
    const { override } = normalizeOverride({ scenario: 'linux-virtual', topology: '1x1', timeoutSec: '12', cfg: '/opt/jtag/run/k3-sleep.cfg', log: '/var/log/sleep.log' })
    const effective = applyOverride(HOST, override)
    expect(effective.gdbVirt2Phys).toBe('sw')
    expect(effective.gdbMemAccess).toBe('none')
    expect(effective.commandTimeoutSec).toBe(12)
    expect(effective.openocdLog).toBe('/var/log/sleep.log')
    const argv = openocdArgv(effective)
    expect(argv).toContain('set CLUSTERS {0}')
    expect(argv).toContain('riscv set_command_timeout_sec 12')
    expect(argv).toContain('/opt/jtag/run/k3-sleep.cfg')
    expect(argv).not.toContain('/opt/jtag/run/k3.cfg')
    // The `-c` arguments come before the first -f (OpenOCD sources the config with the variables already set).
    expect(argv.indexOf('-c')).toBeLessThan(argv.indexOf('-f'))
    // Explicit virt2phys/memAccess win over the scenario; physical puts sysbus back.
    const physical = applyOverride(HOST, normalizeOverride({ scenario: 'physical' }).override)
    expect(physical.gdbVirt2Phys).toBe('off')
    expect(physical.gdbMemAccess).toBe('sysbus')
    const explicit = applyOverride(HOST, normalizeOverride({ scenario: 'linux-virtual', virt2phys: 'hw', memAccess: 'sysbus' }).override)
    expect(explicit.gdbVirt2Phys).toBe('hw')
    expect(explicit.gdbMemAccess).toBe('sysbus')
  })

  it('without an override the host is untouched (back-compatible defaults)', () => {
    expect(applyOverride(HOST, undefined)).toBe(HOST)
    expect(applyOverride(HOST, {})).toBe(HOST)
    expect(openocdArgv(HOST)).toEqual(['/opt/jtag/openocd', '-f', '/opt/jtag/run/k3.cfg'])
    const settings = describeSettings(HOST)
    expect(settings.gdb.commandTimeoutSec).toBe(DEFAULT_COMMAND_TIMEOUT_SEC)
    expect(settings.gdb.commandTimeoutConfigured).toBe(false)
    expect(settings.topology.explicit).toBe(false)
    expect(settings.scenario).toBeNull()
    expect(RELAXED_COMMAND_TIMEOUT_SEC).toBe(30)
  })

  it('describes the actual settings for status: scenario, topology, monitors, OpenOCD argv and log', () => {
    const effective = applyOverride(HOST, normalizeOverride({ scenario: 'firmware', topology: '1x1' }).override)
    const described = describeSettings(effective, readOverrideOf(effective))
    expect(described.scenario).toMatchObject({ id: 'firmware' })
    expect(described.topology.name).toBe('1x1')
    expect(described.topology.about).toContain('CLUSTERS={0}')
    expect(described.gdb.monitors).toEqual(['monitor riscv virt2phys_mode off', 'monitor riscv set_mem_access sysbus'])
    expect(described.openocd.sets).toEqual({ CLUSTERS: '{0}', CLUSTER0_COREIDS: '{0}' })
    expect(described.openocd.argv.join(' ')).toContain('set CLUSTERS {0}')
    expect(described.openocd.logPath).toBe('/var/log/openocd-k3.log')
    expect(described.openocd.cfgFiles).toEqual(['/opt/jtag/run/k3.cfg'])
  })

  it('reads override fields from CLI flags / form values, with defaults left out', () => {
    const flags = new Map<string, string | true>([['mode', 'firmware'], ['topology', '1x1'], ['mem-access', 'sysbus'], ['timeout', '8'], ['running', true], ['log', '']])
    expect(extractOverrideFields(flags)).toEqual({ scenario: 'firmware', topology: '1x1', memAccess: 'sysbus', timeoutSec: '8' })
    expect(extractOverrideFields({ scenario: 'physical', coreIds: '0 1', timeoutSec: 3 })).toEqual({ scenario: 'physical', coreIds: '0 1', timeoutSec: 3 })
  })

  it('replaces the -f config on an OpenOCD command line, or appends one', () => {
    expect(shellWords(replaceConfig(`/opt/openocd -f '/opt/a b/k3.cfg' -c 'set X 1'`, '/opt/new.cfg'))).toEqual(['/opt/openocd', '-f', '/opt/new.cfg', '-c', 'set X 1'])
    expect(shellWords(replaceConfig('/opt/openocd -d', '/opt/new.cfg'))).toEqual(['/opt/openocd', '-d', '-f', '/opt/new.cfg'])
    expect(effectiveSets({ ...HOST, cores: '1x1', openocdSets: { CLUSTERS: '{0 1}', OTHER: 'x' } })).toEqual({ CLUSTERS: '{0 1}', CLUSTER0_COREIDS: '{0}', OTHER: 'x' })
  })

  it('reports the halted hint with the continue command and the target state', () => {
    expect(HALTED_HINT('k3-75')).toContain('boardlab jtag continue k3-75')
    expect(HALTED_HINT('k3-75')).toContain('Write to device failed')
    expect(targetStateOf([{ state: 'halted' }, { state: 'unavailable' }])).toBe('halted')
    expect(targetStateOf([{ state: 'running' }, { state: 'halted' }])).toBe('running')
    expect(targetStateOf([{ state: 'unknown' }])).toBe('unknown')
    expect(targetStateOf([])).toBe('none')
  })
})

/** A stand-alone override holder for describeSettings (the store's version is tested below). */
function readOverrideOf(_host: unknown) {
  return normalizeOverride({ scenario: 'firmware', topology: '1x1' }).override
}

describe('the error quick-reference (#129)', () => {
  it('has a row per pattern family, each with meaning and advice', () => {
    const ids = ERROR_SHEET.map(entry => entry.id)
    for (const id of ['missing-cfg', 'probe', 'progbuf', 'dm-busy', 'gdb-client', 'dm-state', 'examine', 'timeout', 'slow-dmi', 'gdb-lost', 'benign-access-size']) expect(ids).toContain(id)
    for (const entry of ERROR_SHEET) { expect(entry.title.length).toBeGreaterThan(0); expect(entry.meaning.length).toBeGreaterThan(0); expect(entry.advice.length).toBeGreaterThan(0) }
  })

  it('matches log patterns to rows, as a status diagnosis summary shows', () => {
    expect(matchErrors("Error: Can't find /tmp/k3.cfg").map(entry => entry.id)).toContain('missing-cfg')
    expect(matchErrors('Error: LIBUSB_ERROR_NO_DEVICE').map(entry => entry.id)).toContain('probe')
    expect(matchErrors('Error: abstractcs=0x2001002 busy').map(entry => entry.id)).toContain('dm-busy')
    expect(matchErrors('Error: no more connections allowed').map(entry => entry.id)).toContain('gdb-client')
    expect(matchErrors('Remote communication error. Target disconnected.').map(entry => entry.id)).toContain('gdb-lost')
    const benign = diagnoseSummary('Error: unsupported access size 0x0\nInfo : Examination succeed')
    // Benign noise alone is not an error: the diagnosis stays healthy and the matched row is marked benign.
    expect(benign.matched.map(entry => entry.id)).toContain('benign-access-size')
    expect(benign.matched.find(entry => entry.id === 'benign-access-size')?.benign).toBe(true)
    expect(benign.healthy).toBe(true)
    expect(benign.advice).toBeUndefined()
    // A real error is unhealthy and carries the quick-reference advice.
    const broken = diagnoseSummary('Error: Can\'t find /opt/jtag/run/k3.cfg')
    expect(broken.healthy).toBe(false)
    expect(broken.advice).toContain('不需要断电')
  })

  it('filters benign lines and lists only real errors', () => {
    const log = [
      'Info : clock speed 2000 kHz',
      'Error: unsupported access size 0x0',
      'Error: Timed out after 5s waiting for busy to go low',
      'Error: [k3.x100.0] not examined',
    ].join('\n')
    expect(filterBenignLines(log)).not.toContain('unsupported access size')
    const errors = logErrors(log)
    expect(errors).toHaveLength(2)
    expect(errors.join('\n')).not.toContain('unsupported access size')
    expect(errors.join('\n')).toContain('Timed out after 5s')
  })

  it('tells a slow-DMI timeout (widen the command timeout) apart from a DM stuck busy (power cycle)', () => {
    expect(isSlowDmi('Error: DMI operation didn\'t complete within 5s')).toBe(true)
    expect(isSlowDmi('Error: Timed out after 5s waiting for sbbusy to go low')).toBe(false)
    expect(isSlowDmi('Error: abstractcs=0x2001002 busy\nError: Timed out after 5s waiting for busy to go low')).toBe(false)
    expect(isSlowDmi('Error: LIBUSB_ERROR_NO_DEVICE')).toBe(false)
    expect(isSlowDmi('Info : Examination succeed')).toBe(false)
  })
})

describe('segmented dump, snapshots, export and compare (#128/#129 §5)', () => {
  it('reads a range in segments, keeping what was read and stopping on the first real error', async () => {
    const commands: string[] = []
    const result = await segmentedDump({
      start: 0xd428285c, length: 32, segmentBytes: 16, debugger: 'k3-75',
      readSegment: async command => {
        commands.push(command)
        if (commands.length === 1) return '0xd428285c:\t0x11111111\t0x22222222\t0x33333333\t0x44444444\n'
        return 'Error: Timed out after 5s waiting for sbbusy to go low\n'
      },
    })
    expect(commands).toEqual(['x/4wx 0xd428285c', 'x/4wx 0xd428286c'])
    expect(DEFAULT_SEGMENT_BYTES).toBe(256)
    expect(result.ok).toBe(false)
    expect(result.segments).toHaveLength(2)
    expect(result.segments[0]!.words).toHaveLength(4)
    expect(result.segments[1]!.error).toContain('Timed out after 5s')
    expect(result.bytesRead).toBe(16)
    expect(result.length).toBe(32)
    expect(result.stoppedAt).toBe('0xd428286c')
    expect(result.error).toContain('Timed out')
  })

  it('clamps an over-large dump to the hard cap and filters benign access-size lines', async () => {
    const big = await segmentedDump({
      start: 0, length: MAX_DUMP_BYTES * 4, segmentBytes: 1024, readSegment: async () => [], // expects string; replaced below
    } as never).catch(() => null)
    expect(big).toBeNull()
    const result = await segmentedDump({
      start: 0x1000, length: MAX_DUMP_BYTES * 2, segmentBytes: 0x7fffffff,
      readSegment: async () => 'Error: unsupported access size 0x0\n0x1000:\t0xdeadbeef\n0x1004:\t0xcafebabe\n',
    })
    expect(result.clamped).toBe(true)
    expect(result.length).toBe(MAX_DUMP_BYTES)
    // One segment covers the clamped range: the read does not walk past the cap.
    expect(result.segments).toHaveLength(1)
    expect(result.filteredBenign).toBe(1)
    expect(result.ok).toBe(true)
    const reply = parseWords('Error: unsupported access size 0x0\n0x2000:\t0x12345678\t0x9abcdef0\nError: Failed to read memory\n', 0x2000, 8)
    expect(reply.benign).toBe(1)
    expect(reply.words).toEqual([{ address: 0x2000, value: '0x12345678' }, { address: 0x2004, value: '0x9abcdef0' }])
    expect(reply.error).toContain('Failed to read memory')
  })

  it('parses addresses and builds the gdb command', () => {
    expect(parseAddress('0xd428285c')).toBe(0xd428285c)
    expect(parseAddress('4096')).toBe(4096)
    expect(parseAddress('nope')).toBeNull()
    expect(parseAddress(-1)).toBeNull()
    expect(segmentCommand(0x1000, 16)).toBe('x/4wx 0x1000')
    expect(segmentCommand(0x1000, 8, 2)).toBe('x/4hx 0x1000')
  })

  it('round-trips a dump through text and compares two dumps word by word', async () => {
    const first = await segmentedDump({ start: 0x100, length: 8, segmentBytes: 8, debugger: 'k3-75', meta: { scenario: 'physical' }, readSegment: async () => '0x100:\t0x00000001\t0x00000002\n' })
    const second = await segmentedDump({ start: 0x100, length: 8, segmentBytes: 8, debugger: 'k3-75', readSegment: async () => '0x100:\t0x00000001\t0x00000003\n' })
    const text = dumpToText(first)
    expect(text).toContain('# scenario: physical')
    expect(text).toContain('0x100              0x00000001')
    expect(dumpFromText(text)).toEqual(dumpWords(first))
    const diff = diffWords(dumpWords(first), dumpWords(second))
    expect(diff.same).toBe(1)
    expect(diff.changed).toEqual([{ address: '0x104', a: '0x00000002', b: '0x00000003' }])
    // Register snapshots compare by label; mixed kinds are flagged.
    const regs = compareSnapshots(
      { name: 'a', kind: 'registers', data: { pc: '0x10', sp: '0x20' } },
      { name: 'b', kind: 'registers', data: { pc: '0x14', sp: '0x20' } },
    )
    expect(regs.kind).toBe('registers')
    expect(regs.changed).toEqual([{ address: 'pc', a: '0x10', b: '0x14' }])
    expect(regs.same).toBe(1)
  })

  it('makes a minimal store-only zip a reader can open (CRC32, local and central headers, end record)', () => {
    const bytes = makeZip([{ name: 'dump.txt', text: '0x100 0x00000001\n' }])
    const view = Buffer.from(bytes)
    expect(view.readUInt32LE(0)).toBe(0x04034b50)
    expect(view.readUInt32LE(view.length - 22)).toBe(0x06054b50)
    expect(view.readUInt16LE(view.length - 22 + 10)).toBe(1)
    expect(view.includes(Buffer.from('dump.txt'))).toBe(true)
    expect(view.includes(Buffer.from('0x100 0x00000001'))).toBe(true)
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926)
    // The name and the content are both in the archive; the snapshot text includes the registers.
    expect(snapshotText({ name: 's', debugger: 'k3-75', kind: 'registers', data: { pc: '0x10' }, meta: {} })).toContain('pc               0x10')
  })

  it('keeps snapshot names to a URL/file-safe subset', () => {
    expect(snapshotNameOk('gpio-before')).toBe(true)
    expect(snapshotNameOk('a.b_c-1')).toBe(true)
    expect(snapshotNameOk('../escape')).toBe(false)
    expect(snapshotNameOk('has space')).toBe(false)
    expect(snapshotNameOk('')).toBe(false)
    expect(snapshotNameOk('x'.repeat(65))).toBe(false)
  })
})

describe('the module store: overrides, profiles and named snapshots', () => {
  const db = () => {
    const made = new DatabaseSync(':memory:') as unknown as import('./store.ts').DbLike
    ensureSchema(made)
    return made
  }

  it('stores and clears a per-debugger override, and lists built-in plus saved profiles', () => {
    const store = db()
    expect(readOverride(store, 'k3-75')).toBeUndefined()
    writeOverride(store, 'k3-75', normalizeOverride({ scenario: 'firmware', topology: '1x1' }).override)
    expect(readOverride(store, 'k3-75')).toEqual({ scenario: 'firmware', topology: '1x1' })
    writeOverride(store, 'k3-75', undefined)
    expect(readOverride(store, 'k3-75')).toBeUndefined()
    clearOverride(store, 'k3-75')
    saveProfile(store, { name: 'my-boot', scenario: 'firmware', timeoutSec: 8, about: 'mine' })
    saveProfile(store, { name: 'my-boot', scenario: 'physical', timeoutSec: 4 })
    const profiles = readProfiles(store, BUILTIN_PROFILES)
    expect(profiles.filter(item => item.builtin).map(item => item.name)).toEqual(['k3-brom-1x1', 'k3-linux-virtual', 'physical-mmio'])
    const saved = profiles.find(item => item.name === 'my-boot')
    expect(saved).toMatchObject({ scenario: 'physical', timeoutSec: 4, builtin: false })
    expect(deleteProfile(store, 'my-boot')).toBe(true)
    expect(deleteProfile(store, 'my-boot')).toBe(false)
    expect(readProfiles(store, BUILTIN_PROFILES).some(item => item.name === 'my-boot')).toBe(false)
  })

  it('saves named snapshots, lists them newest first per debugger, reads by name and deletes', () => {
    const store = db()
    saveSnapshot(store, { debugger: 'k3-75', name: 'before', board: 'board-1', kind: 'registers', createdAt: '2026-12-03T10:00:00Z', meta: { scenario: 'firmware' }, data: { pc: '0x10' } })
    saveSnapshot(store, { debugger: 'k3-75', name: 'after', board: 'board-1', kind: 'registers', createdAt: '2026-12-03T10:01:00Z', meta: {}, data: { pc: '0x14' } })
    saveSnapshot(store, { debugger: 'k3-76', name: 'other', board: null, kind: 'dump', createdAt: '2026-12-03T10:02:00Z', meta: {}, data: { segments: [] } })
    saveSnapshot(store, { debugger: 'k3-75', name: 'after', board: 'board-1', kind: 'registers', createdAt: '2026-12-03T10:03:00Z', meta: {}, data: { pc: '0x18' } })
    const list = listSnapshots(store, 'k3-75')
    // One row per (debugger, name): saving `after` again replaced it, and the newest is listed first.
    expect(list.map(item => item.name)).toEqual(['after', 'before'])
    expect(list.filter(item => item.name === 'after')).toHaveLength(1)
    expect(readSnapshotByName(store, 'k3-75', 'after')).toMatchObject({ kind: 'registers', data: { pc: '0x18' } })
    expect(readSnapshotByName(store, 'k3-75', 'other')).toBeNull()
    expect(readSnapshotByName(store, 'k3-76', 'other')).toMatchObject({ kind: 'dump' })
    expect(deleteSnapshot(store, 'k3-75', 'after')).toBe(true)
    expect(readSnapshotByName(store, 'k3-75', 'after')).toBeNull()
    expect(listSnapshots(store)).toHaveLength(2)
  })
})
