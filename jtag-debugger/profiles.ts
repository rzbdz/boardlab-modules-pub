/**
 * Scenario profiles, topology (cores / CLUSTERS / CLUSTERx_COREIDS), and the explicit mapping from a scenario to gdb's
 * `virt2phys_mode` / `set_mem_access` monitors and OpenOCD's `riscv set_command_timeout_sec` (feedback #128/#129).
 *
 * Pure (no node imports): the module's server side, its CLI and its page part all name the same scenarios and
 * topologies; the page bundles this file, so nothing here may touch ssh or the filesystem.
 */
import type { HostSetting } from './settings.ts'

/** `monitor riscv virt2phys_mode <value>`: `off` for physical/MMIO, `sw`/`hw`/`on` to translate virtual addresses. */
export type Virt2PhysMode = 'off' | 'on' | 'sw' | 'hw' | 'none'
/** `monitor riscv set_mem_access <value>`: `sysbus` for MMIO/BROM (`progbuf` once hung the DM busy). */
export type MemAccessMode = 'sysbus' | 'abstract' | 'progbuf' | 'none'
export const VIRT2PHYS_MODES: Virt2PhysMode[] = ['off', 'on', 'sw', 'hw', 'none']
export const MEM_ACCESS_MODES: MemAccessMode[] = ['sysbus', 'abstract', 'progbuf', 'none']

/** Default `riscv set_command_timeout_sec` (OpenOCD's own default): 5 s. */
export const DEFAULT_COMMAND_TIMEOUT_SEC = 5
/** What a slow-DMI timeout is widened to (deep sleep / slow DMI needs more than 5 s). */
export const RELAXED_COMMAND_TIMEOUT_SEC = 30

export const quote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`

/** A shell command line split into words, honouring its quotes (a host's setting is shell text). */
export function shellWords(command: string): string[] {
  const words: string[] = []
  let current = ''
  let quoteChar: string | null = null
  let started = false
  for (let at = 0; at < command.length; at++) {
    const char = command[at]!
    if (quoteChar) {
      if (char === quoteChar) { quoteChar = null; continue }
      if (quoteChar === '"' && char === '\\' && at + 1 < command.length && /["\\$`]/.test(command[at + 1]!)) {
        current += command[++at]!
        continue
      }
      current += char
      continue
    }
    if (char === "'" || char === '"') { quoteChar = char; started = true; continue }
    if (/\s/.test(char)) { if (started) { words.push(current); current = ''; started = false } continue }
    if (char === '\\' && at + 1 < command.length) { current += command[++at]!; started = true; continue }
    current += char
    started = true
  }
  if (started) words.push(current)
  return words
}

/** `1x1` → `{ CLUSTERS: '{0}', CLUSTER0_COREIDS: '{0}' }`, `2x4` → two clusters of four cores; null if not `NxM`. */
export function coresSets(cores: string): Record<string, string> | null {
  const found = /^(\d+)x(\d+)$/.exec(cores.trim())
  if (!found) return null
  const clusters = Number(found[1])
  const perCluster = Number(found[2])
  if (!Number.isInteger(clusters) || !Number.isInteger(perCluster) || clusters < 1 || perCluster < 1 || clusters > 64 || perCluster > 64) return null
  const ids = (count: number) => `{${Array.from({ length: count }, (_, index) => index).join(' ')}}`
  const sets: Record<string, string> = { CLUSTERS: ids(clusters) }
  for (let cluster = 0; cluster < clusters; cluster++) sets[`CLUSTER${cluster}_COREIDS`] = ids(perCluster)
  return sets
}

/** `"0 1"` / `"0,1"` / `"{0 1}"` → `[0, 1]`; null when a token is not a non-negative integer. */
export function parseIdList(text: string): number[] | null {
  const inner = text.trim().replace(/^\{/, '').replace(/\}$/, '').trim()
  if (!inner) return []
  const parts = inner.split(/[\s,]+/).filter(Boolean)
  const ids = parts.map(Number)
  if (ids.some(id => !Number.isInteger(id) || id < 0 || id > 63)) return null
  return ids
}

/**
 * Custom `CLUSTERS` / `CLUSTER<i>_COREIDS` from the wizard / CLI: `clusters` is e.g. `"0 1"` and `coreIds` is either one
 * list for every cluster (`"0 1 2 3"`) or per-cluster lists separated by `;` (`"0 1;0 1 2 3"`). Null when malformed.
 */
export function customTopologySets(clusters: string, coreIds: string): Record<string, string> | null {
  const clusterIds = parseIdList(clusters)
  if (!clusterIds || !clusterIds.length) return null
  const groups = coreIds.split(';').map(part => parseIdList(part))
  if (groups.some(group => group === null || group.length === 0)) return null
  const perCluster = groups.length === 1 ? clusterIds.map(() => groups[0]!) : groups
  if (perCluster.length !== clusterIds.length) return null
  const sets: Record<string, string> = { CLUSTERS: `{${clusterIds.join(' ')}}` }
  clusterIds.forEach((cluster, index) => { sets[`CLUSTER${cluster}_COREIDS`] = `{${perCluster[index]!.join(' ')}}` })
  return sets
}

/** The topology a name picks: `1x1`, `2x2`, `4x4`, any `NxM`, or `custom` with `clusters`/`coreIds`. */
export function topologySets(topology: string, clusters?: string, coreIds?: string): { cores?: string, sets: Record<string, string> } | null {
  const name = topology.trim().toLowerCase()
  if (name === 'custom') {
    const sets = clusters && coreIds ? customTopologySets(clusters, coreIds) : null
    return sets ? { sets } : null
  }
  const sets = coresSets(name)
  return sets ? { cores: name, sets } : null
}

export const TOPOLOGY_CHOICES = ['1x1', '2x2', '4x4'] as const

/** A scenario: what the target is (peripheral registers, a Linux kernel, firmware boot), mapped to explicit monitors. */
export interface ScenarioDef {
  id: string
  label: string
  about: string
  virt2phys: Virt2PhysMode
  memAccess: MemAccessMode
  /** What the person must do before/after attach for this scenario. */
  note: string
}

/**
 * The three scenario profiles (#129 §2): each is an explicit mapping to OpenOCD/gdb settings, not a hidden default.
 * - `physical` (physical/MMIO): virt2phys off + sysbus — peripheral registers and BROM via physical addresses.
 * - `linux-virtual`: virt2phys sw (software page-table walk; `hw` may be set explicitly) + OpenOCD's default memory
 *   access (`memAccess: 'none'` means no `set_mem_access` monitor is injected).
 * - `firmware` (firmware/boot): like physical; power the board to its target stage first, and remember gdb's attach
 *   leaves the target halted — `jtag continue` before using serial or `boardlab boot`.
 */
export const SCENARIOS: ScenarioDef[] = [
  {
    id: 'physical', label: 'physical/MMIO', about: '外设寄存器 / BROM / MMIO：物理地址 + DM sysbus（不经 program buffer）',
    virt2phys: 'off', memAccess: 'sysbus',
    note: '读写物理地址（如 0xd428285c）；写 MMIO 不会再因 progbuf 把 DM 卡 busy。',
  },
  {
    id: 'linux-virtual', label: 'linux-virtual', about: 'Linux 内核虚拟地址：virt2phys 软件页表遍历（sw），mem_access 用 OpenOCD 默认',
    virt2phys: 'sw', memAccess: 'none',
    note: '需要内核符号（vmlinux）；gdb 访问虚拟地址时 OpenOCD 做 sw/hw 页表遍历，mem_access 不强制 sysbus（可用 --mem-access 覆盖）。',
  },
  {
    id: 'firmware', label: 'firmware/boot', about: '固件 / U-Boot / BROM 启动阶段：物理地址 + sysbus；先上电到目标阶段再 attach',
    virt2phys: 'off', memAccess: 'sysbus',
    note: '先给板子上电，等串口到 BROM/U-Boot 目标阶段后再 attach/reset；连上后目标停在 halted，要继续跑串口或 boardlab boot 先执行 jtag continue。',
  },
]

const SCENARIO_ALIASES: Record<string, string> = {
  physical: 'physical', 'physical/mmio': 'physical', mmio: 'physical', phys: 'physical',
  'linux-virtual': 'linux-virtual', linux: 'linux-virtual', virtual: 'linux-virtual', kernel: 'linux-virtual',
  firmware: 'firmware', 'firmware/boot': 'firmware', boot: 'firmware', brom: 'firmware',
}

/** The scenario a name (or alias) picks; null when unknown. */
export function scenarioOf(name: string | undefined | null): ScenarioDef | null {
  if (!name) return null
  const id = SCENARIO_ALIASES[name.trim().toLowerCase()]
  return id ? SCENARIOS.find(item => item.id === id) ?? null : null
}

/** Whether a scenario name is known (the wizard/CLI rejects an unknown one rather than silently ignoring it). */
export const scenarioNames = () => SCENARIOS.map(item => item.id)

/** What a profile (built-in, saved, or the active per-debugger override) says: all fields optional. */
export interface ProfileSettings {
  scenario?: string
  topology?: string
  clusters?: string
  coreIds?: string
  /** Raw `NxM` cores (same as topology when not `custom`). */
  cores?: string
  virt2phys?: Virt2PhysMode
  memAccess?: MemAccessMode
  timeoutSec?: number
  /** Overrides the OpenOCD config file (`-f …`) for this debugger. */
  cfg?: string
  /** Overrides `openocdLog` for this debugger. */
  log?: string
  /** After attach/reset, release the halt and verify the target is running (`--running` / wizard step). */
  running?: boolean
}

export interface Profile extends ProfileSettings {
  name: string
  about?: string
  builtin?: boolean
}

/** Built-in profiles: ready-made bundles the page/CLI can load (`jtag attach … --profile k3-brom-1x1`). */
export const BUILTIN_PROFILES: Profile[] = [
  {
    name: 'k3-brom-1x1', builtin: true, about: 'K3 单核 BROM/U-Boot：1x1 拓扑 + firmware 场景（virt2phys off + sysbus）',
    scenario: 'firmware', topology: '1x1', timeoutSec: DEFAULT_COMMAND_TIMEOUT_SEC,
  },
  {
    name: 'k3-linux-virtual', builtin: true, about: 'K3 Linux 内核调试：4x4 拓扑 + linux-virtual 场景（virt2phys sw，默认 mem_access）',
    scenario: 'linux-virtual', topology: '4x4', timeoutSec: 10,
  },
  {
    name: 'physical-mmio', builtin: true, about: '外设寄存器 / MMIO：physical 场景（virt2phys off + sysbus），拓扑沿用主机配置',
    scenario: 'physical',
  },
]

/** A per-debugger override stored in the module database: what the page/CLI switched, applied on top of host settings. */
export type HostOverride = ProfileSettings & { profile?: string }

/** Parse a `--timeout` / timeoutSec value: positive seconds (OpenOCD accepts fractions); null when not a number. */
export function parseTimeoutSec(value: unknown): number | null {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : null
}

/**
 * Validate and normalize what the CLI/API/page sent: unknown scenario/topology/virt2phys/memAccess values are rejected
 * with a message (the caller shows it), bad timeout is rejected, and an empty field is omitted.
 */
export function normalizeOverride(input: Record<string, unknown>): { override: HostOverride, problems: string[] } {
  const override: HostOverride = {}
  const problems: string[] = []
  const text = (value: unknown) => typeof value === 'string' ? value.trim() : ''
  const scenarioRaw = text(input.scenario) || text(input.mode)
  if (scenarioRaw) {
    const scenario = scenarioOf(scenarioRaw)
    if (!scenario) problems.push(`不认识的场景 ${scenarioRaw}（可选：${scenarioNames().join(' / ')}）`)
    else override.scenario = scenario.id
  }
  const topology = text(input.topology)
  const cores = text(input.cores)
  const clusters = text(input.clusters)
  const coreIds = text(input.coreIds)
  if (topology) {
    if (topology.toLowerCase() === 'custom' || !coresSets(topology) && !topologySets(topology, clusters, coreIds)) {
      problems.push(`不认识的拓扑 ${topology}（可选：${TOPOLOGY_CHOICES.join(' / ')} / custom，或 NxM）`)
    } else if (topology.toLowerCase() !== 'custom') override.topology = topology.toLowerCase()
  }
  if (cores) {
    if (coresSets(cores)) override.cores = cores
    else problems.push(`cores "${cores}" 不是 NxM（例如 1x1、2x2、4x4）`)
  }
  if (clusters || coreIds) {
    if (!clusters || !customTopologySets(clusters, coreIds)) problems.push(`自定义拓扑无效：clusters "${clusters}"，coreids "${coreIds}"（例如 clusters "0 1"、coreids "0 1;0 1 2 3"）`)
    else { override.topology = 'custom'; override.clusters = clusters; override.coreIds = coreIds }
  }
  const virt2phys = text(input.virt2phys) as Virt2PhysMode
  if (virt2phys) {
    if (VIRT2PHYS_MODES.includes(virt2phys)) override.virt2phys = virt2phys
    else problems.push(`virt2phys "${virt2phys}" 不是 ${VIRT2PHYS_MODES.join('/')}`)
  }
  const memAccess = text(input.memAccess) as MemAccessMode
  if (memAccess) {
    if (MEM_ACCESS_MODES.includes(memAccess)) override.memAccess = memAccess
    else problems.push(`mem-access "${memAccess}" 不是 ${MEM_ACCESS_MODES.join('/')}`)
  }
  // `timeout` is the API's spelling (`{timeout: …}`), `timeoutSec` what the CLI/page send: either is accepted.
  const timeoutRaw = input.timeoutSec !== undefined && input.timeoutSec !== null && String(input.timeoutSec).trim() !== '' ? input.timeoutSec : input.timeout
  if (timeoutRaw !== undefined && timeoutRaw !== null && String(timeoutRaw).trim() !== '') {
    const sec = parseTimeoutSec(timeoutRaw)
    if (sec === null) problems.push(`timeout "${String(timeoutRaw)}" 不是正数秒`)
    else override.timeoutSec = sec
  }
  const cfg = text(input.cfg)
  if (cfg) override.cfg = cfg
  const log = text(input.log)
  if (log) override.log = log
  const profile = text(input.profile)
  if (profile) override.profile = profile
  if (input.running === true || input.running === 'true' || input.running === 1 || input.running === '1') override.running = true
  return { override, problems }
}

/** The override-shaped fields a CLI `flags` map / form `values` carries (shared by `jtag attach`, `jtag status`, the page). */
export function extractOverrideFields(flags: Map<string, string | true> | Record<string, unknown>): Record<string, unknown> {
  const get = (name: string): unknown => flags instanceof Map
    ? (() => { const value = flags.get(name); return typeof value === 'string' ? value : undefined })()
    : flags[name]
  const fields: Record<string, unknown> = {
    scenario: get('mode') ?? get('scenario'),
    topology: get('topology'),
    cores: get('cores'),
    clusters: get('clusters'),
    coreIds: get('coreids') ?? get('coreIds'),
    virt2phys: get('virt2phys'),
    memAccess: get('mem-access') ?? get('memAccess'),
    timeoutSec: get('timeout') ?? get('timeoutSec'),
    cfg: get('cfg'),
    log: get('log'),
    profile: get('profile'),
    running: get('running'),
  }
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined && value !== null && value !== ''))
}

export const hasOverrideSettings = (override: HostOverride | undefined) =>
  !!override && Object.keys(override).some(key => key !== 'profile' && override[key as keyof HostOverride] !== undefined)

/** Replace the `-f` config file of an OpenOCD command line with `cfg` (or append `-f cfg` when it names none). */
export function replaceConfig(openocd: string, cfg: string): string {
  const words = shellWords(openocd)
  let replaced = false
  for (let at = 0; at < words.length; at++) {
    const word = words[at]!
    if (word === '-c' || word === '-s') { at++; continue }
    if (word === '-f' && words[at + 1]) { words[at + 1] = cfg; replaced = true; break }
    if (word.startsWith('-f') && word.length > 2) { words[at] = `-f${cfg}`; replaced = true; break }
  }
  if (!replaced) words.push('-f', cfg)
  return words.map(quote).join(' ')
}

/** Every TCL variable set the effective host gets before its OpenOCD config: `cores`, then `openocdSets`. */
export function effectiveSets(host: HostSetting): Record<string, string> {
  const sets: Record<string, string> = {}
  if (host.cores) Object.assign(sets, coresSets(host.cores) ?? {})
  for (const [key, value] of Object.entries(host.openocdSets ?? {})) {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) sets[key] = String(value)
  }
  return sets
}

/**
 * The effective settings of a debugger: the host's boardd.json entry with the per-debugger override (scenario,
 * topology, timeout, cfg/log) applied on top. Switching scenario/topology therefore changes what the next OpenOCD/gdb
 * start really runs, and `jtag status` shows these, not only the static host entry.
 */
export function applyOverride(host: HostSetting, override?: HostOverride): HostSetting {
  if (!override || !hasOverrideSettings(override)) return host
  const next: HostSetting = { ...host }
  const scenario = scenarioOf(override.scenario)
  if (scenario) {
    next.gdbVirt2Phys = scenario.virt2phys
    next.gdbMemAccess = scenario.memAccess
  }
  if (override.virt2phys) next.gdbVirt2Phys = override.virt2phys
  if (override.memAccess) next.gdbMemAccess = override.memAccess
  // Topology: generated CLUSTERS / CLUSTERx_COREIDS replace any earlier ones; other openocdSets stay.
  const topology = override.cores || override.topology
  if (topology) {
    const picked = topology.toLowerCase() === 'custom'
      ? topologySets('custom', override.clusters, override.coreIds)
      : topologySets(topology)
    if (picked) {
      const kept = { ...(host.openocdSets ?? {}) }
      delete kept.CLUSTERS
      for (const key of Object.keys(kept)) if (/^CLUSTER\d+_COREIDS$/.test(key)) delete kept[key]
      next.cores = picked.cores
      next.openocdSets = { ...kept, ...picked.sets }
    }
  }
  if (override.timeoutSec !== undefined) next.commandTimeoutSec = override.timeoutSec
  if (override.cfg && next.openocd) next.openocd = replaceConfig(next.openocd, override.cfg)
  if (override.log) next.openocdLog = override.log
  return next
}

/** Where the host's OpenOCD log lives: `openocdLog`, or the persistent default (never `/tmp`). */
export const DEFAULT_OPENOCD_LOG = '~/.local/state/boardlab/openocd.log'
export const openocdLogPath = (host: HostSetting) => host.openocdLog || DEFAULT_OPENOCD_LOG

/** Where an `openocdConfig` written by the module lives: a persistent path, never `/tmp`. */
export const openocdConfigPath = (host: HostSetting) => host.openocdConfigPath || `~/.local/state/boardlab/jtag/${host.id}.cfg`

/** The host's OpenOCD command as argv, with `-c set VAR VALUE` and a configured command timeout before the first `-f`. */
export function openocdArgv(host: HostSetting): string[] {
  if (!host.openocd) return []
  const words = shellWords(host.openocd)
  if (!words.length) return []
  const sets = effectiveSets(host)
  const inserts = [
    ...Object.entries(sets).flatMap(([key, value]) => ['-c', `set ${key} ${value}`]),
    ...(host.commandTimeoutSec !== undefined ? ['-c', `riscv set_command_timeout_sec ${host.commandTimeoutSec}`] : []),
  ]
  if (inserts.length) {
    let at = words.findIndex((word, index) => index > 0 && (word === '-f' || /^-f./.test(word)))
    if (at < 0) at = 1
    words.splice(at, 0, ...inserts)
  }
  if (host.openocdConfig && !configFilesOf(words.join(' ')).length) words.push('-f', openocdConfigPath(host))
  return words
}

/** Every config file an OpenOCD command line names with `-f` (or `-fFILE`). */
export function configFilesOf(command: string): string[] {
  const words = shellWords(command)
  const files: string[] = []
  for (let at = 0; at < words.length; at++) {
    const word = words[at]!
    if (word === '-c' || word === '-s') { at++; continue }
    if (word === '-f' && words[at + 1]) { files.push(words[at + 1]!); at++ }
    else if (word.startsWith('-f') && word.length > 2) files.push(word.slice(2))
  }
  return [...new Set(files)]
}

/** The TCL variables a host sets before its OpenOCD config is sourced: `cores` first, then `openocdSets` over it. */
export const openocdSetsOf = effectiveSets

/** The effective OpenOCD command line, shell-quoted (what is actually run and logged). */
export const openocdCommand = (host: HostSetting): string => openocdArgv(host).map(quote).join(' ')

/** What `jtag status` and the page show as the debugger's current mode and actual OpenOCD/gdb settings. */
export function describeSettings(host: HostSetting, override?: HostOverride) {
  const sets = effectiveSets(host)
  const topology = describeTopology(host, override)
  const scenario = scenarioOf(override?.scenario) ?? null
  return {
    profile: override?.profile ?? null,
    scenario: scenario ? { id: scenario.id, label: scenario.label, about: scenario.about, note: scenario.note } : null,
    override: override && hasOverrideSettings(override) ? override : null,
    topology,
    gdb: {
      virt2phys: host.gdbVirt2Phys ?? 'off',
      memAccess: host.gdbMemAccess === undefined ? 'sysbus' : host.gdbMemAccess === 'none' ? 'none' : host.gdbMemAccess,
      commandTimeoutSec: host.commandTimeoutSec ?? DEFAULT_COMMAND_TIMEOUT_SEC,
      commandTimeoutConfigured: host.commandTimeoutSec !== undefined,
      monitors: [
        ...(host.gdbVirt2Phys !== 'none' ? [`monitor riscv virt2phys_mode ${host.gdbVirt2Phys ?? 'off'}`] : []),
        ...(host.gdbMemAccess !== 'none' ? [`monitor riscv set_mem_access ${host.gdbMemAccess ?? 'sysbus'}`] : []),
        ...(host.commandTimeoutSec !== undefined ? [`monitor riscv set_command_timeout_sec ${host.commandTimeoutSec}`] : []),
      ],
    },
    openocd: {
      command: host.openocd ?? null,
      argv: openocdArgv(host),
      sets,
      clusters: sets.CLUSTERS ?? null,
      coreIds: Object.fromEntries(Object.entries(sets).filter(([key]) => /^CLUSTER\d+_COREIDS$/.test(key))),
      cfgFiles: configFilesOf(host.openocd ?? ''),
      logPath: openocdLogPath(host),
      configPath: host.openocdConfig ? openocdConfigPath(host) : null,
    },
  }
}

/** The topology shown in status: explicit cores/CLUSTERS sets (from the override or the host entry), or none. */
export function describeTopology(host: HostSetting, override?: HostOverride) {
  const sets = effectiveSets(host)
  const has = sets.CLUSTERS !== undefined || Object.keys(sets).some(key => /^CLUSTER\d+_COREIDS$/.test(key))
  const topology = override?.topology ?? (host.cores && coresSets(host.cores) ? host.cores : undefined)
  return {
    name: topology ?? (has ? 'custom' : null),
    cores: host.cores ?? null,
    sets,
    explicit: has,
    about: has ? `CLUSTERS=${sets.CLUSTERS ?? '—'}${Object.entries(sets).filter(([key]) => /^CLUSTER\d+_COREIDS$/.test(key)).map(([key, value]) => ` ${key}=${value}`).join('')}` : '沿用主机配置（未设 CLUSTERS/COREIDS）',
  }
}

/** The hint shown when the attached target is halted: serial output stops and `boardlab boot` fails until continued. */
export const HALTED_HINT = (id: string) =>
  `目标处于 halted（gdb attach 会停住核）：串口输出会停、boardlab boot 的 fastboot stage/continue 会报 Write to device failed；` +
  `先 boardlab jtag continue ${id}（页面「继续运行」）再操作串口/启动`

/** Whether a targets table shows a running hart, a halted one, or neither. */
export function targetStateOf(targets: Array<{ state: string }>): 'running' | 'halted' | 'unknown' | 'none' {
  if (!targets.length) return 'none'
  const usable = targets.filter(target => /^(halted|running|debug)$/i.test(target.state))
  if (usable.some(target => /^running$/i.test(target.state))) return 'running'
  if (usable.length) return 'halted'
  return 'unknown'
}
