#!/usr/bin/env node
/**
 * The market's checks: its manifest against its directories, and its layering with boardlab-core's own checker.
 *
 *   node scripts/check.mjs
 *
 * The layering comes from architecture.json in this market (see boardlab-core/scripts/check-architecture.mjs): a
 * module's server side, its page part and its own commands each import only what they may, nothing in the market names
 * the distribution's private layers, and no source file is over the line limit. The checker is the core's: a market is
 * written against the SDK a release carries, so it is held to the core's rules with the same code.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const fail = message => { console.error(`!! ${message}`); process.exit(1) }
const targetIndex = process.argv.indexOf('--target')
const target = targetIndex < 0 ? 'better-boardlab' : process.argv[targetIndex + 1]
if (!['better-boardlab', 'boardlab-mainline'].includes(target)) fail(`unknown target: ${target}`)

// The core this market is written against: beside it as a checkout, a distribution's core submodule (this market is a
// sibling of the distribution's checkout), or wherever BOARDLAB_CORE names it.
const candidates = [process.env.BOARDLAB_CORE, join(root, '..', 'better-boardlab', 'core'), join(root, '..', 'boardlab-core'), join(root, '..', 'better-boardlab-github', 'core')]
const checker = candidates.filter(Boolean).map(dir => join(dir, 'scripts', 'check-architecture.mjs')).find(path => existsSync(path))
if (!checker) fail('没有 boardlab-core 的检查器：把这个市场检出在 better-boardlab 旁边，或设置 BOARDLAB_CORE')
execFileSync(process.execPath, [checker, root], { stdio: 'inherit' })

if (target === 'boardlab-mainline') {
  const targetRoot = join(root, 'targets', target)
  const packageRoot = join(root, '.build', target)
  const modules = readdirSync(targetRoot).filter(name => statSync(join(targetRoot, name), { throwIfNoEntry: false })?.isDirectory())
  const problems = []
  for (const name of modules) {
    try {
      const manifest = JSON.parse(readFileSync(join(targetRoot, name, 'manifest.json'), 'utf8'))
      const entry = typeof manifest.entry === 'string' ? manifest.entry.split(/\s+/).at(-1) : null
      if (manifest.id !== name) problems.push(`${name}: manifest id mismatch`)
      if (!entry || !existsSync(join(targetRoot, name, entry))) problems.push(`${name}: entry is missing`)
      if (!Array.isArray(manifest.capabilities)) problems.push(`${name}: capabilities must be an array`)
      if (new Set(manifest.capabilities ?? []).size !== (manifest.capabilities ?? []).length) problems.push(`${name}: duplicate capabilities`)
      const packagedManifest = JSON.parse(readFileSync(join(packageRoot, name, 'manifest.json'), 'utf8'))
      if (packagedManifest.id !== name || packagedManifest.entry !== 'node index.mjs') problems.push(`${name}: package manifest is invalid`)
      if (!existsSync(join(packageRoot, name, 'index.mjs'))) problems.push(`${name}: bundled package entry is missing`)
    } catch (error) { problems.push(`${name}: ${error.message}`) }
  }
  if (problems.length) { for (const problem of problems) console.error(`!! ${problem}`); process.exit(1) }
  console.log(`mainline target: ${modules.length} modules checked`)
  process.exit(0)
}

// The manifest is the market's claim about itself: every module it names is a directory with the entry it names, and
// every directory that is a module is in it (a directory with an entry and no manifest line is a module nobody can
// install; `test/` and dot directories are not modules).
const manifest = JSON.parse(readFileSync(join(root, 'market.json'), 'utf8'))
if (!Array.isArray(manifest.modules)) fail('market.json: modules 要是数组')
const ids = manifest.modules.map(item => item?.id)
if (ids.some(id => typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id))) fail('market.json: 每个模块都要一个合法的 id')
if (new Set(ids).size !== ids.length) fail('market.json: 有模块被列了两次')
const problems = []
for (const item of manifest.modules) {
  const dir = join(root, item.id)
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) { problems.push(`market.json 列了 ${item.id}，但没有 ${item.id}/ 这个目录`); continue }
  const entry = `${item.id}/index.ts`
  if (!existsSync(join(root, entry))) problems.push(`${item.id}: 入口要是 ${entry}`)
  if (item.ui && !existsSync(join(root, item.ui))) problems.push(`${item.id}: 页面部件 ${item.ui} 不在（先跑 pnpm build）`)
  if (item.cli && !existsSync(join(root, item.cli))) problems.push(`${item.id}: 命令 ${item.cli} 不在`)
}
const directories = readdirSync(root).filter(name => !name.startsWith('.') && name !== 'node_modules' && name !== 'test' && statSync(join(root, name)).isDirectory())
for (const name of directories) {
  if (!ids.includes(name)) { if (existsSync(join(root, name, 'index.ts'))) problems.push(`${name}/ 是一个模块，但 market.json 没有列它`); continue }
}
if (problems.length) { for (const problem of problems) console.error(`!! ${problem}`); process.exit(1) }
console.log(`market: ${ids.length} modules, manifest and directories agree`)
