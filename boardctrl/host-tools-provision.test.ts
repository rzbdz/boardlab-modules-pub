/**
 * Host tools on a board host: where they go (the tools directory the host's boardctrld unit names, plus the install's
 * own tools/), a host that never got them being repaired by a site sync and by `boardlab site tools --fix` /
 * `boardlab site tools`, and the site a host deployed with boardctrl's `deploy/deploy.sh` reads being the one a sync
 * lands in.
 */
import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from 'boardlab-core/core/db.ts'
import { BoardLab } from 'boardlab-core/core/lab.ts'
import { Hosts } from 'boardlab-core/shared/ssh.ts'
import { boardctrl, reconcileHostTools } from './index.ts'
import { ensureHostTools, hostToolsDirs, unitToolsDirs } from './host-tools.ts'
import { hostSite, syncHost } from './provision.ts'

const sha = (data: string) => createHash('sha256').update(data).digest('hex')

/** A fake board host: ssh, scp, sudo and systemctl run commands against a directory standing in for its root. */
function fakeHost(unit?: string) {
  const base = mkdtempSync(join(tmpdir(), 'boardlab-tools-host-'))
  const remote = join(base, 'host'), bin = join(base, 'bin'), log = join(base, 'host.log')
  mkdirSync(bin, { recursive: true })
  const map = (v: string) => `${v}=\${${v}//\\/tmp\\//${remote}/tmp/}; ${v}=\${${v}//\\/opt\\//${remote}/opt/}; ${v}=\${${v}//\\/etc\\//${remote}/etc/}`
  writeFileSync(join(bin, 'ssh'), `#!/bin/bash
args=(); while [[ $# -gt 0 ]]; do case $1 in -i|-o|-p|-J) shift 2;; -*) shift;; *) args+=("$1"); shift;; esac; done
cmd=\${args[@]:1}; echo "ssh \${args[0]} :: $cmd" >> ${log}
${map('cmd')}
input=$(cat); ${map('input')}
mkdir -p ${remote}/tmp; cd ${remote}; bash -c "$cmd" <<< "$input"
`)
  writeFileSync(join(bin, 'scp'), `#!/bin/bash
args=(); while [[ $# -gt 0 ]]; do case $1 in -i|-o|-P|-J) shift 2;; -*) shift;; *) args+=("$1"); shift;; esac; done
dest=\${args[1]#*:}; ${map('dest')}; mkdir -p "$(dirname "$dest")"; cp "\${args[0]}" "$dest"
`)
  writeFileSync(join(bin, 'sudo'), '#!/bin/bash\n[[ $1 == -n ]] && shift\nexec "$@"\n')
  writeFileSync(join(bin, 'systemctl'), `#!/bin/bash\necho "systemctl $*" >> ${log}\n[[ $1 == cat ]] && exit 0\nexit 0\n`)
  writeFileSync(join(bin, 'uname'), '#!/bin/bash\n[[ $1 == -m ]] && { echo riscv64; exit 0; }\nexec /usr/bin/uname "$@"\n')
  for (const name of ['ssh', 'scp', 'sudo', 'systemctl', 'uname']) chmodSync(join(bin, name), 0o755)
  mkdirSync(join(remote, 'etc/systemd/system'), { recursive: true })
  if (unit) writeFileSync(join(remote, 'etc/systemd/system/boardctrld.service'), unit)
  process.env.PATH = `${bin}:${process.env.PATH}`
  return { base, remote, bin, log: () => existsSync(log) ? readFileSync(log, 'utf8') : '' }
}

/** A host-tools/ directory with one shell-script tool per architecture, registered in host-tools.json. */
function hostTools() {
  const dir = mkdtempSync(join(tmpdir(), 'boardlab-tools-src-'))
  const entries = ['amd64', 'riscv64'].map(arch => {
    mkdirSync(join(dir, arch), { recursive: true })
    const data = `#!/bin/sh\necho ${arch}\n`
    writeFileSync(join(dir, arch, 'flasher'), data)
    return { arch, name: 'flasher', sha256: sha(data) }
  })
  writeFileSync(join(dir, 'host-tools.json'), JSON.stringify(entries))
  return { dir, entries, riscv64: (arch: string) => readFileSync(join(dir, arch, 'flasher'), 'utf8') }
}

/** A boardctrld on a local port, enough for a site sync: tool list with site_reload, no busy board, no job. */
async function fakeBoardctrld() {
  const calls: Array<{ path: string, auth: string | undefined }> = []
  const server: Server = createServer((request, response) => {
    calls.push({ path: request.url ?? '', auth: request.headers.authorization })
    const reply = (status: number, body: unknown) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)) }
    if (request.headers.authorization !== 'Bearer host-token') return reply(403, { ok: false, error: { code: 'forbidden', message: 'token' } })
    if (request.url === '/api/v1/health') return reply(200, { ok: true })
    if (request.url === '/api/v1/tools') return reply(200, { ok: true, tools: ['site.reload', 'dut.list', 'job.list'].map(name => ({ name, tool_name: name.replace('.', '_') })) })
    if (request.url === '/api/v1/tools/site_reload') return reply(200, { ok: true, result: { site: '/opt/bsp-dev-loop/site', sdks: [], socs: [] } })
    if (request.url === '/api/v1/tools/dut_list') return reply(200, { ok: true, result: [] })
    if (request.url === '/api/v1/tools/job_list') return reply(200, { ok: true, result: [] })
    return reply(404, { ok: false, error: { code: 'not_found', message: `unknown ${request.url}` } })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return { port: (server.address() as AddressInfo).port, calls, close: () => new Promise(resolve => server.close(resolve)) }
}

const DEPLOY_UNIT = `[Service]
WorkingDirectory=/opt/bsp-dev-loop/app
ExecStart=/opt/bsp-dev-loop/venv/bin/boardctrld --config /opt/bsp-dev-loop/site/hosts/lab1.yaml
Environment=PYTHONUNBUFFERED=1
Environment=BOARDCTRL_SITE=/opt/bsp-dev-loop/site
`

function deploySite(remote: string) {
  const site = join(remote, 'opt/bsp-dev-loop/site')
  mkdirSync(join(site, 'hosts'), { recursive: true })
  mkdirSync(join(site, 'sdk/instances'), { recursive: true })
  writeFileSync(join(site, 'hosts/lab1.yaml'), 'host: {id: lab1}\n')
  writeFileSync(join(site, 'sdk/instances/gone.yaml'), 'id: gone\n')
  mkdirSync(join(remote, 'etc/boardctrl/site/hosts'), { recursive: true })
  writeFileSync(join(remote, 'etc/boardctrl/site/hosts/lab1.yaml'), 'host: {id: stale}\n')
  mkdirSync(join(remote, 'etc/boardctrl'), { recursive: true })
  writeFileSync(join(remote, 'etc/boardctrl/boardctrld.env'), 'BOARDCTRL_TOKEN=host-token\n')
  return site
}

function siteBundle(tag: string) {
  const src = mkdtempSync(join(tmpdir(), 'boardlab-site-src-'))
  mkdirSync(join(src, 'sdk/instances'), { recursive: true })
  writeFileSync(join(src, 'sdk/instances/bsp-a.yaml'), `id: bsp-a\n# ${tag}\n`)
  const out = join(mkdtempSync(join(tmpdir(), 'boardlab-site-out-')), 'site.tgz')
  execFileSync('tar', ['-czf', out, '-C', src, '.'])
  return out
}

describe('a host\'s tools', () => {
  it('reads the tools directories a unit names: BOARDCTRL_TOOLS, a tools dir on PATH, and the venv or site beside ExecStart', () => {
    expect(unitToolsDirs(DEPLOY_UNIT)).toEqual(['/opt/bsp-dev-loop/tools'])
    expect(unitToolsDirs(`[Service]
ExecStart=/opt/boardctrl/current/venv/bin/boardctrld --config /etc/boardctrl/site/hosts/lab1.yaml
Environment=PYTHONUNBUFFERED=1
Environment=PATH=/opt/boardctrl/tools:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
Environment=BOARDCTRL_TOOLS=/opt/boardctrl/tools
`)).toEqual(['/opt/boardctrl/tools'])
    expect(unitToolsDirs(`[Service]
ExecStart=/opt/bspd/current/venv/bin/bsp-hostd --config /etc/bsp/site/hosts/lab1.yaml
`)).toEqual(['/opt/bspd/tools'])
  })

  it('detects the deploy layout\'s site and tools dir on the host, and installs the host\'s architecture into both tools dirs with sha256 checked', async () => {
    const host = fakeHost(DEPLOY_UNIT)
    const site = deploySite(host.remote)
    const tools = hostTools()
    const exec = await new Hosts(join(host.base, 'state')).reach({ address: 'lab-1', user: 'root' })
    try {
      expect(await hostSite(exec, '')).toBe('/opt/bsp-dev-loop/site')
      expect(await hostToolsDirs(exec, '')).toEqual(['/opt/bsp-dev-loop/tools', '/opt/boardctrl/tools'])
      // Installed from the host's own architecture (uname -m says riscv64 here) into the detected prefix's tools and
      // boardlab's install tools dir, verified before and after, executable.
      const lines: string[] = []
      const first = await ensureHostTools(exec, '', tools.dir, 'riscv64', '/tmp/boardlab-tools-test', line => lines.push(line))
      expect(first.installed).toEqual(['flasher'])
      expect(lines).toContain('放主机工具：flasher')
      for (const dir of ['/opt/bsp-dev-loop/tools', '/opt/boardctrl/tools']) {
        const installed = join(host.remote, dir, 'flasher')
        expect(readFileSync(installed, 'utf8')).toBe(tools.riscv64('riscv64'))
        expect(statSync(installed).mode & 0o777).toBe(0o755)
      }
      expect(existsSync(join(host.remote, 'opt/boardctrl/tools/amd64')) || existsSync(join(host.remote, 'opt/bsp-dev-loop/tools/amd64'))).toBe(false)
      // Already there and right: nothing is copied again.
      lines.length = 0
      expect((await ensureHostTools(exec, '', tools.dir, 'riscv64', '/tmp/boardlab-tools-test', line => lines.push(line))).installed).toEqual([])
      expect(lines).toEqual([])
      // A file that is not what host-tools.json says is replaced (a half-installed or old tool is repaired).
      writeFileSync(join(host.remote, 'opt/bsp-dev-loop/tools/flasher'), 'old build')
      expect((await ensureHostTools(exec, '', tools.dir, 'riscv64', '/tmp/boardlab-tools-test', () => {})).installed).toEqual(['flasher'])
      expect(readFileSync(join(host.remote, 'opt/bsp-dev-loop/tools/flasher'), 'utf8')).toBe(tools.riscv64('riscv64'))
      // The host's site was detected, not guessed, and the stale /etc/boardctrl/site is not the one read.
      expect(existsSync(join(site, 'hosts/lab1.yaml'))).toBe(true)
    } finally { /* nothing to undo */ }
  })

  it('a site sync repairs a host that lacks the tools, and lands the site where a deploy-installed boardctrld reads it', async () => {
    const host = fakeHost(DEPLOY_UNIT)
    const site = deploySite(host.remote)
    const tools = hostTools()
    const boardctrld = await fakeBoardctrld()
    try {
      const hosts = new Hosts(join(host.base, 'state'))
      const lines: string[] = []
      const url = `boardctrld+ssh://root@lab-1:${boardctrld.port}`
      await syncHost(hosts, url, siteBundle('first'), line => lines.push(line), undefined, undefined, tools.dir)
      expect(lines).toContain('放主机工具：flasher')
      expect(readFileSync(join(host.remote, 'opt/bsp-dev-loop/tools/flasher'), 'utf8')).toBe(tools.riscv64('riscv64'))
      expect(readFileSync(join(site, 'sdk/instances/bsp-a.yaml'), 'utf8')).toContain('first')
      expect(existsSync(join(host.remote, 'etc/boardctrl/site/sdk/instances/bsp-a.yaml'))).toBe(false)
      // Second sync: tools are already right, nothing to install.
      lines.length = 0
      await syncHost(hosts, url, siteBundle('second'), line => lines.push(line), undefined, undefined, tools.dir)
      expect(lines.some(line => line.includes('放主机工具'))).toBe(false)
      expect(readFileSync(join(site, 'sdk/instances/bsp-a.yaml'), 'utf8')).toContain('second')
    } finally { await boardctrld.close() }
  })

  it('boardlab site tools shows what a host is missing and --fix installs it; the module reconciles its hosts at start', async () => {
    const host = fakeHost(DEPLOY_UNIT)
    deploySite(host.remote)
    const tools = hostTools()
    const boardctrld = await fakeBoardctrld()
    try {
      const stateDir = join(host.base, 'state')
      const dbPath = join(stateDir, 'b.sqlite')
      const first = new BoardLab({ db: openDatabase(dbPath), modules: [boardctrl({ stateDir, bin: join(host.bin, 'boardctrl'), hostTools: tools.dir, sdk: { run: async () => 0 } as never })] })
      await first.backends.add('user:alice', 'lab1', 'boardctrl')
      await first.backends.configure('user:alice', 'lab1', { enabled: false, url: `boardctrld+ssh://root@lab-1:${boardctrld.port}` })
      expect(existsSync(join(host.remote, 'opt/bsp-dev-loop/tools/flasher'))).toBe(false)
      // A boardd started again with the module and the host's settings reconciles the host's tools when the module comes up.
      new BoardLab({ db: openDatabase(dbPath), modules: [boardctrl({ stateDir, bin: join(host.bin, 'boardctrl'), hostTools: tools.dir, sdk: { run: async () => 0 } as never })] })
      const installed = join(host.remote, 'opt/bsp-dev-loop/tools/flasher')
      for (let i = 0; i < 100 && !existsSync(installed); i++) await new Promise(resolve => setTimeout(resolve, 20))
      expect(readFileSync(installed, 'utf8')).toBe(tools.riscv64('riscv64'))
      expect(readFileSync(join(host.remote, 'opt/boardctrl/tools/flasher'), 'utf8')).toBe(tools.riscv64('riscv64'))
      // A tool that was removed or is not what host-tools.json says is shown as missing, and --fix puts it back.
      writeFileSync(installed, 'old build')
      const lab = first
      const call = async (method: 'GET' | 'POST', path: string, body: Record<string, unknown> = {}) => {
        const [name, search = ''] = path.split('?')
        const found = lab.api.match(method, name!)
        if (!found) throw new Error(`no ${method} ${path}`)
        return found.endpoint.handle({ query: new URLSearchParams(search), params: found.params, body, caller: { holder: 'user:alice', local: true }, signal: new AbortController().signal, upload: null }) as Promise<any>
      }
      const before = await call('GET', '/api/boardctrl/host-tools?lab=lab1') as { results: Array<Record<string, unknown>> }
      expect(before.results[0]).toMatchObject({ lab: 'lab1', ok: false, arch: 'riscv64', tools: ['flasher'], dirs: ['/opt/bsp-dev-loop/tools', '/opt/boardctrl/tools'] })
      const fixed = await call('POST', '/api/boardctrl/host-tools', { lab: 'lab1' }) as { results: Array<Record<string, unknown>> }
      expect(fixed.results[0]).toMatchObject({ lab: 'lab1', ok: true, installed: ['flasher'] })
      expect(readFileSync(installed, 'utf8')).toBe(tools.riscv64('riscv64'))
      expect((await call('GET', '/api/boardctrl/host-tools') as { results: Array<Record<string, unknown>> }).results[0]).toMatchObject({ lab: 'lab1', ok: true })
      // The reconcile function itself (what the start-up timer runs) is safe to call again: nothing to do.
      const said: string[] = []
      await reconcileHostTools(lab, new Hosts(join(stateDir, 'hosts')), tools.dir, line => said.push(line))
      expect(said).toEqual([])
    } finally { await boardctrld.close() }
  })
})
