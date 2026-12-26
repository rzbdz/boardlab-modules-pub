#!/usr/bin/env node
/**
 * Build every module's page part: a market carries its modules' `ui` files as browser JavaScript, because the page
 * imports one as it is (`/module-ui/<module>/<file>`), with `boardlab/ui` — the import map's name for the SDK — left
 * external.
 *
 *   node build.mjs
 *
 * A manifest entry names its page part with `ui`, as the file the page loads (`<module>/ui.js`); the source it is built
 * from is the same name with `.ts`/`.tsx` beside it. A module that writes its page part in plain `.js` already has no
 * source and is left alone.
 *
 * The `ui` files import the SDK through `boardlab/ui`; the import map in every frontend's `index.html` points that at
 * boardd's own `sdk.browser.js`, so a market brings no copy of boardlab with it. Only that one name is external:
 * anything else a `ui` file imports is bundled in, or the build fails and says which import it could not resolve.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { build } from 'esbuild'

const here = import.meta.dirname
const targetIndex = process.argv.indexOf('--target')
const target = targetIndex < 0 ? 'better-boardlab' : process.argv[targetIndex + 1]
if (!['better-boardlab', 'boardlab-mainline'].includes(target)) throw new Error(`unknown target: ${target}`)

if (target === 'boardlab-mainline') {
  const root = join(here, 'targets', target)
  const modules = readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory())
  if (!modules.length) throw new Error(`${root}: no target modules`)
  for (const module of modules) {
    const manifestPath = join(root, module.name, 'manifest.json')
    if (!existsSync(manifestPath)) throw new Error(`${module.name}: missing manifest.json`)
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (manifest.id !== module.name || typeof manifest.entry !== 'string' || !Array.isArray(manifest.capabilities)) throw new Error(`${module.name}: invalid mainline manifest`)
    const entry = manifest.entry.split(/\s+/).at(-1)
    const source = join(root, module.name, entry)
    if (!existsSync(source)) throw new Error(`${module.name}: missing entry ${entry}`)
    if (!entry.endsWith('.mjs')) throw new Error(`${module.name}: mainline entry must be an .mjs file`)
    const output = join(here, '.build', target, module.name)
    mkdirSync(output, { recursive: true })
    await build({ entryPoints: [source], outfile: join(output, 'index.mjs'), bundle: true, platform: 'node', format: 'esm', target: 'node24' })
    writeFileSync(join(output, 'manifest.json'), `${JSON.stringify({ ...manifest, entry: 'node index.mjs' }, null, 2)}\n`)
    console.log(`built ${module.name}: ${join('.build', target, module.name)}`)
  }
  process.exit(0)
}

const manifestFile = join(here, 'market.json')
const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'))
const built = []
const problems = []

for (const item of manifest.modules ?? []) {
  if (typeof item.ui !== 'string' || !item.ui.endsWith('.js')) continue
  const outfile = resolve(here, item.ui)
  const source = ['.ts', '.tsx'].map(ext => outfile.replace(/\.js$/, ext)).find(path => existsSync(path))
  if (!source) { if (!existsSync(outfile)) problems.push(`${item.id}：ui ${item.ui} 不在，也没有同名的 .ts`); continue }
  try {
    await build({
      entryPoints: [source], outfile, bundle: true, format: 'esm', platform: 'browser', target: 'es2022',
      external: ['boardlab/ui', 'boardlab'], legalComments: 'none', sourcemap: false,
    })
    built.push(`${item.id}: ${relative(here, source)} -> ${item.ui}`)
  } catch (error) { problems.push(`${item.id}：${error.message}`) }
}

if (problems.length) { for (const problem of problems) console.error(`!! ${problem}`); process.exit(1) }
for (const line of built) console.log(`built ${line}`)
if (!built.length) console.log('nothing to build')
