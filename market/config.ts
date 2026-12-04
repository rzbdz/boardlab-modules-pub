/**
 * boardd's configuration file, as the market's page changes it: which modules boardd loads, and with what settings.
 *
 * The file is boardd's, and hand-written settings live in it (a module's instances, its binary, its timings). So every
 * change here reads the file as it is, touches only `modules`, and writes it back with the rest as it was; a file that
 * is not a JSON object whose `modules` is an object or a list of ids is left alone and the change refused, rather than
 * overwritten — the two forms, and nothing else, that boardd's own reader (the core's `parseConfig`) accepts.
 *
 * A file with no `modules` is not "no modules": boardd reads it as every module the distribution brings. The page reads
 * it the same way, through `installed`, and an install over it keeps those modules — writing only the new one would
 * take the rest away at the next start. Which ids that form means is the distribution's, so it comes from the boardd
 * this module runs in (`ctx.catalog`), not from this file.
 *
 * A change is what the *next* boardd loads: the page asks for a new worker (see `lab.reloader`) after one that needs it.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { BoardError } from 'boardlab'

export interface ModulesConfig {
  path: string
  /** Every module the file selects, by id, with its settings (`{}` for one it names with defaults). */
  modules: Record<string, Record<string, unknown>>
  /** Everything else the file holds, kept as it was. */
  rest: Record<string, unknown>
  /** Whether the file named every module the distribution has — no `modules` key, or a list of ids. */
  all: boolean
}

/** The configuration file boardd was started with, or the default one in its state directory. */
export const configPath = (stateDir: string, config?: string | null) => config ?? process.env.BOARDLAB_CONFIG ?? join(stateDir, 'boardd.json')

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

/**
 * The file as boardd reads it: the modules it selects and everything else it holds. `available` is the ids the
 * distribution brings, for a file that names none (boardd: all of them) or lists ids (boardd: those, with defaults).
 * `all` says the file named every module, so an install must keep the ones it does not name.
 */
export function readModulesConfig(stateDir: string, config?: string | null, available: string[] = []): ModulesConfig {
  const path = configPath(stateDir, config)
  const everyModule = () => ({ path, modules: Object.fromEntries(available.map(id => [id, {}])), rest: {}, all: true })
  if (!existsSync(path)) return everyModule()
  let raw: unknown
  try { raw = JSON.parse(readFileSync(path, 'utf8')) }
  catch (error) { throw new BoardError('invalid', `boardd 的配置 ${path} 读不了：${(error as Error).message}`) }
  if (!isObject(raw)) throw new BoardError('invalid', `boardd 的配置 ${path} 不像是 boardd 的配置（要是一个 JSON 对象）`)
  const { modules, ...rest } = raw
  const bad = (): never => { throw new BoardError('invalid', `boardd 的配置 ${path} 的 modules 要是模块名的数组，或 {模块名: 设置}`) }
  if (modules === undefined) return { ...everyModule(), rest }
  if (Array.isArray(modules)) {
    if (!modules.every(id => typeof id === 'string')) return bad()
    return { path, modules: Object.fromEntries([...new Set(modules as string[])].map(id => [id, {}])), rest, all: true }
  }
  if (!isObject(modules) || Object.values(modules).some(item => !isObject(item))) return bad()
  return { path, modules: modules as Record<string, Record<string, unknown>>, rest, all: false }
}

/**
 * Write one module's settings (or take it out, with null), keeping every other key of the file as it was — and, for a
 * file that named every module, the rest of them.
 */
export function writeModuleConfig(stateDir: string, config: string | null | undefined, id: string, settings: Record<string, unknown> | null, available: string[] = []): ModulesConfig {
  const current = readModulesConfig(stateDir, config, available)
  const modules = { ...current.modules }
  if (settings === null) delete modules[id]
  else modules[id] = settings
  const text = `${JSON.stringify({ ...current.rest, modules }, null, 2)}\n`
  writeFileSync(current.path, text, { mode: existsSync(current.path) ? undefined : 0o600 })
  return { ...current, modules, all: false }
}

/** Which modules the file selects. */
export const selected = (config: ModulesConfig): string[] => Object.keys(config.modules)
