/**
 * The boardctrl tree a board host is set up from, and the tools that go beside boardctrld.
 *
 * A host is set up by sshing a boardctrl source tree to it and running `deploy/install.sh` there, which builds a venv
 * on the host and has no network of its own to fetch anything (a board host is often on an intranet). The tree comes
 * from the machine boardd runs on, so it is fetched there: `vendor.json` pins the boardctrl commit and the sha256 of
 * GitHub's tarball for it, plus each submodule the tree's installer needs (serial-mux, which the installer pip-installs
 * from the tree). A machine that already has a checkout gives it as the `tree` setting and nothing is fetched.
 *
 * A fetched tree lives under `<state>/boardctrl/vendor/<commit>/`, verified against its sha256 before it is unpacked and
 * unpacked into a staging directory that is renamed into place, so a half-downloaded tree is never used. The tarball is
 * cached beside it (`boardctrl/vendor/<commit>.tar.gz`), so a later start does not fetch it again.
 */
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** `vendor.json` as this module ships it beside its entry. */
export interface VendorPin {
  tree: { repository: string, commit: string, sha256: string }
  submodules?: Record<string, { repository: string, commit: string, sha256: string }>
}

export interface VendorOptions {
  /** A boardctrl checkout to use as it is (the `tree` setting, or an older distribution's `externals/boardctrl`). */
  tree?: string | null
  /** Where fetched trees are kept (`boardd`'s state directory). */
  stateDir?: string | null
  /** `vendor.json`, or the pin in memory (a test). */
  pin?: VendorPin
  /** Fetch a URL to a file: `curl` by default. Answers nothing on success, throws with the reason otherwise. */
  download?: (url: string, dest: string) => Promise<void>
  /** Say what is happening (setting up a host is a long job the page shows line by line). */
  progress?: (line: string) => void
}

const safe = (part: string) => /^[0-9a-f]{7,40}$/.test(part)

/** GitHub's tarball for one commit: the same bytes for everyone, so its sha256 is a pin. */
export const codeload = (repository: string, commit: string) => {
  const match = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?$/.exec(repository)
  if (!match || !safe(commit)) throw new Error(`vendor.json：仓库 ${repository} 不是一个 GitHub 仓库，或者 commit 不对`)
  return `https://codeload.github.com/${match[1]}/${match[2]}/tar.gz/${commit}`
}

const curl = (url: string, dest: string) => new Promise<void>((resolve, reject) => {
  execFile('curl', ['-fsSL', '--connect-timeout', '30', '--retry', '2', '-o', dest, url], { timeout: 10 * 60_000 }, error => error ? reject(new Error(`下载不了 ${url}：${error.message}`)) : resolve())
})

function pinned(pin: VendorPin): VendorPin {
  if (!pin?.tree || !pin.tree.repository || !safe(pin.tree.commit) || !/^[0-9a-f]{64}$/.test(pin.tree.sha256)) throw new Error('vendor.json 没有可用的 tree：要 repository、commit 和 sha256')
  return pin
}

/** `vendor.json` beside this file, read on first use. */
let shipped: VendorPin | null | undefined
function shippedPin(): VendorPin | null {
  if (shipped !== undefined) return shipped
  try { shipped = JSON.parse(readFileSync(new URL('./vendor.json', import.meta.url).pathname, 'utf8')) as VendorPin } catch { shipped = null }
  return shipped
}

const digest = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')

/** Unpack `tarball` into `dir`, dropping the single top directory `tar` puts everything under. */
async function untar(tarball: string, dir: string): Promise<void> {
  mkdirSync(dir, { recursive: true })
  await new Promise<void>((resolve, reject) => execFile('tar', ['-xzf', tarball, '-C', dir, '--strip-components=1'], { timeout: 5 * 60_000 }, error => error ? reject(new Error(`解不开 ${tarball}：${error.message}`)) : resolve()))
}

/**
 * Say which revision the unpacked tree is: `deploy/install.sh` names a host's release by the `REVISION` file in the tree
 * it installs from, and GitHub's tarball of a commit carries no `.git`. Without it a host's `/opt/boardctrl/current`
 * reads `dev.<pid>`, and nothing on the host says which revision it runs.
 */
function stampRevision(dir: string, commit: string): void {
  try { writeFileSync(join(dir, 'REVISION'), `${commit}\n`) } catch {}
}

/** The tree a previous fetch left, without fetching: what the page can read (a host's board list, a site's layers) before anything is installed. */
export function cachedTree(options: VendorOptions): string | null {
  const given = options.tree
  if (given && existsSync(join(given, 'deploy/install.sh'))) return given
  const pin = options.pin ?? shippedPin()
  if (!pin || !options.stateDir) return null
  const tree = join(options.stateDir, 'boardctrl', 'vendor', pin.tree.commit)
  return existsSync(join(tree, 'deploy/install.sh')) ? tree : null
}

/**
 * The boardctrl CLI of a tree a host was set up from (a checkout, or the pinned copy fetched once), for the calls that
 * read a lab between installs: `dut list` at every sync, a console, an SDK command. A host is set up from this tree
 * already; boardd does not need boardctrl installed on its own machine to talk to the host, and a distribution no
 * longer carries one. Null when no tree is there yet — then a lab that was never installed cannot answer, and the
 * install fetches the tree and puts it here.
 */
export function treeCli(options: VendorOptions): string | null {
  const tree = cachedTree(options)
  if (!tree) return null
  for (const name of ['boardctrl', 'bsp']) {
    const path = join(tree, 'bin', name)
    if (existsSync(path)) return path
  }
  return null
}

/**
 * Fetch the pinned tree because nothing else can run the CLI: a boardd updated to a release that no longer carries it,
 * on a machine that has no boardctrl of its own, with labs installed from the tree already. The next lab sync answers
 * once the fetch lands, so an update restores the labs without waiting for a host install. Null when there is nothing
 * to fetch (a CLI is there, or no state directory or pin to fetch one with).
 */
export function ensureTreeCli(options: VendorOptions, log: (line: string) => void): Promise<string | null> | null {
  if (treeCli(options) || !options.stateDir) return null
  if (!(options.pin ?? shippedPin())) return null
  return boardctrlTree(options).catch(error => {
    log(`boardctrl 命令行没有取到：${(error as Error).message}`)
    return null
  })
}

/**
 * The boardctrl tree to set a host up from: the one given (a checkout, used as it is), or the pinned one, fetched and
 * verified on first use and kept under the state directory. Null when this boardd has neither the setting nor a state
 * directory to keep a fetch in.
 */
export async function boardctrlTree(options: VendorOptions): Promise<string | null> {
  const given = options.tree
  if (given && existsSync(join(given, 'deploy/install.sh'))) return given
  const pin = pinned(options.pin ?? shippedPin() ?? (() => { throw new Error('这个 boardlab 没带 vendor.json：装主机需要它') })())
  if (!options.stateDir) return null
  const base = join(options.stateDir, 'boardctrl', 'vendor'), tree = join(base, pin.tree.commit)
  // A tree fetched before the revision was stamped into it still gets one, so a host installed from the cache names
  // its release by the commit too.
  if (existsSync(join(tree, 'deploy/install.sh'))) { if (!existsSync(join(tree, 'REVISION'))) stampRevision(tree, pin.tree.commit); return tree }
  const say = options.progress ?? (() => {})
  mkdirSync(base, { recursive: true })
  const tarball = join(base, `${pin.tree.commit}.tar.gz`)
  if (!existsSync(tarball) || digest(tarball) !== pin.tree.sha256) {
    say(`取 boardctrl ${pin.tree.commit.slice(0, 8)}（装主机要它的安装树）…`)
    rmSync(tarball, { force: true })
    await (options.download ?? curl)(codeload(pin.tree.repository, pin.tree.commit), tarball)
    const found = digest(tarball)
    if (found !== pin.tree.sha256) { rmSync(tarball, { force: true }); throw new Error(`boardctrl 的 tarball 和 vendor.json 记的 sha256 不一致（拿到 ${found}）`) }
  }
  const staging = `${tree}.new.${process.pid}`
  rmSync(staging, { recursive: true, force: true })
  await untar(tarball, staging)
  await checkoutSubmodules(staging, pin, options, say)
  stampRevision(staging, pin.tree.commit)
  // The CLI it carries is run from here (treeCli): a tarball that lost its mode bits (`tar` as another user, an
  // unusual umask) must still give an executable.
  const cli = join(staging, 'bin', 'boardctrl')
  if (existsSync(cli)) chmodSync(cli, 0o755)
  rmSync(tree, { recursive: true, force: true })
  renameSync(staging, tree)
  return tree
}

/**
 * The submodules the tree's installer needs, unpacked where `git` left them empty. `vendor.json` pins each one like the
 * tree; a tree from a checkout that has them already is not touched.
 */
async function checkoutSubmodules(tree: string, pin: VendorPin, options: VendorOptions, say: (line: string) => void): Promise<void> {
  for (const [path, module] of Object.entries(pin.submodules ?? {})) {
    if (!/^[\w.-]+(\/[\w.-]+)+$/.test(path) || path.split('/').includes('..')) continue
    const dir = join(tree, path)
    if (existsSync(dir) && readdirSync(dir).length) continue
    const tarball = join(options.stateDir!, 'boardctrl', 'vendor', `${module.commit}.tar.gz`)
    if (!existsSync(tarball) || digest(tarball) !== module.sha256) {
      say(`取 ${path.split('/').pop()} ${module.commit.slice(0, 8)}（boardctrl 的安装树要它）…`)
      rmSync(tarball, { force: true })
      await (options.download ?? curl)(codeload(module.repository, module.commit), tarball)
      const found = digest(tarball)
      if (found !== module.sha256) { rmSync(tarball, { force: true }); throw new Error(`${path} 的 tarball 和 vendor.json 记的 sha256 不一致（拿到 ${found}）`) }
    }
    rmSync(dir, { recursive: true, force: true })
    await untar(tarball, dir)
  }
}
