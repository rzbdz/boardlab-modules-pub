import { createHash } from 'node:crypto'
import { chmodSync, mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { checkRegistryArtifacts, prepareRegistry, writeRegistryArtifacts } from './registry.mjs'

const temporaryDirs = []
function tempDir() {
  const directory = mkdtempSync(join(tmpdir(), 'boardlab-registry-'))
  temporaryDirs.push(directory)
  return directory
}

afterEach(() => {
  for (const directory of temporaryDirs.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function fixture() {
  const buildDir = tempDir()
  const moduleDir = join(buildDir, 'alerts')
  mkdirSync(moduleDir)
  writeFileSync(join(moduleDir, 'manifest.json'), JSON.stringify({
    id: 'alerts', name: 'Alerts', category: 'notifications', version: '1.2.3', contracts: ['module.events@1'], entry: 'node index.mjs',
  }))
  writeFileSync(join(moduleDir, 'index.mjs'), 'export default {}\n')
  return { buildDir, moduleDir }
}

describe('remote registry preparation', () => {
  it('writes the consumer schema, versioned archive URL, and matching checksum', () => {
    const { buildDir } = fixture()
    const artifacts = prepareRegistry({ baseUrl: 'https://example.test/releases/v1/', buildDir })
    const document = JSON.parse(artifacts['registry.json'].toString())
    const version = document.modules[0].versions[0]

    expect(document.schemaVersion).toBe(1)
    expect(version).toMatchObject({ version: '1.2.3', downloadUrl: 'https://example.test/releases/v1/alerts-1.2.3.tgz' })
    expect(version.sha256).toBe(createHash('sha256').update(artifacts['alerts-1.2.3.tgz']).digest('hex'))
    expect(Object.keys(artifacts).sort()).toEqual(['alerts-1.2.3.tgz', 'registry.json'])
  })

  it('creates byte-identical archives when source timestamps and modes change', () => {
    const { buildDir, moduleDir } = fixture()
    const first = prepareRegistry({ baseUrl: 'https://example.test/releases/v1', buildDir })
    utimesSync(join(moduleDir, 'index.mjs'), new Date('2025-01-01'), new Date('2025-01-01'))
    chmodSync(join(moduleDir, 'index.mjs'), 0o777)
    const second = prepareRegistry({ baseUrl: 'https://example.test/releases/v1', buildDir })

    expect(second['alerts-1.2.3.tgz']).toEqual(first['alerts-1.2.3.tgz'])
    expect(second['registry.json']).toEqual(first['registry.json'])
  })

  it('checks generated files against disk and detects stale artifacts', () => {
    const { buildDir } = fixture()
    const artifacts = prepareRegistry({ baseUrl: 'https://example.test/releases/v1', buildDir })
    const outputDir = tempDir()
    writeRegistryArtifacts(artifacts, outputDir)
    expect(() => checkRegistryArtifacts(artifacts, outputDir)).not.toThrow()
    writeFileSync(join(outputDir, 'alerts-1.2.3.tgz'), Buffer.from('changed'))
    expect(() => checkRegistryArtifacts(artifacts, outputDir)).toThrow(/differs/)
  })

  it('rejects non-HTTPS artifact directories', () => {
    const { buildDir } = fixture()
    expect(() => prepareRegistry({ baseUrl: 'http://example.test/releases/v1', buildDir })).toThrow(/HTTPS/)
  })
})
