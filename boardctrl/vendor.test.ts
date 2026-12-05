/**
 * The boardctrl tree a host is set up from: the pin in `vendor.json`, a fetch verified against it, and the cache that
 * keeps a fetch from happening twice. A board host is often on an intranet, so the tree travels from the machine boardd
 * runs on and is fetched there; a machine with a checkout gives it as the setting and nothing is fetched.
 */
import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { boardctrlTree, cachedTree, codeload, type VendorPin } from './vendor.ts'

/** A boardctrl tree on disk, as a fixture: just the files a host install reads. */
function fixtureTree(): { dir: string, files: string[] } {
  const dir = mkdtempSync(join(tmpdir(), 'vendor-tree-'))
  mkdirSync(join(dir, 'deploy'), { recursive: true })
  writeFileSync(join(dir, 'deploy/install.sh'), '#!/bin/bash\necho BOARDCTRLD-READY lab1 8765 1.0\n')
  writeFileSync(join(dir, 'REVISION'), 'abc1234\n')
  return { dir, files: ['deploy/install.sh', 'REVISION'] }
}

/** GitHub's tarball for a commit: one top directory holding the tree. */
async function tarball(dir: string, top: string, out: string): Promise<void> {
  const staging = `${out}.stage`
  mkdirSync(join(staging, top), { recursive: true })
  // The fixture's own files (it is not a git checkout): the two the install reads.
  for (const file of ['deploy/install.sh', 'REVISION', 'pyproject.toml']) {
    if (!existsSync(join(dir, file))) continue
    mkdirSync(join(staging, top, file, '..'), { recursive: true })
    writeFileSync(join(staging, top, file), readFileSync(join(dir, file)))
  }
  execFileSync('tar', ['-czf', out, '-C', staging, top])
}

const digest = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex')

/** A submodule left empty by a clone, with `vendor.json`'s pin for it. */
function fixtureSubmodule(): { dir: string, path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'vendor-sub-'))
  writeFileSync(join(dir, 'pyproject.toml'), '[project]\nname = "serial-mux"\n')
  return { dir, path: 'providers/smtty/serial-mux' }
}

async function pinFor(tree: { dir: string, files: string[] }, sub?: { dir: string, path: string }): Promise<{ pin: VendorPin, treeTar: string, subTar?: string }> {
  const out = mkdtempSync(join(tmpdir(), 'vendor-tar-'))
  const treeTar = join(out, 'boardctrl.tar.gz')
  await tarball(tree.dir, 'boardctrl-abc1234', treeTar)
  const pin: VendorPin = { tree: { repository: 'https://github.com/rzbdz/boardctrl.git', commit: 'abc1234', sha256: digest(treeTar) } }
  let subTar: string | undefined
  if (sub) {
    subTar = join(out, 'serial-mux.tar.gz')
    await tarball(sub.dir, 'serial-mux-c457fbf', subTar)
    pin.submodules = { [sub.path]: { repository: 'https://github.com/rzbdz/serial-mux.git', commit: 'c457fbf', sha256: digest(subTar) } }
  }
  return { pin, treeTar, subTar }
}

describe('the boardctrl tree a host is set up from', () => {
  it('uses a checkout as it is, and fetches nothing', async () => {
    const tree = fixtureTree()
    let fetched = 0
    const got = await boardctrlTree({ tree: tree.dir, stateDir: mkdtempSync(join(tmpdir(), 'vendor-state-')), download: async () => { fetched++ } })
    expect(got).toBe(tree.dir)
    expect(fetched).toBe(0)
  })

  it('is not there to read before it is fetched, and stays there after', async () => {
    const tree = fixtureTree(), sub = fixtureSubmodule(), state = mkdtempSync(join(tmpdir(), 'vendor-state-'))
    const { pin, treeTar, subTar } = await pinFor(tree, sub)
    expect(cachedTree({ stateDir: state, pin })).toBeNull()
    // A fake download: the pinned tarballs, copied where the tree's download would put them.
    const asked: string[] = []
    const download = async (url: string, dest: string) => { asked.push(url); writeFileSync(dest, readFileSync(url.includes('serial-mux') ? subTar! : treeTar)) }
    const got = await boardctrlTree({ stateDir: state, pin, download })
    expect(got).toBe(join(state, 'boardctrl/vendor/abc1234'))
    expect(readFileSync(join(got!, 'REVISION'), 'utf8')).toBe('abc1234\n')
    // The submodule the installer pip-installs is unpacked where the clone left it empty.
    expect(readFileSync(join(got!, sub.path, 'pyproject.toml'), 'utf8')).toContain('name = "serial-mux"')
    expect(asked).toEqual([codeload(pin.tree.repository, 'abc1234'), codeload(pin.submodules![sub.path]!.repository, 'c457fbf')])
    expect(cachedTree({ stateDir: state, pin })).toBe(got)
    // The second start reads the cache: no fetch at all.
    let again = 0
    expect(await boardctrlTree({ stateDir: state, pin, download: async () => { again++ } })).toBe(got)
    expect(again).toBe(0)
  })

  it('refuses a tarball that does not match the pin, and leaves no tree behind', async () => {
    const tree = fixtureTree(), state = mkdtempSync(join(tmpdir(), 'vendor-state-'))
    const { pin, treeTar } = await pinFor(tree)
    const wrong = { ...pin, tree: { ...pin.tree, sha256: '0'.repeat(64) } }
    await expect(boardctrlTree({ stateDir: state, pin: wrong, download: async (_url, dest) => { writeFileSync(dest, readFileSync(treeTar)) } }))
      .rejects.toThrow(/sha256 不一致/)
    expect(cachedTree({ stateDir: state, pin })).toBeNull()
    expect(existsSync(join(state, 'boardctrl/vendor/abc1234.tar.gz'))).toBe(false)
  })

  it('names only a GitHub repository, so a pin is always the bytes everyone else gets', () => {
    expect(codeload('https://github.com/rzbdz/boardctrl.git', 'b981b23a1edef1f905e2f7206aec8d6d31e2156b'))
      .toBe('https://codeload.github.com/rzbdz/boardctrl/tar.gz/b981b23a1edef1f905e2f7206aec8d6d31e2156b')
    expect(() => codeload('https://example.com/x.git', 'abc1234')).toThrow(/不是一个 GitHub 仓库/)
    expect(() => codeload('https://github.com/rzbdz/boardctrl.git', '../../etc')).toThrow(/commit 不对/)
  })

  it('has a pin this module ships, and it names the boardctrl and serial-mux commits the tree was taken from', () => {
    const pin = JSON.parse(readFileSync(join(import.meta.dirname, 'vendor.json'), 'utf8')) as VendorPin
    expect(pin.tree.repository).toBe('https://github.com/rzbdz/boardctrl.git')
    expect(pin.tree.commit).toMatch(/^[0-9a-f]{40}$/)
    expect(pin.tree.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(pin.submodules?.['providers/smtty/serial-mux']?.commit).toMatch(/^[0-9a-f]{40}$/)
  })
})
