import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const outputDir = join(root, '.build', 'remote-registry')

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function validateBaseUrl(value) {
  let url
  try { url = new URL(value) } catch { throw new Error('--base-url must be an HTTPS directory URL') }
  if (url.protocol !== 'https:' || url.search || url.hash) throw new Error('--base-url must be an HTTPS directory URL without query or fragment')
  return url.toString().replace(/\/+$/, '')
}

function validVersion(version) {
  return typeof version === 'string' && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)
}

function makeArchive(moduleDir) {
  const tar = spawnSync('tar', [
    '-C', moduleDir, '--format=gnu', '--sort=name', '--mtime=@0', '--owner=0', '--group=0', '--numeric-owner',
    '--mode=0644', '-cf', '-', 'index.mjs', 'manifest.json',
  ], { encoding: null, maxBuffer: 64 * 1024 * 1024 })
  if (tar.error) throw tar.error
  if (tar.status !== 0) throw new Error(`tar failed: ${tar.stderr?.toString() ?? ''}`)
  const gzip = spawnSync('gzip', ['-n', '-9'], { input: tar.stdout, encoding: null, maxBuffer: 64 * 1024 * 1024 })
  if (gzip.error) throw gzip.error
  if (gzip.status !== 0) throw new Error(`gzip failed: ${gzip.stderr?.toString() ?? ''}`)
  return gzip.stdout
}

function readModules(buildDir, baseUrl) {
  if (!existsSync(buildDir)) throw new Error(`missing ${buildDir}; run node build.mjs --target boardlab-mainline first`)
  const modules = []
  for (const id of readdirSync(buildDir).sort()) {
    const moduleDir = join(buildDir, id)
    const manifestPath = join(moduleDir, 'manifest.json')
    const entryPath = join(moduleDir, 'index.mjs')
    if (!existsSync(manifestPath) || !existsSync(entryPath)) throw new Error(`${id}: package must contain manifest.json and index.mjs`)
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (manifest.id !== id || !validVersion(manifest.version)) throw new Error(`${id}: manifest id or semver version is invalid`)
    if (typeof manifest.name !== 'string' || !manifest.name.trim() || typeof manifest.category !== 'string' || !manifest.category.trim()) {
      throw new Error(`${id}: manifest name and category are required`)
    }
    if (!Array.isArray(manifest.contracts) || !manifest.contracts.every(item => typeof item === 'string')) throw new Error(`${id}: manifest contracts must be a string array`)
    const archive = makeArchive(moduleDir)
    modules.push({
      id,
      name: manifest.name,
      category: manifest.category,
      description: manifest.description,
      contracts: [...manifest.contracts],
      versions: [{
        version: manifest.version,
        downloadUrl: `${baseUrl}/${id}-${manifest.version}.tgz`,
        sha256: sha256(archive),
      }],
      archive,
    })
  }
  if (!modules.length) throw new Error(`${buildDir}: no built modules`)
  return modules
}

export function prepareRegistry({ baseUrl, buildDir = join(root, '.build', 'boardlab-mainline') }) {
  const normalizedBaseUrl = validateBaseUrl(baseUrl)
  const modules = readModules(buildDir, normalizedBaseUrl)
  const document = {
    schemaVersion: 1,
    name: 'BoardLab mainline modules',
    modules: modules.map(({ archive, ...entry }) => entry),
  }
  return {
    'registry.json': Buffer.from(`${JSON.stringify(document, null, 2)}\n`),
    ...Object.fromEntries(modules.map(module => [`${module.id}-${module.versions[0].version}.tgz`, module.archive])),
  }
}

export function writeRegistryArtifacts(artifacts, directory = outputDir) {
  mkdirSync(directory, { recursive: true })
  for (const [name, contents] of Object.entries(artifacts)) writeFileSync(join(directory, name), contents)
  for (const name of readdirSync(directory)) if (!(name in artifacts)) rmSync(join(directory, name), { recursive: true, force: true })
}

export function checkRegistryArtifacts(artifacts, directory = outputDir) {
  const actualNames = existsSync(directory) ? readdirSync(directory).sort() : []
  const expectedNames = Object.keys(artifacts).sort()
  if (actualNames.join('\n') !== expectedNames.join('\n')) throw new Error(`${directory}: artifact filenames do not match; regenerate without --check`)
  for (const [name, expected] of Object.entries(artifacts)) {
    if (!readFileSync(join(directory, name)).equals(expected)) throw new Error(`${join(directory, name)} differs; regenerate without --check`)
  }
}

function parseArgs(args) {
  let baseUrl
  let check = false
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--base-url' && args[index + 1]) baseUrl = args[++index]
    else if (args[index] === '--check') check = true
    else throw new Error(`unknown or incomplete argument: ${args[index]}`)
  }
  if (!baseUrl) throw new Error('usage: node scripts/registry.mjs --base-url HTTPS_DIR [--check]')
  return { baseUrl, check }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { baseUrl, check } = parseArgs(process.argv.slice(2))
    const artifacts = prepareRegistry({ baseUrl })
    if (check) {
      checkRegistryArtifacts(artifacts)
      console.log(`remote registry: ${Object.keys(artifacts).length} artifacts verified`)
    } else {
      writeRegistryArtifacts(artifacts)
      console.log(`remote registry: wrote ${Object.keys(artifacts).length} artifacts to ${outputDir}`)
    }
  } catch (error) {
    console.error(`!! ${error.message}`)
    process.exitCode = 1
  }
}
