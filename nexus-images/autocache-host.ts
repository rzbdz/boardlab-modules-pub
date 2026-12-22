/**
 * Reaching board hosts for `nexus-images` autocache: which enabled boardctrl labs and hosts an image goes to, whether
 * a host already has the file, whether it has room for it, and getting the bytes there.
 *
 * A host keeps flash packages in its artifact cache by sha256 — the same store `flashpkg.fetch` looks in before it
 * downloads a URL — so a cache hit is that sha256 being present there. boardctrld listens on its loopback port; over
 * ssh this opens a tunnel per lab (as the boardctrl module's panel does) and sends the lab's token. Bytes go through
 * the host's scp upload ticket when it has one (never through an HTTP body), else a streamed PUT. Nothing here deletes
 * host entries: the host's own cache policy does that.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { createReadStream, statSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { createServer } from 'node:net'
import { BoardError, type BoardLab } from 'boardlab'

/** What a board host's status reports of its artifact cache. */
export interface HostCache { path: string, used: number, entries: number, held: number, max_bytes: number, ttl_s: number, min_free_bytes: number, free: number | null }

/** One enabled boardctrl host a rule's image can be cached on. */
export interface HostTarget {
  lab: string
  host: string
  url: string
  token: string
  exists: boolean
  error: string | null
  cache: HostCache | null
}

interface Tunnel { port: number, child: ChildProcess | null, ready: Promise<void>, used: number }

const REMOTE_SAFE = /^[A-Za-z0-9_./-]+$/
const freePort = () => new Promise<number>((resolve, reject) => {
  const server = createServer()
  server.once('error', reject)
  server.listen(0, '127.0.0.1', () => { const { port } = server.address() as { port: number }; server.close(() => resolve(port)) })
})

/** `boardctrld+ssh://user@host:port`, `boardctrld+http://127.0.0.1:port` (and an older `bspd+…`). */
export function hostAddress(url: string): { kind: 'http', host: string, port: number } | { kind: 'ssh', target: string, user: string | null, address: string, port: number } {
  const match = /^(?:boardctrld|bspd)\+(http|ssh):\/\/(?:([^@/]+)@)?([^:/]+)(?::(\d+))?\/?$/.exec(url ?? '')
  if (!match) throw new BoardError('invalid', `boardctrl 实验室地址不对（${url || '空'}）：自动缓存只支持直连一台 boardctrld 的地址（boardctrld+ssh://[user@]host:port 或 boardctrld+http://127.0.0.1:port）`)
  const [, scheme, user, host, port] = match
  if (!/^[A-Za-z0-9._-]+$/.test(host!) || (user && !/^[A-Za-z0-9._-]+$/.test(user))) throw new BoardError('invalid', `boardctrld 地址不合法：${url}`)
  return scheme === 'http' ? { kind: 'http', host: host!, port: Number(port ?? 8765) }
    : { kind: 'ssh', target: `${user ? `${user}@` : ''}${host}`, user: user ?? null, address: host!, port: Number(port ?? 8765) }
}

/** Connection options for a host: boardd's own ssh key, an ssh binary, and a scp runner a test can stand in for. */
export interface HostReachOptions {
  sshKey?: string | null
  ssh?: string
  scp?: string
  /** scp a local file to `target:path`; the real one spawns scp with boardd's key. */
  copy?: (local: string, target: string, remotePath: string, remotePort: number, user: string | null, timeoutMs: number) => Promise<void>
}

/** A host's HTTP API through a local port: the host's loopback directly, or an ssh tunnel. */
export class HostReach {
  private readonly tunnels = new Map<string, Tunnel>()

  private readonly options: HostReachOptions

  constructor(options: HostReachOptions = {}) { this.options = options }

  closeAll() {
    for (const [, tunnel] of this.tunnels) { try { tunnel.child?.kill() } catch {} }
    this.tunnels.clear()
  }

  /** Where the lab's boardctrld answers from this machine: `host` and `port` for a request. */
  private async local(lab: string, url: string): Promise<{ host: string, port: number }> {
    const target = hostAddress(url)
    if (target.kind === 'http') {
      if (!['127.0.0.1', 'localhost'].includes(target.host)) throw new BoardError('invalid', 'boardctrld 只在它自己机器的回环地址上听')
      return { host: '127.0.0.1', port: target.port }
    }
    let tunnel = this.tunnels.get(lab)
    if (!tunnel || !tunnel.child || tunnel.child.exitCode !== null) {
      const port = await freePort()
      const args = ['-N', '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=15', '-o', 'StrictHostKeyChecking=accept-new',
        ...(this.options.sshKey ? ['-i', this.options.sshKey, '-o', 'IdentitiesOnly=yes'] : []), '-L', `127.0.0.1:${port}:127.0.0.1:${target.port}`, target.target]
      const child = spawn(this.options.ssh ?? 'ssh', args, { stdio: ['ignore', 'ignore', 'pipe'] })
      let stderr = ''
      child.stderr?.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-400) })
      const ready = new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 15_000
        const poll = () => {
          if (child.exitCode !== null) return reject(new Error(`连不上 ${target.target}：${stderr.trim() || `ssh 退出 ${child.exitCode}`}`))
          const probe = httpRequest({ host: '127.0.0.1', port, path: '/api/v1/health', timeout: 2000 }, response => { response.resume(); resolve() })
          probe.on('error', () => { if (Date.now() > deadline) { child.kill(); reject(new Error(`${target.target} 的 boardctrld 没有应答`)) } else setTimeout(poll, 300) })
          probe.end()
        }
        poll()
      })
      tunnel = { port, child, ready, used: Date.now() }
      this.tunnels.set(lab, tunnel)
      child.on('exit', () => { if (this.tunnels.get(lab) === tunnel) this.tunnels.delete(lab) })
      void ready.catch(() => { if (this.tunnels.get(lab) === tunnel) this.tunnels.delete(lab) })
    }
    tunnel.used = Date.now()
    await tunnel.ready
    return { host: '127.0.0.1', port: tunnel.port }
  }

  /** A JSON request to the host; answers `{ok, result}` or throws with the host's own error. */
  private async json<T>(lab: string, url: string, token: string, method: 'GET' | 'POST', path: string, signal?: AbortSignal): Promise<T> {
    const { host, port } = await this.local(lab, url)
    const headers: Record<string, string | number> = { accept: 'application/json' }
    if (token) headers.authorization = `Bearer ${token}`
    if (method === 'POST') { headers['content-type'] = 'application/json'; headers['content-length'] = '0' }
    return new Promise<T>((resolve, reject) => {
      const outgoing = httpRequest({ host, port, method, path, headers, timeout: 30_000 }, response => {
        const chunks: Buffer[] = []
        response.on('data', chunk => chunks.push(chunk))
        response.on('error', reject)
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let parsed: { ok?: boolean, result?: T, error?: { message?: string } } = {}
          try { parsed = JSON.parse(text) } catch {}
          if (parsed.ok === true) return resolve(parsed.result as T)
          reject(new Error(parsed.error?.message ?? `boardctrld 答了 ${response.statusCode}：${text.slice(0, 120)}`))
        })
      })
      outgoing.on('timeout', () => outgoing.destroy(new Error('boardctrld 30 秒没有答')))
      outgoing.on('error', reject)
      signal?.addEventListener('abort', () => outgoing.destroy(), { once: true })
      outgoing.end()
    })
  }

  /** Whether the host's artifact cache has this sha256, and its size. */
  async has(lab: string, url: string, token: string, sha256: string, signal?: AbortSignal): Promise<{ present: boolean, size: number | null }> {
    const result = await this.json<{ present?: boolean, size?: number | null }>(lab, url, token, 'GET', `/api/v1/artifacts/${encodeURIComponent(sha256)}`, signal)
    return { present: result.present === true, size: typeof result.size === 'number' ? result.size : null }
  }

  /** The host's artifact cache usage, or null when the host is too old to report it. */
  async cache(lab: string, url: string, token: string, signal?: AbortSignal): Promise<HostCache | null> {
    // boardctrld answers `/api/v1/status` as `{ok, result: {modules: {dut: {cache}}}}` (the tool envelope); an older
    // host and a fake may answer the status object at the top level.
    const status = await this.json<{ modules?: { dut?: { cache?: HostCache | null } }, result?: { modules?: { dut?: { cache?: HostCache | null } } } }>(lab, url, token, 'GET', '/api/v1/status', signal)
    return status.modules?.dut?.cache ?? status.result?.modules?.dut?.cache ?? null
  }

  /** Copy a local file to a host over scp (or local cp for an http lab on this machine). */
  private async copy(file: string, target: { kind: 'http', host: string, port: number } | { kind: 'ssh', target: string, user: string | null, address: string, port: number }, remotePath: string, timeoutMs: number): Promise<void> {
    if (this.options.copy) {
      const sshTarget = target.kind === 'ssh' ? target.target : 'local'
      await this.options.copy(file, sshTarget, remotePath, target.port, target.kind === 'ssh' ? target.user : null, timeoutMs)
      return
    }
    if (target.kind === 'http') {
      await new Promise<void>((resolve, reject) => {
        const child = spawn('cp', [file, remotePath], { stdio: ['ignore', 'ignore', 'pipe'] })
        let stderr = ''
        child.stderr.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-400) })
        child.on('error', reject)
        child.on('close', code => code === 0 ? resolve() : reject(new Error(`复制到主机失败：${stderr.trim() || `退出码 ${code}`}`)))
      })
      return
    }
    const args = ['-q', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new', ...(this.options.sshKey ? ['-i', this.options.sshKey, '-o', 'IdentitiesOnly=yes'] : []), file, `${target.target}:${remotePath}`]
    await new Promise<void>((resolve, reject) => {
      const child = spawn(this.options.scp ?? 'scp', args, { stdio: ['ignore', 'ignore', 'pipe'] })
      let stderr = ''
      const timer = setTimeout(() => { try { child.kill('SIGTERM') } catch {} ; reject(new Error('scp 超时')) }, timeoutMs)
      child.stderr.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-400) })
      child.on('error', error => { clearTimeout(timer); reject(error) })
      child.on('close', code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(`scp 到主机失败：${stderr.trim() || `退出码 ${code}`}`)) })
    })
  }

  /**
   * Put a local file in the host's artifact cache under `sha256`. The host's scp upload ticket is used when it has one
   * (scp to the ticket path, then adopt), else a streamed PUT. Answers the host's stored result.
   */
  async put(lab: string, url: string, token: string, file: string, name: string, sha256: string, signal?: AbortSignal): Promise<{ stored?: boolean, size?: number }> {
    const size = statSync(file).size
    const timeoutMs = Math.max(120_000, Math.ceil(size / (1 << 20)) * 3000)
    const query = `sha256=${encodeURIComponent(sha256)}&name=${encodeURIComponent(name)}`
    const target = hostAddress(url)
    let ticket: { id?: string, path?: string } | null = null
    try { ticket = await this.json<{ id?: string, path?: string }>(lab, url, token, 'POST', `/api/v1/artifacts/ticket?${query}`, signal) }
    catch { ticket = null }
    if (ticket?.id && ticket.path && REMOTE_SAFE.test(ticket.path) && ticket.path.startsWith('/')) {
      await this.copy(file, target, ticket.path, timeoutMs)
      return this.json<{ stored?: boolean, size?: number }>(lab, url, token, 'POST', `/api/v1/artifacts/adopt?ticket=${encodeURIComponent(ticket.id)}&${query}`, signal)
    }
    // Streamed PUT fallback (an older boardctrld without upload tickets, or a lab on this machine): through the local port.
    const { host, port } = await this.local(lab, url)
    return new Promise((resolve, reject) => {
      const headers: Record<string, string | number> = { accept: 'application/json', 'content-type': 'application/octet-stream', 'content-length': size }
      if (token) headers.authorization = `Bearer ${token}`
      const outgoing = httpRequest({ host, port, method: 'PUT', path: `/api/v1/artifacts/${encodeURIComponent(sha256)}?name=${encodeURIComponent(name)}`, headers, timeout: timeoutMs }, response => {
        const chunks: Buffer[] = []
        response.on('data', chunk => chunks.push(chunk))
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let parsed: { ok?: boolean, result?: { stored?: boolean, size?: number }, error?: { message?: string } } = {}
          try { parsed = JSON.parse(text) } catch {}
          if (parsed.ok === true) resolve(parsed.result ?? {})
          else reject(new Error(parsed.error?.message ?? `boardctrld 答了 ${response.statusCode}：${text.slice(0, 120)}`))
        })
      })
      outgoing.on('timeout', () => outgoing.destroy(new Error(`上传 ${name} 超时`)))
      outgoing.on('error', reject)
      signal?.addEventListener('abort', () => outgoing.destroy(), { once: true })
      const source = createReadStream(file)
      source.on('error', error => { outgoing.destroy(); reject(error) })
      source.pipe(outgoing)
    })
  }
}

/**
 * The enabled boardctrl labs' hosts that a rule's image goes to: every host of every enabled boardctrl lab when the
 * rule names none, or the named labs/hosts. A named host that no lab reaches is an error, never silently skipped.
 */
export async function selectHosts(
  lab: Pick<BoardLab, 'backends'>, reach: HostReach, rule: { id: string, hosts?: string[] }, sha256: string, signal?: AbortSignal,
): Promise<HostTarget[]> {
  const settings = lab.backends.labSettings().filter(item => item.addedAs === 'boardctrl' && item.enabled)
  const labs = settings.map(item => {
    try {
      const config = lab.backends.config(item.id)
      return { id: item.id, url: config.url, token: config.password, hosts: item.hosts.length ? item.hosts : [item.id] }
    } catch (error) { return { id: item.id, url: '', token: '', hosts: item.hosts.length ? item.hosts : [item.id], error: (error as Error).message } }
  })
  // A named lab means all its hosts; a named host means only that host.
  let chosen = labs.map(item => ({ ...item, hosts: item.hosts }))
  if (rule.hosts?.length) {
    const wanted = new Set(rule.hosts)
    const seen = new Set(labs.flatMap(item => [item.id, ...item.hosts]))
    const missing = rule.hosts.filter(name => !seen.has(name))
    if (missing.length) throw new Error(`规则 ${rule.id} 的 hosts 里这些不在任何启用的 boardctrl 实验室里：${missing.join('、')}`)
    chosen = labs.flatMap(item => {
      if (wanted.has(item.id)) return [item]
      const hosts = item.hosts.filter(host => wanted.has(host))
      return hosts.length ? [{ ...item, hosts }] : []
    })
  }
  if (!chosen.length) throw new Error(rule.hosts?.length ? `规则 ${rule.id} 点名的 hosts 没有启用的 boardctrl 实验室` : '没有启用的 boardctrl 实验室：规则不知道该缓存在哪台主机上')
  const out: HostTarget[] = []
  for (const selected of chosen) {
    for (const host of selected.hosts) {
      const target: HostTarget = { lab: selected.id, host, url: selected.url, token: selected.token, exists: false, error: null, cache: null }
      if ('error' in selected && selected.error) { target.error = selected.error; out.push(target); continue }
      try { hostAddress(selected.url) } catch (error) { target.error = (error as Error).message; out.push(target); continue }
      try {
        const found = await reach.has(selected.id, selected.url, selected.token, sha256, signal)
        target.exists = found.present
        target.cache = await reach.cache(selected.id, selected.url, selected.token, signal)
      } catch (error) { target.error = (error as Error).message }
      out.push(target)
    }
  }
  return out
}
