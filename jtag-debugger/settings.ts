/**
 * The jtag-debugger module's settings: what a host entry may say, and what the bring-up timings default to. Kept
 * beside `index.ts` (the module's entry) so the entry stays within the market's file size and these rules are tested
 * on their own.
 */
import {
  DEFAULT_BRINGUP, configFilesOf, coresSets, openocdLogPath, type BringupTimings,
} from './openocd.ts'

/** `host:port`, with a bracketed IPv6 address allowed: what a TCL or GDB port has to look like. */
export const addressOk = (value: string) => {
  const found = /^(?:\[[0-9A-Fa-f:.]+\]|[^\s:[\]]+):(\d{1,5})$/.exec(value)
  const port = found ? Number(found[1]) : 0
  return !!found && port > 0 && port < 65536
}

/** One host's OpenOCD, as the settings name it. */
export interface HostSetting {
  /** What the page calls it (`k3-75`); also the debugger's id, unique across the settings. */
  id: string
  /** `user@host` for `ssh`. */
  ssh: string
  /** A name the page shows (`板卡主机上的 J-Link`). */
  title?: string
  /**
   * The OpenOCD TCL port on that machine (`127.0.0.1:16663`), for the state snapshot. With `openocd`, both this and
   * `gdb` are also how the old OpenOCD process is found and stopped (by the PID listening on them).
   */
  tcl: string
  /** The OpenOCD GDB port on that machine (`127.0.0.1:3340`), where the shell's gdb attaches. */
  gdb: string
  /**
   * Where the gdb shell runs, when it is not on the board host: `user@host` with the kernel's symbols and source (a
   * build server). Its gdb reaches the probe's GDB server over a remote pipe (`ssh -W`, see `relay`), so no
   * port is opened anywhere. Unset: the shell runs on the board host, beside OpenOCD.
   */
  shellOn?: string
  /** The gdb binary on the shell's machine (`gdb-multiarch`; `gdb` on a build server whose gdb speaks RISC-V). */
  gdbBin?: string
  /**
   * The command gdb pipes the probe's RSP through on the shell's machine, `{port}` standing for the GDB port
   * (`ssh -o BatchMode=yes -W 127.0.0.1:{port} root@board-host`). Unset: `ssh -o BatchMode=yes -W 127.0.0.1:{port} <ssh>`,
   * which needs nothing installed on the board host.
   */
  relay?: string
  /** The target to select when the shell starts (`k3.x100.0`); the hwthread composite when unset. */
  target?: string
  /** The architecture gdb is told (`riscv:rv64` when unset). */
  arch?: string
  /**
   * How to start OpenOCD on the board host, e.g. `/opt/jtag/openocd -f /opt/jtag/run/k3.cfg`. Set, and `重开调试`
   * also restarts OpenOCD — a board that was reset leaves the running OpenOCD unexamined for good, and only a fresh
   * process recovers. The `-f` config is checked before starting; keep it and `openocdLog` out of `/tmp` (it is wiped).
   */
  openocd?: string
  /** Where OpenOCD's own log goes on the board host (default `~/.local/state/boardlab/openocd.log`, not `/tmp`). */
  openocdLog?: string
  /**
   * A core layout to set for the OpenOCD config: `1x1` (one cluster of one core), `2x4`, `4x4`. It becomes the TCL
   * variables a spacemit-k3.cfg reads before itself (`CLUSTERS`, `CLUSTER0_COREIDS`, …), injected as `-c 'set …'`
   * before the first `-f`. A board that only brings one hart online needs `1x1`, not sixteen targets.
   */
  cores?: string
  /** More TCL variables for the OpenOCD config, e.g. `{ CLUSTERS: '{0}', CLUSTER0_COREIDS: '{0}' }`; overrides `cores`. */
  openocdSets?: Record<string, string>
  /** Per-host bring-up timings (a test host; usually the module settings' `timings` is enough). */
  timings?: JtagTimings
}

/** How long `jtag reset` waits, retries and how fast it polls; defaults in `DEFAULT_BRINGUP` (tests shrink them). */
export type JtagTimings = Partial<BringupTimings>

export interface JtagSettings { hosts: HostSetting[], timeoutMs?: number, timings?: JtagTimings }

/** Settings may come from `boardd.json` or from the module's own defaults. */
export function readHosts(settings: JtagSettings | undefined, config: Record<string, unknown>, warn: (line: string) => void = () => {}): HostSetting[] {
  // The market loader calls a module's factory with no argument (`typeof exported === 'function' ? exported() : …`), so
  // this may arrive undefined; the configuration is then the only source. Defaulting here keeps that ordinary path —
  // a market installed and not yet configured — from failing setup and taking the page's instructions with it.
  const raw = (Array.isArray(config.hosts) ? config.hosts : settings?.hosts ?? []) as Array<Record<string, unknown>>
  // An entry without a name or an address cannot be reached or chosen: it is left out, and said so, rather than made
  // into a debugger the page offers and every action on which fails with a puzzling ssh error.
  const usable = raw.flatMap((item, index) => {
    const at = index + 1
    const missing = ['id', 'ssh'].filter(key => !String((item as Record<string, unknown> | null)?.[key] ?? '').trim())
    if (missing.length) { warn(`jtag-debugger：第 ${at} 个 hosts 项没有 ${missing.join('、')}，跳过`); return [] }
    return [{ item, at }]
  })
  // One id is one debugger: a second entry under the same id would never be listed, and both would answer to the same
  // actions. Ports have to be `host:port` (a bracketed IPv6 address allowed) or nothing can connect to them.
  const seen = new Set<string>()
  const hosts: HostSetting[] = []
  for (const { item, at } of usable) {
    const id = String(item.id)
    if (seen.has(id)) { warn(`jtag-debugger：第 ${at} 个 hosts 项的 id ${id} 和前面重复，跳过（一个 id 只能是一台调试器）`); continue }
    const tcl = String(item.tcl || '127.0.0.1:16663')
    const gdb = String(item.gdb || '127.0.0.1:3340')
    const bad = [['tcl', tcl], ['gdb', gdb]].filter(([, value]) => !addressOk(String(value)))
    if (bad.length) { warn(`jtag-debugger：第 ${at} 个 hosts 项的 ${bad.map(([key]) => key).join('、')} 不是 host:port（${bad.map(([, value]) => value).join('、')}），跳过`); continue }
    const openocd = item.openocd ? String(item.openocd) : undefined
    const cores = item.cores ? String(item.cores).trim() : undefined
    if (cores && !coresSets(cores)) {
      warn(`jtag-debugger：第 ${at} 个 hosts 项（${id}）的 cores "${cores}" 不是 NxM（例如 1x1、2x4），忽略`)
    }
    const openocdSets: Record<string, string> = {}
    if (item.openocdSets && typeof item.openocdSets === 'object' && !Array.isArray(item.openocdSets)) {
      for (const [key, value] of Object.entries(item.openocdSets as Record<string, unknown>)) {
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) openocdSets[key] = String(value)
        else warn(`jtag-debugger：第 ${at} 个 hosts 项（${id}）的 openocdSets 键 "${key}" 不是 TCL 变量名，忽略`)
      }
    }
    // Persistent paths are said so here, once, rather than a mystery when `/tmp` is wiped by the host: the config or
    // log in /tmp is not changed for the user (it is their file), only named.
    if (openocd) {
      const configs = configFilesOf(openocd)
      for (const file of configs) {
        if (file === '/tmp' || file.startsWith('/tmp/')) {
          warn(`jtag-debugger：${id} 的 OpenOCD 配置 ${file} 在 /tmp 下，重启主机后会被清掉——建议移到持久目录（如 /opt/jtag/run/）`)
        }
      }
      if (!configs.length) warn(`jtag-debugger：${id} 的 openocd 命令里没有 -f 配置文件；重开前无法检查它是否存在`)
    }
    const openocdLog = item.openocdLog ? String(item.openocdLog) : undefined
    if (openocd && openocdLog && (openocdLog === '/tmp' || openocdLog.startsWith('/tmp/'))) {
      warn(`jtag-debugger：${id} 的 openocdLog ${openocdLog} 在 /tmp 下，重启主机后日志会被清掉——建议改到持久目录（如 /var/log/ 或 state 目录）`)
    }
    if (openocd && !openocdLog) {
      warn(`jtag-debugger：${id} 没有配 openocdLog，默认写到 ${openocdLogPath({ id, ssh: String(item.ssh), tcl, gdb })}（持久目录；不再用 /tmp）`)
    }
    seen.add(id)
    hosts.push({
      id, ssh: String(item.ssh), title: item.title ? String(item.title) : undefined, tcl, gdb,
      shellOn: item.shellOn ? String(item.shellOn) : undefined,
      gdbBin: item.gdbBin ? String(item.gdbBin) : undefined,
      relay: item.relay ? String(item.relay) : undefined,
      openocd,
      openocdLog,
      cores: cores && coresSets(cores) ? cores : undefined,
      ...(Object.keys(openocdSets).length ? { openocdSets } : {}),
      ...(item.timings && typeof item.timings === 'object' ? { timings: readTimings(undefined, { timings: item.timings }) } : {}),
      target: item.target ? String(item.target) : undefined,
      arch: item.arch ? String(item.arch) : undefined,
    })
  }
  // No hosts is not an error: the module still loads, and its page says what to add. Throwing here would make a
  // market that was installed but not yet configured disappear altogether, taking the instructions with it.
  return hosts
}

/** The bring-up timings from the module settings over the defaults; a value that is not a positive number is ignored. */
export function readTimings(settings: JtagSettings | undefined, config: Record<string, unknown>): BringupTimings {
  const raw = (config.timings && typeof config.timings === 'object' ? config.timings : settings?.timings ?? {}) as Record<string, unknown>
  const timings: BringupTimings = { ...DEFAULT_BRINGUP }
  for (const key of Object.keys(DEFAULT_BRINGUP) as Array<keyof BringupTimings>) {
    const value = Number(raw[key])
    if (Number.isFinite(value) && value > 0) timings[key] = value
  }
  return timings
}
