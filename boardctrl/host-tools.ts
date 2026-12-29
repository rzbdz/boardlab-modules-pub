/**
 * Host tools: programs a board host needs beside boardctrld (a vendor flasher, say), shipped as
 * `host-tools/<arch>/<name>` and registered in `host-tools/host-tools.json` as `[{arch, name, sha256}]`. Setting up a
 * host puts the ones for its architecture in the install's `tools/`, which boardctrld has first on its PATH
 * (`$PREFIX/tools`, or `<INSTALL_DIR>/tools` for a host deployed with boardctrl's `deploy/deploy.sh`) and names in
 * `$BOARDCTRL_TOOLS`; a host installed before its unit named them has them found by the goflash hook beside the site.
 * A distribution without host-tools/ ships none.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { type Executor } from 'boardlab'

export interface HostTool { arch: string, name: string, sha256: string, path: string }

// The install's `tools/` (its unit puts it first on PATH), or the old prefix's for a host installed before the rename.
export const HOST_TOOLS = '/opt/boardctrl/tools', OLD_HOST_TOOLS = '/opt/bspd/tools'

const SAFE = /^[A-Za-z0-9_.+-]+$/

/** `uname -m` as the architecture names host-tools/ uses. */
export function hostArch(machine: string): string {
  const m = machine.trim()
  if (m === 'x86_64' || m === 'amd64') return 'amd64'
  if (m === 'aarch64' || m === 'arm64') return 'arm64'
  if (m.startsWith('armv7') || m === 'armhf') return 'arm'
  if (m === 'i386' || m === 'i686') return '386'
  return m
}

/** The tools registered in `dir`, none when it or its host-tools.json is absent. */
export function readHostTools(dir: string | undefined): HostTool[] {
  if (!dir || !existsSync(join(dir, 'host-tools.json'))) return []
  const list = JSON.parse(readFileSync(join(dir, 'host-tools.json'), 'utf8')) as Array<Omit<HostTool, 'path'>>
  return list.map(item => {
    if (!SAFE.test(item.arch) || !SAFE.test(item.name) || !/^[0-9a-f]{64}$/.test(item.sha256)) throw new Error(`host-tools.json：不合法的条目 ${JSON.stringify(item)}`)
    return { ...item, path: join(dir, item.arch, item.name) }
  })
}

/** The tools for a host's architecture (`machine`, its `uname -m`). */
export function hostToolsFor(dir: string | undefined, machine: string): HostTool[] {
  return readHostTools(dir).filter(tool => tool.arch === hostArch(machine))
}

/** Check the tools in the host-tools directory against host-tools.json, before any goes to a host. */
export function verifyHostTools(tools: HostTool[]): void {
  for (const tool of tools) {
    const sum = existsSync(tool.path) ? createHash('sha256').update(readFileSync(tool.path)).digest('hex') : 'missing'
    if (sum !== tool.sha256) throw new Error(`主机工具 ${tool.arch}/${tool.name} 和 host-tools.json 记的 sha256 不一致`)
  }
}

/** One word for a shell, single-quoted. */
export function shq(value: string): string { return `'${value.replace(/'/g, `'\\''`)}'` }

/**
 * The tools directories a host's boardctrld unit names: its `BOARDCTRL_TOOLS`, a `tools` directory on its `PATH`, and
 * the one beside the venv or the site its `ExecStart` runs from (a host deployed with `deploy/deploy.sh` has
 * `<INSTALL_DIR>/tools`; one installed with `deploy/install.sh` has `$PREFIX/tools`).
 */
export function unitToolsDirs(unit: string): string[] {
  const found: string[] = []
  const add = (value: string | undefined | null) => {
    if (!value) return
    const dir = value.replace(/^["']|["']$/g, '')
    if (dir.startsWith('/') && !found.includes(dir)) found.push(dir)
  }
  for (const raw of unit.split('\n')) {
    const line = raw.trim()
    const env = /^Environment\s*=\s*(.+)$/.exec(line)
    if (env) {
      for (const part of env[1]!.replace(/^["']|["']$/g, '').split(/\s+/)) {
        if (part.startsWith('BOARDCTRL_TOOLS=')) add(part.slice('BOARDCTRL_TOOLS='.length))
        if (part.startsWith('PATH=')) for (const entry of part.slice('PATH='.length).split(':')) if (basename(entry) === 'tools') add(entry)
      }
    }
    const exec = /^ExecStart\s*=\s*(\S+)(.*)$/.exec(line)
    if (exec) {
      // `<prefix>/venv/bin/boardctrld` or `<prefix>/current/venv/bin/boardctrld`: the tools dir is `$PREFIX/tools`.
      const prefix = dirname(dirname(dirname(exec[1]!)))
      if (prefix.startsWith('/')) add(join(basename(prefix) === 'current' ? dirname(prefix) : prefix, 'tools'))
      const config = /--config(?:=|\s+)(\S+)/.exec(exec[2]!)
      if (config) {
        const conf = config[1]!.replace(/^["']|["']$/g, '')
        const site = dirname(dirname(conf))
        // A site under /etc/boardctrl or /etc/bsp is not inside an install directory: there is no tools/ beside it.
        if (site.startsWith('/') && !['/etc/boardctrl/site', '/etc/bsp/site'].includes(site)) add(join(dirname(site), 'tools'))
      }
    }
  }
  return found
}

const UNITS = '/etc/systemd/system/boardctrld.service /etc/systemd/system/bsp-hostd.service'

/** The unit files of the host's boardctrld (whichever name it was installed under), as text. */
export async function hostUnit(exec: Executor, sudo: string): Promise<string> {
  const run = await exec.run(`${sudo}sh -c 'for u in ${UNITS}; do [ -f "$u" ] && cat "$u"; done; true'`, { timeoutMs: 30_000 })
  return run.code === 0 ? run.stdout : ''
}

/**
 * Where a host's tools go: the directories its boardctrld unit names, the current install's `tools/` (boardlab's own
 * install prefix, which hooks have always searched), and the old prefix's when the host still has it. A host installed
 * by hand or deployed under another prefix keeps its tools beside that install, and the current install keeps its own.
 */
export async function hostToolsDirs(exec: Executor, sudo: string): Promise<string[]> {
  const dirs = unitToolsDirs(await hostUnit(exec, sudo))
  const old = await exec.run(`${sudo}sh -c '[ -d ${OLD_HOST_TOOLS} ] && echo old; true'`, { timeoutMs: 30_000 })
  return [...new Set([...dirs, HOST_TOOLS, ...(old.stdout.includes('old') ? [OLD_HOST_TOOLS] : [])])]
}

/** Every one of `tools` is in every one of `dirs`, executable, with the sha256 host-tools.json says. */
export function toolsCheckScript(dirs: string[], tools: HostTool[]): string {
  const checks = dirs.flatMap(dir => tools.map(tool => {
    const path = join(dir, tool.name)
    return `[ -x ${shq(path)} ] && [ "$(sha256sum ${shq(path)} 2>/dev/null | cut -d' ' -f1)" = ${tool.sha256} ]`
  }))
  return `if ${checks.length ? checks.map(check => `( ${check} )`).join(' && ') : 'false'}; then echo HOST-TOOLS-OK; else echo HOST-TOOLS-MISSING; fi`
}

/** Put the staged tools (`staging/tools/<name>`) into every directory, each checked against its sha256 there. */
export function installToolsScript(tools: HostTool[], dirs: string[], staging: string): string {
  const lines: string[] = []
  for (const tool of tools) {
    const staged = `${staging}/tools/${tool.name}`
    lines.push(`[ "$(sha256sum ${shq(staged)} | cut -d' ' -f1)" = ${tool.sha256} ] || { echo ${shq(`${tool.name}: sha256 mismatch`)} >&2; exit 1; }`)
    for (const dir of dirs) {
      const target = join(dir, tool.name)
      lines.push(`install -D -m 755 ${shq(staged)} ${shq(target)}`)
      lines.push(`[ "$(sha256sum ${shq(target)} | cut -d' ' -f1)" = ${tool.sha256} ] || { echo ${shq(`${target}: sha256 mismatch after install`)} >&2; exit 1; }`)
      lines.push(`[ -x ${shq(target)} ] || { echo ${shq(`${target}: not executable`)} >&2; exit 1; }`)
    }
  }
  return `set -e; ${lines.join('; ')}; rm -rf ${shq(`${staging}/tools`)}`
}

/** Copy the tools to `staging/tools/` on the host and install them into `dirs`, checking their sha256 at both ends. */
async function placeTools(exec: Executor, tools: HostTool[], dirs: string[], staging: string): Promise<void> {
  await exec.run(`mkdir -p ${shq(`${staging}/tools`)}`)
  for (const tool of tools) await exec.put(tool.path, `${staging}/tools/${tool.name}`)
  const run = await exec.run(installToolsScript(tools, dirs, staging), { timeoutMs: 120_000 })
  if (run.code !== 0) throw new Error(`放主机工具失败：${(run.stderr || run.stdout).trim().split('\n').slice(-3).join(' / ')}`)
}

/**
 * Put the tools for the host's architecture (`machine`, its `uname -m`) in the install's tools directory: each
 * checked against its sha256 here before it goes and there after it arrives. `staging` is a directory on the host to
 * copy them through. `targets` are the directories to put them in; absent, the ones the host's unit names and the
 * install's own tools directory (hostToolsDirs).
 */
export async function shipHostTools(exec: Executor, sudo: string, dir: string | undefined, machine: string, staging: string, progress: (line: string) => void, targets?: string[]): Promise<string[]> {
  const tools = hostToolsFor(dir, machine)
  if (!tools.length) return []
  verifyHostTools(tools)
  progress(`放主机工具：${tools.map(tool => tool.name).join('、')}`)
  await placeTools(exec, tools, targets ?? await hostToolsDirs(exec, sudo), staging)
  return tools.map(tool => tool.name)
}

/**
 * Make sure the host has the tools for its architecture, installing (or updating) them when any is missing or is not
 * what host-tools.json says: a host installed before the tools existed, or before a tool changed, is repaired without
 * reinstalling it. Answers what it found and what it installed (none when they were already there).
 */
export async function ensureHostTools(exec: Executor, sudo: string, dir: string | undefined, machine: string, staging: string, progress: (line: string) => void): Promise<{ tools: HostTool[], dirs: string[], installed: string[] }> {
  const tools = hostToolsFor(dir, machine)
  const dirs = await hostToolsDirs(exec, sudo)
  if (!tools.length) return { tools, dirs, installed: [] }
  verifyHostTools(tools)
  const check = await exec.run(toolsCheckScript(dirs, tools), { timeoutMs: 60_000 })
  if (check.code === 0 && check.stdout.includes('HOST-TOOLS-OK')) return { tools, dirs, installed: [] }
  progress(`放主机工具：${tools.map(tool => tool.name).join('、')}`)
  await placeTools(exec, tools, dirs, staging)
  return { tools, dirs, installed: tools.map(tool => tool.name) }
}

/** Whether a host has the tools for its architecture, without changing anything: what a status check reports. */
export async function hostToolsStatus(exec: Executor, sudo: string, dir: string | undefined, machine: string): Promise<{ arch: string, tools: string[], dirs: string[], ok: boolean, problem: string | null }> {
  const arch = hostArch(machine)
  const dirs = await hostToolsDirs(exec, sudo)
  let tools: HostTool[]
  try { tools = hostToolsFor(dir, machine) } catch (error) { return { arch, tools: [], dirs, ok: false, problem: (error as Error).message } }
  if (!tools.length) return { arch, tools: [], dirs, ok: true, problem: null }
  try { verifyHostTools(tools) } catch (error) { return { arch, tools: tools.map(tool => tool.name), dirs, ok: false, problem: (error as Error).message } }
  const check = await exec.run(toolsCheckScript(dirs, tools), { timeoutMs: 60_000 })
  const ok = check.code === 0 && check.stdout.includes('HOST-TOOLS-OK')
  const expected = tools.map(tool => `${tool.name}[${tool.sha256.slice(0, 12)}]`).join('、')
  return { arch, tools: tools.map(tool => tool.name), dirs, ok, problem: ok ? null : `缺少或不是 host-tools.json 说的：${expected}` }
}
