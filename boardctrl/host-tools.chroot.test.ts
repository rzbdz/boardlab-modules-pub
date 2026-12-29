/**
 * Host tools in a chroot-shaped host root filesystem (bubblewrap puts a temporary directory at `/`, with the host's
 * /usr read-only for python and coreutils): the vendor market's host-tools/ for riscv64 lands in the tools directory
 * the host's boardctrld unit names — and in the install's own tools/ — with the sha256 host-tools.json says and
 * executable; the goflash hook's `{"check": true}` then says `ready: true` there, and says what is missing and how to
 * fix it when the host has no tools. No board is touched and nothing outside the temporary directory is written.
 *
 * Needs BOARDLAB_HOST_TOOLS (a host-tools/ directory with host-tools.json and amd64/riscv64 goflash) and
 * BOARDLAB_GOFLASH_HOOK (the goflash hook): without them the suite skips.
 * `check` only looks for an executable goflash and libusb, so the riscv64 binary is not executed under emulation:
 * on a riscv64 test machine the test machine's own `uname -m` is used, and the hook is told the host is riscv64 through
 * a sitecustomize shim in the root.
 */
import { beforeAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Executor, Result } from 'boardlab-core/shared/ssh.ts'
import { ensureHostTools, readHostTools } from './host-tools.ts'

// A vendor-specific suite: the host-tools directory (host-tools.json and <arch>/goflash) and the goflash hook come
// from the caller (BOARDLAB_HOST_TOOLS, BOARDLAB_GOFLASH_HOOK), so the public market names no vendor's repository.
const VENDOR = process.env.BOARDLAB_HOST_TOOLS ?? ''
const HOOK = process.env.BOARDLAB_GOFLASH_HOOK ?? ''
const HAVE = !!VENDOR && !!HOOK && existsSync(join(VENDOR, 'host-tools.json')) && existsSync(HOOK) && spawnSync('bwrap', ['--ro-bind', '/', '/', 'true']).status === 0

const UNIT = `[Service]
WorkingDirectory=/opt/bsp-dev-loop/app
ExecStart=/opt/bsp-dev-loop/venv/bin/boardctrld --config /opt/bsp-dev-loop/site/hosts/CoM260-GPIO.yaml
Environment=PYTHONUNBUFFERED=1
Environment=BOARDCTRL_SITE=/opt/bsp-dev-loop/site
`

/** An Executor whose `/` is `root`: commands run inside bubblewrap, files are copied into the directory itself. */
function chrootExecutor(root: string): Executor {
  const wrap = (command: string, options?: { stdin?: string | Buffer, timeoutMs?: number }): Result => {
    const env = ['PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', 'HOME=/root']
    const argv = ['bwrap', '--bind', root, '/', '--ro-bind', '/usr', '/usr']
    for (const d of ['/bin', '/lib', '/lib64', '/sbin']) if (existsSync(d)) argv.push('--ro-bind-try', d, d)
    argv.push('--proc', '/proc', '--dev', '/dev', '--', '/usr/bin/env', ...env, '/bin/sh', '-c', command)
    const run = spawnSync(argv[0]!, argv.slice(1), { input: options?.stdin, encoding: 'utf8', timeout: options?.timeoutMs ?? 120_000 })
    return { code: run.status, stdout: run.stdout ?? '', stderr: run.stderr ?? '' }
  }
  return {
    target: 'root@chroot-host',
    local: false,
    async run(command, options) { return wrap(command, options) },
    async put(local, remote) {
      const dest = join(root, remote)
      mkdirSync(join(dest, '..'), { recursive: true })
      writeFileSync(dest, readFileSync(local))
    },
  }
}

/** A host root: the deploy-style unit, its site with the goflash hook, and a sitecustomize shim that reports riscv64. */
function hostRoot() {
  const root = mkdtempSync(join(tmpdir(), 'boardlab-chroot-'))
  mkdirSync(join(root, 'etc/systemd/system'), { recursive: true })
  writeFileSync(join(root, 'etc/systemd/system/boardctrld.service'), UNIT)
  mkdirSync(join(root, 'opt/bsp-dev-loop/site/hooks/flash'), { recursive: true })
  mkdirSync(join(root, 'opt/bsp-dev-loop/site/hosts'), { recursive: true })
  writeFileSync(join(root, 'opt/bsp-dev-loop/site/hosts/CoM260-GPIO.yaml'), 'host: {id: CoM260-GPIO}\n')
  const hook = join(root, 'opt/bsp-dev-loop/site/hooks/flash/goflash')
  writeFileSync(hook, readFileSync(HOOK)); chmodSync(hook, 0o755)
  mkdirSync(join(root, 'test-overlay'), { recursive: true })
  writeFileSync(join(root, 'test-overlay/sitecustomize.py'),
    "import os, platform\nif os.environ.get('BOARDLAB_TEST_MACHINE'):\n    platform.machine = lambda: os.environ['BOARDLAB_TEST_MACHINE']\n")
  mkdirSync(join(root, 'tmp'), { recursive: true })
  return root
}

function checkIn(root: string, env: Record<string, string>) {
  const bwrap = ['bwrap', '--bind', root, '/', '--ro-bind', '/usr', '/usr']
  for (const d of ['/bin', '/lib', '/lib64', '/sbin']) if (existsSync(d)) bwrap.push('--ro-bind-try', d, d)
  bwrap.push('--proc', '/proc', '--dev', '/dev', '--', '/usr/bin/env',
    'PATH=/usr/bin:/bin', 'PYTHONPATH=/test-overlay', 'BOARDLAB_TEST_MACHINE=riscv64', ...Object.entries(env).map(([k, v]) => `${k}=${v}`),
    'python3', '/opt/bsp-dev-loop/site/hooks/flash/goflash')
  const run = spawnSync(bwrap[0]!, bwrap.slice(1), { input: JSON.stringify({ check: true }), encoding: 'utf8', timeout: 60_000 })
  return { code: run.status, out: JSON.parse(run.stdout.trim().split('\n').at(-1) || '{}') as { ready?: boolean, binary?: string, reason?: string, hint?: string } }
}

const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')

describe.skipIf(!HAVE)('host tools in a chroot host root', () => {
  let expected: { sha256: string, amd64: string }
  beforeAll(() => {
    const tools = readHostTools(VENDOR)
    expected = {
      sha256: tools.find(tool => tool.arch === 'riscv64' && tool.name === 'goflash')!.sha256,
      amd64: createHash('sha256').update(readFileSync(tools.find(tool => tool.arch === 'amd64' && tool.name === 'goflash')!.path)).digest('hex'),
    }
  })

  it('installs the vendor riscv64 goflash into the tools dir the host reads (sha256 checked, executable), then the hook check is ready', async () => {
    const root = hostRoot()
    const exec = chrootExecutor(root)
    const said: string[] = []
    const got = await ensureHostTools(exec, '', VENDOR, 'riscv64', '/tmp/boardlab-tools-test', line => said.push(line))
    expect(got.installed).toEqual(['goflash'])
    expect(got.dirs).toEqual(['/opt/bsp-dev-loop/tools', '/opt/boardctrl/tools'])
    expect(said).toContain('放主机工具：goflash')
    for (const dir of got.dirs) {
      const binary = join(root, dir, 'goflash')
      expect(sha(binary)).toBe(expected.sha256)
      expect(statSync(binary).mode & 0o777).toBe(0o755)
    }
    // The amd64 build did not go to a riscv64 host.
    expect(sha(join(root, 'opt/bsp-dev-loop/tools/goflash'))).not.toBe(expected.amd64)
    // The hook's check inside the chroot: the host has a riscv64 goflash beside its site, so it is ready.
    const hook = checkIn(root, { BOARDCTRL_SITE: '/opt/bsp-dev-loop/site' })
    expect(hook.code).toBe(0)
    expect(hook.out).toMatchObject({ ready: true, binary: '/opt/bsp-dev-loop/tools/goflash' })
    // A second run finds them in place and copies nothing.
    expect((await ensureHostTools(exec, '', VENDOR, 'riscv64', '/tmp/boardlab-tools-test', () => {})).installed).toEqual([])
  })

  it('a host without the tools: check is not ready and its hint names the fix', () => {
    const root = hostRoot()
    const hook = checkIn(root, { BOARDCTRL_SITE: '/opt/bsp-dev-loop/site' })
    expect(hook.code).toBe(2)
    expect(hook.out.ready).toBe(false)
    expect(hook.out.reason).toBe('no goflash for riscv64 on this host')
    expect(hook.out.hint).toContain('boardlab site tools --fix')
    expect(hook.out.hint).toContain('host-tools/riscv64/goflash')
    expect(existsSync(join(root, 'opt/bsp-dev-loop/tools/goflash'))).toBe(false)
  })

  it('repairs a tool that was removed or replaced by another build, and finds it through BOARDCTRL_TOOLS too', async () => {
    const root = hostRoot()
    const exec = chrootExecutor(root)
    await ensureHostTools(exec, '', VENDOR, 'riscv64', '/tmp/boardlab-tools-test', () => {})
    writeFileSync(join(root, 'opt/bsp-dev-loop/tools/goflash'), 'september build')
    const again = await ensureHostTools(exec, '', VENDOR, 'riscv64', '/tmp/boardlab-tools-test', () => {})
    expect(again.installed).toEqual(['goflash'])
    expect(sha(join(root, 'opt/bsp-dev-loop/tools/goflash'))).toBe(expected.sha256)
    // The install's unit names its tools dir: found through BOARDCTRL_TOOLS wherever the site is.
    const hook = checkIn(root, { BOARDCTRL_SITE: '/nowhere', BOARDCTRL_TOOLS: '/opt/boardctrl/tools' })
    expect(hook.code).toBe(0)
    expect(hook.out).toMatchObject({ ready: true, binary: '/opt/boardctrl/tools/goflash' })
  })
})
