/**
 * `nexus-images` autocache: the rule file, version succession and matching, the storage guard, download verification,
 * the host cache upload, the UTC+8 08:00 scheduler, one whole run and the module's API. Nexus, the image bytes and the
 * board host are fakes: the market is an in-memory driver, downloads are a local HTTP server, and the host is a tiny
 * HTTP server answering the artifact routes boardctrld has.
 */
import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from 'boardlab-core/core/db.ts'
import { BoardLab } from 'boardlab-core/core/lab.ts'
import type { Backend } from 'boardlab-core/core/backend.ts'
import { alerts } from '../alerts/index.ts'
import { nexusImages, type NexusImagesApi } from './index.ts'
import { configPath, defaultConfig, DEFAULT_LIMITS, loadConfig, parseConfigYaml, saveConfig, validateConfig } from './autocache-config.ts'
import { compareVersions, folderVersion, matchesImagePattern, parseBaseline, resolveRule, versionParts, type RuleCandidate } from './autocache-rules.ts'
import { entries, find, formatBytes, hold, isHeld, remove, roomFor, settle, tempFile, usage } from './autocache-store.ts'
import { downloadVerified, type DownloadOptions } from './autocache-download.ts'
import { HostReach, hostAddress, selectHosts } from './autocache-host.ts'
import { nextDailyAt, utc8Parts, type AutocacheApi } from './autocache.ts'

const dirs: string[] = []
function dir(): string {
  const made = mkdtempSync(join(tmpdir(), 'boardlab-nexus-autocache-'))
  dirs.push(made)
  return made
}
process.on('exit', () => { for (const made of dirs) rmSync(made, { recursive: true, force: true }) })

const sha = (text: string | Buffer) => createHash('sha256').update(text).digest('hex')
const GiB = 1024 * 1024 * 1024

type FakeEntry = { path: string, name: string, kind: 'folder' | 'image', soc: string | null, size?: number, sha256?: string }

/** A folder tree of one series: each version folder under `root` holds its named files on the given download server. */
function tree(versions: Record<string, string[]>, root = 'k3/version/bianbu', files?: Map<string, string>): Map<string, FakeEntry[]> {
  const folders = new Map<string, FakeEntry[]>()
  const at = (path: string) => { if (!folders.has(path)) folders.set(path, []); return folders.get(path)! }
  const parts = root.split('/')
  for (let i = 1; i <= parts.length; i++) {
    const path = parts.slice(0, i).join('/')
    const parent = parts.slice(0, i - 1).join('/')
    if (!at(parent).some(entry => entry.path === path)) at(parent).push({ path, name: parts[i - 1]!, kind: 'folder', soc: null })
  }
  for (const [folder, names] of Object.entries(versions)) {
    const folderPath = `${root}/${folder}`
    at(root).push({ path: folderPath, name: folder, kind: 'folder', soc: null })
    for (const name of names) {
      const content = Buffer.from(files?.get(name) ?? `content of ${name}`)
      at(folderPath).push({ path: `${folderPath}/${name}`, name, kind: 'image', soc: null, size: content.length, sha256: sha(content) })
    }
  }
  return folders
}

/** The in-memory market driver: folders with sizes and sha256, urls pointing at the fake download server. */
function memoryMarket(folders: () => Map<string, FakeEntry[]>, baseUrl: () => string) {
  return {
    scheme: 'http',
    async list(path: string) { return folders().get(path.replace(/^\/+|\/+$/g, '')) ?? [] },
    async locate(path: string) {
      const item = [...folders().values()].flat().find(entry => entry.path === path)
      if (!item) throw new Error(`no ${path}`)
      return { url: `${baseUrl()}/repository/raw/${path.split('/').map(encodeURIComponent).join('/')}`, name: item.name, sha256: item.sha256 ?? null, size: item.size ?? null }
    },
  }
}

/** A fake board host: the artifact routes boardctrld has. */
function fakeHost(options: { ticket?: boolean, maxBytes?: number, free?: number } = {}) {
  const store = new Map<string, { data: Buffer, name: string }>()
  const tickets = new Map<string, { sha256: string, name: string, path: string }>()
  const state = { ticket: options.ticket ?? true, maxBytes: options.maxBytes ?? 50 * GiB, free: options.free ?? 100 * GiB, statusAsResult: false, calls: [] as string[], received: [] as string[] }
  const staging = join(dir(), 'host-store')
  mkdirSync(staging, { recursive: true })
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? '/', 'http://host')
    state.calls.push(`${request.method} ${url.pathname}`)
    const json = (body: unknown, status = 200) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)) }
    if (url.pathname === '/api/v1/health') return json({ ok: true })
    const needAuth = request.method !== 'GET' && request.method !== 'HEAD' && request.method !== 'OPTIONS'
    if (needAuth && request.headers.authorization !== 'Bearer tok-host') return json({ ok: false, error: { code: 'forbidden', message: 'token 不对' } }, 403)
    if (request.method === 'GET' && url.pathname === '/api/v1/status') {
      const status = { modules: { dut: { title: 'DUT', cache: { path: '/var/lib/bsp/dut/artifacts', used: 0, entries: store.size, held: 0, max_bytes: state.maxBytes, ttl_s: 3600, min_free_bytes: 2 * GiB, free: state.free } } } }
      return json(state.statusAsResult ? { ok: true, result: status } : { ok: true, result: status })
    }
    if (request.method === 'GET' && url.pathname.startsWith('/api/v1/artifacts/')) {
      const key = url.pathname.slice('/api/v1/artifacts/'.length)
      const hit = store.get(key)
      return json({ ok: true, result: { sha256: key, present: !!hit, size: hit?.data.length ?? null, file: hit?.name ?? null } })
    }
    if (request.method === 'POST' && url.pathname === '/api/v1/artifacts/ticket') {
      if (!state.ticket) return json({ ok: false, error: { message: '没有 ticket' } }, 404)
      const id = sha(`${tickets.size + 1}-${Date.now()}-${Math.random()}`).slice(0, 32)
      const name = url.searchParams.get('name') || 'file'
      const path = join(staging, 'incoming', id, name)
      tickets.set(id, { sha256: url.searchParams.get('sha256') ?? '', name, path })
      return json({ ok: true, result: { id, path } })
    }
    if (request.method === 'POST' && url.pathname === '/api/v1/artifacts/adopt') {
      const id = url.searchParams.get('ticket') ?? ''
      const ticket = tickets.get(id)
      if (!ticket || !existsSync(ticket.path)) return json({ ok: false, error: { message: 'the file did not arrive on this host' } }, 400)
      const got = readFileSync(ticket.path)
      if (sha(got) !== ticket.sha256) return json({ ok: false, error: { message: 'does not match its sha256' } }, 400)
      store.set(ticket.sha256, { data: got, name: ticket.name })
      state.received.push(ticket.sha256)
      return json({ ok: true, result: { sha256: ticket.sha256, path: `/var/lib/bsp/dut/artifacts/${ticket.sha256}/${ticket.name}`, size: got.length, stored: true } })
    }
    if (request.method === 'PUT' && url.pathname.startsWith('/api/v1/artifacts/')) {
      const key = url.pathname.slice('/api/v1/artifacts/'.length)
      const chunks: Buffer[] = []
      request.on('data', chunk => chunks.push(chunk))
      request.on('end', () => {
        const data = Buffer.concat(chunks)
        if (!data.length) return json({ ok: false, error: { message: 'refusing an empty file' } }, 400)
        if (sha(data) !== key) return json({ ok: false, error: { message: 'upload does not match its sha256' } }, 400)
        const name = url.searchParams.get('name') || 'file'
        store.set(key, { data, name })
        state.received.push(key)
        json({ ok: true, result: { sha256: key, path: `/var/lib/bsp/dut/artifacts/${key}/${name}`, size: data.length, stored: true } })
      })
      return
    }
    json({ ok: false, error: { message: `no route ${request.method} ${url.pathname}` } }, 404)
  })
  return { server, store, tickets, state }
}

async function listen(server: ReturnType<typeof createServer>): Promise<number> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return (server.address() as AddressInfo).port
}

async function close(server: ReturnType<typeof createServer>): Promise<void> {
  await new Promise<void>(resolve => server.close(() => resolve()))
}

/** A Nexus-like file server for downloads. */
function fakeFiles(files: Map<string, string>) {
  const server = createServer((request, response) => {
    const path = decodeURIComponent(new URL(request.url ?? '/', 'http://dl').pathname)
    const body = files.get(path.replace(/^\/repository\/raw\//, '')) ?? files.get(path.replace(/^\//, ''))
    if (!body) { response.writeHead(404); return void response.end('not found') }
    const data = Buffer.from(body)
    response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': data.length })
    response.end(data)
  })
  return server
}

const RULE_YAML = (market: string, extra = '') => `enabled: true
schedule:
  time: "08:00"
  timezone: "Asia/Shanghai"
limits:
  maxBytes: 1073741824
  minFreeBytes: 0
  keep: 2
rules:
  - id: bianbu-version
    title: Bianbu 4.0.x（K3）
    market: ${market}
    root: k3/version/bianbu
    match: "*/Bianbu-LXQt-UEFI-K3-v4.0.*-*.tar.gz"
    series: "4.0"
    baseline: "4.0.10"
${extra}`

/** The fake boardctrl backend a lab is registered with: one board host, listed through its inventory. */
function boardctrlBackend(hosts: string[]): Backend {
  return {
    kind: 'boardctrl 板卡主机',
    inventory: {
      verify: async () => 'ok',
      devices: async () => hosts.map((host, index) => ({
        name: `k1-${index + 1}`, host, model: null, soc: 'k1', online: false, serialPort: `${host}:a`, serialConnected: true, downloadUsbPath: null, ip: null,
      })),
    },
    relay: { reset: async () => {}, enterDownload: async () => {}, confirm: async () => '' },
    serial: { open: async () => { throw new Error('no console') } },
    download: { stage: async () => '', present: async () => false },
    lease: { take: async () => 'lease-token', give: async () => {} },
  } as unknown as Backend
}

/** A lab with `nexus-images`, a `nexus-test` in-memory market and the given board hosts set up under a boardctrl lab. */
async function bench(name: string, options: {
  versions?: Record<string, string[]>
  files?: Map<string, string>
  now?: () => number
  reach?: ConstructorParameters<typeof HostReach>[0]
  download?: (url: string, dest: string, expect: { sha256: string, size: number }, options: DownloadOptions) => Promise<void>
  hosts?: Array<{ id: string, url: string, password?: string, hosts: string[] }>
  withAlerts?: boolean
  alertsPost?: (url: string, payload: unknown) => Promise<{ ok: boolean, detail: string | null }>
} = {}) {
  const state = dir()
  const folders = tree(options.versions ?? {}, 'k3/version/bianbu', options.files)
  const fileServer = fakeFiles(options.files ?? new Map())
  const filePort = await listen(fileServer)
  const base = (options.now ?? (() => Date.parse('2026-12-21T00:00:00Z')))()
  const lab = new BoardLab({
    db: openDatabase(join(state, `${name}.sqlite`)), stateDir: state, now: options.now ?? (() => base),
    modules: [
      ...(options.withAlerts ? [alerts({ post: options.alertsPost ?? (async () => ({ ok: true, detail: 'HTTP 200' })) })] : []),
      nexusImages({ autocache: { manualTimer: true, reach: options.reach, download: options.download } }),
    ],
  })
  lab.markets.offer({ kind: 'memory', title: 'Memory', about: 'test market', create: () => memoryMarket(() => folders, () => `http://127.0.0.1:${filePort}`) })
  lab.markets.configure('nexus-test', { kind: 'memory', title: 'Nexus test', config: {}, source: 'test' })
  for (const item of options.hosts ?? []) {
    lab.backends.register(item.id, boardctrlBackend(item.hosts), { kind: 'boardctrl' })
    lab.kernel.settings(`lab.${item.id}`).set('url', item.url)
    lab.kernel.settings(`lab.${item.id}`).set('password', item.password ?? 'tok-host')
    lab.kernel.settings(`lab.${item.id}`).set('enabled', '1')
    await lab.backends.sync(item.id)
  }
  const api = lab.module<NexusImagesApi>('nexus-images').autocache
  return { lab, api, state, folders, fileServer, filePort, base, stop: async () => { await close(fileServer) } }
}

describe('the rule file', () => {
  it('is off by default, has the Bianbu 4.0.x rule matching the example path, and writes nothing until saved', () => {
    const state = dir()
    const loaded = loadConfig(state)
    expect(loaded.problem).toBeNull()
    expect(loaded.config.enabled).toBe(false)
    expect(loaded.config.schedule).toEqual({ time: '08:00', timezone: 'Asia/Shanghai' })
    expect(loaded.config.limits).toEqual(DEFAULT_LIMITS)
    const rule = loaded.config.rules[0]!
    expect(rule.id).toBe('bianbu-version')
    expect(rule.root).toBe('k3/version/bianbu')
    expect(rule.series).toBe('4.0')
    expect(rule.baseline).toBe('4.0.10')
    expect(matchesImagePattern(rule.match, 'k3/version/bianbu/v4.0.10/Bianbu-LXQt-UEFI-K3-v4.0.10-20261219144621.tar.gz')).toBe(true)
    expect(matchesImagePattern(rule.match, 'k3/version/bianbu/v4.0.11/Bianbu-LXQt-UEFI-K3-v4.0.11-20261220144621.tar.gz')).toBe(true)
    expect(matchesImagePattern(rule.match, 'k3/version/bianbu/v4.0.10/Bianbu-Headless-K3-v4.0.10-20261219.tar.gz')).toBe(false)
    expect(existsSync(configPath(state))).toBe(false)
  })

  it('validates a hand-edited file, names what is wrong, and never overwrites a broken file', () => {
    expect(() => parseConfigYaml('enabled: yes')).toThrow(/true 或 false/)
    expect(() => parseConfigYaml('rules:\n  - id: a\n    market: nexus\n    match: "re:("\n')).toThrow(/正则/)
    expect(() => parseConfigYaml('rules:\n  - id: a\n    market: nexus\n')).toThrow(/match/)
    expect(() => parseConfigYaml('schedule:\n  time: "8:00"')).toThrow(/HH:MM/)
    expect(() => parseConfigYaml('schedule:\n  timezone: "Europe/Berlin"')).toThrow(/UTC\+8/)
    expect(() => parseConfigYaml('limits:\n  maxBytes: 0')).toThrow(/maxBytes/)
    expect(() => parseConfigYaml('limits:\n  keep: 0')).toThrow(/keep/)
    expect(() => parseConfigYaml('rules:\n  - id: a\n    market: nexus\n    root: x\n    match: "*"\n  - id: a\n    market: nexus\n    root: y\n    match: "*"')).toThrow(/重复/)
    expect(matchesImagePattern('re:^k3/version/bianbu/v4\\.0\\.\\d+/Bianbu-.*\\.tar\\.gz$', 'k3/version/bianbu/v4.0.11/Bianbu-x.tar.gz')).toBe(true)
    expect(matchesImagePattern('re:^k3/version/bianbu/v4\\.0\\.\\d+/Bianbu-.*\\.tar\\.gz$', 'k3/version/bianbu/v4.0.11/Other.tar.gz')).toBe(false)
    const state = dir()
    saveConfig(state, validateConfig({ enabled: false, rules: [{ id: 'r', market: 'nexus', root: 'a/b', match: '*.tar.gz' }] }))
    expect(loadConfig(state).config.rules[0]).toMatchObject({ id: 'r', root: 'a/b' })
    writeFileSync(configPath(state), 'enabled: nope\n')
    const broken = loadConfig(state)
    expect(broken.problem).toMatch(/true 或 false/)
    expect(broken.config.enabled).toBe(false)
    expect(readFileSync(configPath(state), 'utf8')).toBe('enabled: nope\n')
  })
})

describe('version succession and matching', () => {
  it('reads versions and baselines', () => {
    expect(versionParts('v4.0.10')).toEqual([4, 0, 10])
    expect(versionParts('4.0.10')).toEqual([4, 0, 10])
    expect(versionParts('/x/v4.0.10/file.tar.gz')).toEqual([4, 0, 10])
    expect(versionParts('not-a-version')).toBeNull()
    expect(folderVersion('v4.0.10')).toEqual([4, 0, 10])
    expect(folderVersion('V4.0.10')).toEqual([4, 0, 10])
    expect(folderVersion('latest')).toBeNull()
    expect(parseBaseline('v4.0.10')).toBe('4.0.10')
    expect(compareVersions([4, 0, 10], [4, 0, 9])).toBeGreaterThan(0)
    expect(compareVersions([4, 0, 10], [4, 0, 10, 0])).toBe(0)
  })

  it('picks the next version after the baseline, and reports no update when the baseline is the newest', async () => {
    const files = new Map([
      ['Bianbu-LXQt-UEFI-K3-v4.0.9-20261210.tar.gz', 'v4.0.9'],
      ['Bianbu-LXQt-UEFI-K3-v4.0.10-20261219144621.tar.gz', 'v4.0.10'],
      ['Bianbu-LXQt-UEFI-K3-v4.0.11-20261220144621.tar.gz', 'v4.0.11'],
      ['Bianbu-LXQt-UEFI-K3-v4.1.0-20261220.tar.gz', 'v4.1.0'],
      ['Bianbu-LXQt-UEFI-K3-v5.0.1-20261220.tar.gz', 'v5.0.1'],
    ])
    const versions = {
      'v4.0.9': ['Bianbu-LXQt-UEFI-K3-v4.0.9-20261210.tar.gz'],
      'v4.0.10': ['Bianbu-LXQt-UEFI-K3-v4.0.10-20261219144621.tar.gz'],
      'v4.0.11': ['Bianbu-LXQt-UEFI-K3-v4.0.11-20261220144621.tar.gz'],
      'v4.1.0': ['Bianbu-LXQt-UEFI-K3-v4.1.0-20261220.tar.gz'],
      'v5.0.1': ['Bianbu-LXQt-UEFI-K3-v5.0.1-20261220.tar.gz'],
    }
    const b = await bench('succession', { versions, files })
    try {
      const rule = { ...defaultConfig().rules[0]!, market: 'nexus-test' }
      const next = await resolveRule(b.lab, rule, '4.0.10')
      expect(next.update).toBe(true)
      expect(next.candidate?.version).toBe('4.0.11')
      expect(next.candidate?.path).toBe('k3/version/bianbu/v4.0.11/Bianbu-LXQt-UEFI-K3-v4.0.11-20261220144621.tar.gz')
      expect(next.candidate?.sha256).toBe(sha('v4.0.11'))
      expect(next.candidate?.size).toBe(Buffer.byteLength('v4.0.11'))
      const none = await resolveRule(b.lab, rule, '4.0.11')
      expect(none.update).toBe(false)
      expect(none.candidate).toBeNull()
      expect(none.reason).toMatch(/没有比当前基线/)
      expect((await resolveRule(b.lab, rule, null)).candidate?.version).toBe('4.0.11')
      // Without a series the baseline's own line is the series; with neither, every numeric version is considered,
      // and the highest one (5.0.1) has no image matching the rule's pattern, so it is reported rather than skipped.
      expect((await resolveRule(b.lab, { ...rule, series: undefined }, '4.0.10')).candidate?.version).toBe('4.0.11')
      await expect(resolveRule(b.lab, { ...rule, series: undefined }, null)).rejects.toThrow(/v5\.0\.1 里没有匹配规则/)
    } finally { await b.stop() }
  })

  it('reports an empty version folder, several matches, duplicate folders and missing checksum/size as errors', async () => {
    const empty = await bench('empty', { versions: { 'v4.0.11': ['other.tar.gz'] } })
    try { await expect(resolveRule(empty.lab, { ...defaultConfig().rules[0]!, market: 'nexus-test' }, '4.0.10')).rejects.toThrow(/没有匹配规则/) }
    finally { await empty.stop() }

    const twice = await bench('twice', { versions: { 'v4.0.11': ['Bianbu-LXQt-UEFI-K3-v4.0.11-a.tar.gz', 'Bianbu-LXQt-UEFI-K3-v4.0.11-b.tar.gz'] } })
    try { await expect(resolveRule(twice.lab, { ...defaultConfig().rules[0]!, market: 'nexus-test' }, '4.0.10')).rejects.toThrow(/匹配到 2 个镜像/) }
    finally { await twice.stop() }

    const duplicate = await bench('duplicate', { versions: { 'v4.0.11': ['Bianbu-LXQt-UEFI-K3-v4.0.11-a.tar.gz'] } })
    try {
      const root = duplicate.folders.get('k3/version/bianbu')!
      root.push({ path: 'k3/version/bianbu/V4.0.11', name: 'V4.0.11', kind: 'folder', soc: null })
      await expect(resolveRule(duplicate.lab, { ...defaultConfig().rules[0]!, market: 'nexus-test' }, '4.0.10')).rejects.toThrow(/两个同版本目录/)
    } finally { await duplicate.stop() }

    const noSha = await bench('nosha', { versions: { 'v4.0.11': ['Bianbu-LXQt-UEFI-K3-v4.0.11-a.tar.gz'] } })
    try {
      for (const list of noSha.folders.values()) for (const entry of list) if (entry.kind === 'image') entry.sha256 = ''
      await expect(resolveRule(noSha.lab, { ...defaultConfig().rules[0]!, market: 'nexus-test' }, '4.0.10')).rejects.toThrow(/没有 sha256/)
    } finally { await noSha.stop() }

    const noMarket = await bench('nomarket')
    try { await expect(resolveRule(noMarket.lab, { ...defaultConfig().rules[0]!, market: 'missing' }, '4.0.10')).rejects.toThrow(/没有配置/) }
    finally { await noMarket.stop() }
  })
})

describe('the storage guard', () => {
  function seed(state: string, name: string, size: number, at: string, rule = 'r1', sha256 = sha(`${name}-${at}`)) {
    const temp = tempFile(state, name)
    writeFileSync(temp, Buffer.alloc(size, 1))
    return settle(state, { ruleId: rule, sha256, name, tempPath: temp, size, version: '1.0', pathInMarket: `m/${name}` })
  }

  it('keeps the newest `keep` entries of a rule and removes the oldest used first', () => {
    const state = dir()
    const a = seed(state, 'a.tar.gz', 100, '2026-12-01')
    const b = seed(state, 'b.tar.gz', 100, '2026-12-02')
    const c = seed(state, 'c.tar.gz', 100, '2026-12-03')
    // Pin last-use times: a newest, then c, then b (the oldest, dropped first).
    const indexFile = join(state, 'nexus-images/autocache/cache/index.json')
    const index = JSON.parse(readFileSync(indexFile, 'utf8')) as { entries: Array<{ name: string, usedAt: string, cachedAt: string }> }
    for (const entry of index.entries) {
      const at = entry.name.startsWith('a') ? '2026-12-04T00:00:00Z' : entry.name.startsWith('c') ? '2026-12-03T00:00:00Z' : '2026-12-01T00:00:00Z'
      entry.usedAt = at
      entry.cachedAt = at
    }
    writeFileSync(indexFile, JSON.stringify(index))
    const limits = { maxBytes: 10_000, minFreeBytes: 0, keep: 2 }
    const room = roomFor(state, limits, { ruleId: 'r1', sha256: sha('d'), bytes: 100 })
    // keep=2 counts the incoming package as one of the rule's two, so only the newest existing entry (a) is kept.
    expect(room.removed.map(entry => entry.name).sort()).toEqual(['b.tar.gz', 'c.tar.gz'])
    expect(entries(state).map(entry => entry.name).sort()).toEqual(['a.tar.gz'])
    expect(room.usage.entries).toBe(1)
  })

  it('clears across rules to stay under maxBytes, skips held files, and refuses when no room can be made', () => {
    const state = dir()
    const old = seed(state, 'old.tar.gz', 400, '2026-12-01', 'r1')
    const held = seed(state, 'held.tar.gz', 400, '2026-12-02', 'r1')
    seed(state, 'new.tar.gz', 100, '2026-12-03', 'r2')
    const release = hold(held.path)
    expect(isHeld(held.path)).toBe(true)
    try {
      // Max 700: need 100 more; old (400) can go, held (400) is skipped even though it is older than new.
      const room = roomFor(state, { maxBytes: 700, minFreeBytes: 0, keep: 5 }, { ruleId: 'r2', sha256: sha('incoming'), bytes: 100 })
      expect(room.removed.map(entry => entry.path)).toEqual([old.path])
      expect(entries(state).some(entry => entry.path === held.path)).toBe(true)
      // Too big for the cap at all: refused before touching anything.
      expect(() => roomFor(state, { maxBytes: 50, minFreeBytes: 0, keep: 5 }, { ruleId: 'r2', sha256: sha('huge'), bytes: 100 })).toThrow(/比自动缓存上限/)
    } finally { release() }
    // After the hold, everything can go, but a single image larger than all of it still cannot fit if a held file is pinned.
    const pinned = hold(entries(state)[0]!.path)
    try {
      expect(() => roomFor(state, { maxBytes: 200, minFreeBytes: 0, keep: 5 }, { ruleId: 'r3', sha256: sha('more'), bytes: 150 })).toThrow(/放不下/)
    } finally { pinned() }
    // Disk floor: a minFreeBytes above the real free space refuses.
    const huge = Number.MAX_SAFE_INTEGER
    expect(() => roomFor(state, { maxBytes: 10_000, minFreeBytes: huge, keep: 5 }, { ruleId: 'r4', sha256: sha('floor'), bytes: 100 })).toThrow(/磁盘余量不够/)
    // Removing an entry takes it off disk and out of the index.
    const first = entries(state)[0]!
    remove(state, first)
    expect(entries(state).some(entry => entry.path === first.path)).toBe(false)
  })

  it('reads and cleans the cache and formats sizes', () => {
    const state = dir()
    const one = seed(state, 'one.tar.gz', 10, '2026-12-01')
    expect(find(state, 'r1', one.sha256)?.name).toBe('one.tar.gz')
    const u = usage(state, { maxBytes: 100, minFreeBytes: 0, keep: 2 })
    expect(u).toMatchObject({ used: 10, entries: 1, maxBytes: 100, keep: 2 })
    expect(u.free).toBeGreaterThan(0)
    expect(formatBytes(1024 * 1024 * 1024)).toBe('1.0 GiB')
    expect(entries(state)).toHaveLength(1)
  })
})

describe('download verification', () => {
  const expectOf = (data: Buffer) => ({ sha256: sha(data), size: data.length })

  it('downloads, follows a redirect, reports progress and checks sha256 and size', async () => {
    const data = Buffer.from('firmware bytes')
    const server = fakeFiles(new Map([['a.tar.gz', data.toString()], ['real', data.toString()]]))
    const port = await listen(server)
    const redirect = createServer((request, response) => {
      if (request.url === '/go') { response.writeHead(302, { location: `http://127.0.0.1:${port}/real` }); return void response.end() }
      response.writeHead(404); response.end()
    })
    const rport = await listen(redirect)
    try {
      const dest = join(dir(), 'out.tar.gz')
      const progress: number[] = []
      await downloadVerified(`http://127.0.0.1:${rport}/go`, dest, expectOf(data), { onProgress: received => progress.push(received) })
      expect(readFileSync(dest).equals(data)).toBe(true)
      expect(progress.at(-1)).toBe(data.length)
    } finally { await close(server); await close(redirect) }
  })

  it('rejects a wrong sha256, a wrong size, a short body and an HTTP error, leaving no partial file', async () => {
    const data = Buffer.from('the real package')
    const server = createServer((request, response) => {
      if (request.url === '/wrong-hash') { const other = Buffer.alloc(data.length, 'x'); response.writeHead(200, { 'content-length': other.length }); return void response.end(other) }
      if (request.url === '/wrong-length') { const longer = Buffer.concat([data, Buffer.from('12345')]); response.writeHead(200, { 'content-length': longer.length }); return void response.end(longer) }
      if (request.url === '/short') { response.writeHead(200); response.end(data.subarray(0, 4)); return }
      response.writeHead(500); response.end('boom')
    })
    const port = await listen(server)
    try {
      const dirPath = dir()
      const dest = join(dirPath, 'x.tar.gz')
      await expect(downloadVerified(`http://127.0.0.1:${port}/wrong-hash`, dest, expectOf(data))).rejects.toThrow(/sha256 对不上/)
      expect(existsSync(dest)).toBe(false)
      await expect(downloadVerified(`http://127.0.0.1:${port}/wrong-length`, dest, expectOf(data))).rejects.toThrow(/下载前检查失败/)
      expect(existsSync(dest)).toBe(false)
      await expect(downloadVerified(`http://127.0.0.1:${port}/short`, dest, expectOf(data))).rejects.toThrow(/下载大小对不上/)
      expect(existsSync(dest)).toBe(false)
      await expect(downloadVerified(`http://127.0.0.1:${port}/err`, dest, expectOf(data))).rejects.toThrow(/答了 500/)
      expect(existsSync(dest)).toBe(false)
      // A cancelled download leaves nothing behind.
      const controller = new AbortController()
      controller.abort()
      await expect(downloadVerified(`http://127.0.0.1:${port}/wrong-hash`, dest, expectOf(data), { signal: controller.signal })).rejects.toThrow()
      expect(existsSync(dest)).toBe(false)
    } finally { await close(server) }
  })

  it('refuses oversize bodies before keeping them', async () => {
    const data = Buffer.from('longer than the announced size')
    const request = async () => ({ status: 200, headers: {}, stream: (async function* () { yield data })() })
    const dest = join(dir(), 'over.tar.gz')
    await expect(downloadVerified('http://dl.test/pkg.tar.gz', dest, { sha256: sha(Buffer.from('x')), size: 4 }, { request })).rejects.toThrow(/超过了预期大小/)
    expect(existsSync(dest)).toBe(false)
  })
})

describe('host upload', () => {
  it('parses the boardctrld lab addresses', () => {
    expect(hostAddress('boardctrld+http://127.0.0.1:8765')).toEqual({ kind: 'http', host: '127.0.0.1', port: 8765 })
    expect(hostAddress('boardctrld+ssh://root@lab.example:9000')).toEqual({ kind: 'ssh', target: 'root@lab.example', user: 'root', address: 'lab.example', port: 9000 })
    expect(hostAddress('bspd+ssh://lab.example')).toMatchObject({ kind: 'ssh', port: 8765 })
    expect(() => hostAddress('http://nexus.test')).toThrow(/boardctrl 实验室地址不对/)
    expect(() => hostAddress('')).toThrow(/boardctrld/)
  })

  it('uploads through a ticket (copy then adopt) and confirms the sha256 is on the host', async () => {
    const host = fakeHost({ ticket: true })
    const port = await listen(host.server)
    try {
      const local = join(dir(), 'pkg.tar.gz')
      const data = Buffer.from('package by ticket')
      writeFileSync(local, data)
      const reach = new HostReach({
        copy: async (file, _target, remotePath) => {
          mkdirSync(join(remotePath, '..'), { recursive: true })
          writeFileSync(remotePath, readFileSync(file))
        },
      })
      const labUrl = `boardctrld+http://127.0.0.1:${port}`
      expect(await reach.has('h', labUrl, 'tok-host', sha(data))).toEqual({ present: false, size: null })
      const cache = await reach.cache('h', labUrl, 'tok-host')
      expect(cache).toMatchObject({ max_bytes: 50 * GiB, min_free_bytes: 2 * GiB })
      await reach.put('h', labUrl, 'tok-host', local, 'pkg.tar.gz', sha(data))
      expect(host.store.has(sha(data))).toBe(true)
      expect(host.state.calls).toContain('POST /api/v1/artifacts/adopt')
      expect(await reach.has('h', labUrl, 'tok-host', sha(data))).toEqual({ present: true, size: data.length })
      reach.closeAll()
    } finally { await close(host.server) }
  })

  it('falls back to a streamed PUT when the host has no upload tickets, and needs the lab token', async () => {
    const host = fakeHost({ ticket: false })
    const port = await listen(host.server)
    try {
      const local = join(dir(), 'pkg.tar.gz')
      const data = Buffer.from('package by put')
      writeFileSync(local, data)
      const reach = new HostReach()
      const labUrl = `boardctrld+http://127.0.0.1:${port}`
      await expect(reach.put('h', labUrl, 'wrong-token', local, 'pkg.tar.gz', sha(data))).rejects.toThrow(/token 不对/)
      await reach.put('h', labUrl, 'tok-host', local, 'pkg.tar.gz', sha(data))
      expect(host.store.get(sha(data))?.data.equals(data)).toBe(true)
      expect(host.state.calls).toContain(`PUT /api/v1/artifacts/${sha(data)}`)
    } finally { await close(host.server) }
  })

  it('picks the enabled boardctrl labs and their hosts, respects a rule\'s hosts, and reports a missing named host', async () => {
    const host = fakeHost()
    const port = await listen(host.server)
    try {
      const b = await bench('select', { hosts: [{ id: 'lab1', url: `boardctrld+http://127.0.0.1:${port}`, hosts: ['h1', 'h2'] }] })
      const reach = new HostReach()
      const targets = await selectHosts(b.lab, reach, { id: 'r' }, sha('x'))
      expect(targets.map(target => `${target.lab}/${target.host}`)).toEqual(['lab1/h1', 'lab1/h2'])
      expect(targets.every(target => !target.error && target.exists === false)).toBe(true)
      expect((await selectHosts(b.lab, reach, { id: 'r', hosts: ['h2'] }, sha('x'))).map(target => target.host)).toEqual(['h2'])
      expect((await selectHosts(b.lab, reach, { id: 'r', hosts: ['lab1'] }, sha('x'))).map(target => target.host)).toEqual(['h1', 'h2'])
      await expect(selectHosts(b.lab, reach, { id: 'r', hosts: ['nope'] }, sha('x'))).rejects.toThrow(/不在任何启用的 boardctrl 实验室/)
      await b.stop()
    } finally { await close(host.server) }
  })
})

describe('the UTC+8 schedule and a whole run', () => {
  it('is 08:00 Asia/Shanghai, not the host timezone', () => {
    expect(utc8Parts(Date.parse('2026-12-20T23:59:00Z'))).toMatchObject({ date: '2026-12-21', minutes: 7 * 60 + 59 })
    expect(utc8Parts(Date.parse('2026-12-21T00:00:00Z'))).toMatchObject({ date: '2026-12-21', minutes: 480 })
    expect(new Date(nextDailyAt(Date.parse('2026-12-20T23:00:00Z'), { time: '08:00', timezone: 'Asia/Shanghai' })).toISOString()).toBe('2026-12-21T00:00:00.000Z')
    expect(new Date(nextDailyAt(Date.parse('2026-12-21T00:00:00Z'), { time: '08:00', timezone: 'Asia/Shanghai' })).toISOString()).toBe('2026-12-22T00:00:00.000Z')
  })

  it('runs once after 08:00 UTC+8 when enabled, catches up at restart, and does nothing while off', async () => {
    let clock = Date.parse('2026-12-21T00:00:00Z')
    const files = new Map([
      ['Bianbu-LXQt-UEFI-K3-v4.0.10-20261219.tar.gz', 'v10'],
      ['Bianbu-LXQt-UEFI-K3-v4.0.11-20261220.tar.gz', 'v11'],
      ['slot.tar.gz', 'slot-package-bytes'],
    ])
    // Two packages with the same bytes would share sha; use distinct download files per path via the file server naming.
    const host = fakeHost()
    const hostPort = await listen(host.server)
    const downloads = new Map<string, Buffer>()
    const fileServer = createServer((request, response) => {
      const path = decodeURIComponent(new URL(request.url ?? '/', 'http://dl').pathname).replace(/^\/repository\/raw\//, '')
      const name = path.split('/').at(-1)!
      const body = downloads.get(name)
      if (!body) { response.writeHead(404); return void response.end() }
      response.writeHead(200, { 'content-length': body.length }); response.end(body)
    })
    const filePort = await listen(fileServer)
    const image11 = Buffer.from('bianbu 4.0.11 package')
    downloads.set('Bianbu-LXQt-UEFI-K3-v4.0.11-20261220.tar.gz', image11)
    const variants = tree({ 'v4.0.10': ['Bianbu-LXQt-UEFI-K3-v4.0.10-20261219.tar.gz'], 'v4.0.11': ['Bianbu-LXQt-UEFI-K3-v4.0.11-20261220.tar.gz'] }, 'k3/version/bianbu')
    for (const list of variants.values()) for (const entry of list) if (entry.kind === 'image') { entry.size = image11.length; entry.sha256 = sha(image11) }
    const state = dir()
    try {
      const lab = new BoardLab({
        db: openDatabase(join(state, 'tick.sqlite')), stateDir: state, now: () => clock,
        modules: [nexusImages({ autocache: { manualTimer: true, reach: { copy: async (file, _target, remotePath) => { mkdirSync(join(remotePath, '..'), { recursive: true }); writeFileSync(remotePath, readFileSync(file)) } } } })],
      })
      lab.markets.offer({ kind: 'memory', title: 'Memory', about: 'test', create: () => memoryMarket(() => variants, () => `http://127.0.0.1:${filePort}`) })
      lab.markets.configure('nexus-test', { kind: 'memory', title: 'Nexus', config: {}, source: 'test' })
      lab.backends.register('lab1', boardctrlBackend(['h1']), { kind: 'boardctrl' })
      lab.kernel.settings('lab.lab1').set('url', `boardctrld+http://127.0.0.1:${hostPort}`)
      lab.kernel.settings('lab.lab1').set('password', 'tok-host')
      lab.kernel.settings('lab.lab1').set('enabled', '1')
      await lab.backends.sync('lab1')
      const api = lab.module<NexusImagesApi>('nexus-images').autocache
      api.setYaml('user:dana', RULE_YAML('nexus-test', ''))

      // Off (default): a tick after 08:00 does nothing, and turning on is refused? No: enabling is why the switch exists.
      api.setEnabled('user:dana', false)
      await api.tick(Date.parse('2026-12-21T00:00:00Z'))
      expect(api.state().lastCheckDate).toBeNull()
      expect(api.state().cache.entries).toBe(0)
      api.setEnabled('user:dana', true)

      // Before 08:00 UTC+8 (07:59 local): no check.
      await api.tick(Date.parse('2026-12-20T23:59:00Z'))
      expect(api.state().lastCheckDate).toBeNull()
      // At 08:00 UTC+8: one check, caches 4.0.11 on the host, advances the baseline, and records the date.
      await api.tick(Date.parse('2026-12-21T00:00:00Z'))
      const after = api.state()
      expect(after.lastCheckDate).toBe('2026-12-21')
      expect(after.rules[0]!.baseline).toBe('4.0.11')
      expect(after.rules[0]!.state.lastStatus).toBe('cached')
      expect(after.rules[0]!.state.lastCachedVersion).toBe('4.0.11')
      expect(after.cache.entries).toBe(1)
      expect(host.store.get(sha(image11))?.data.equals(image11)).toBe(true)
      const cachedPath = entries(state)[0]!.path
      expect(existsSync(cachedPath)).toBe(true)
      // A second tick the same UTC+8 day does nothing, even if the market has another version.
      variants.get('k3/version/bianbu')!.push({ path: 'k3/version/bianbu/v4.0.12', name: 'v4.0.12', kind: 'folder', soc: null })
      variants.set('k3/version/bianbu/v4.0.12', [{ path: 'k3/version/bianbu/v4.0.12/Bianbu-LXQt-UEFI-K3-v4.0.12-20261221.tar.gz', name: 'Bianbu-LXQt-UEFI-K3-v4.0.12-20261221.tar.gz', kind: 'image', soc: null, size: image11.length, sha256: sha(image11) }])
      await api.tick(Date.parse('2026-12-21T01:00:00Z'))
      expect(api.state().rules[0]!.baseline).toBe('4.0.11')

      // "Restart" (a new lab on the same state dir): the persisted baseline and last date are read back; a new UTC+8 day
      // after 08:00 catches up, sees nothing newer once 4.0.12 is gone, and records 'no-update'.
      variants.get('k3/version/bianbu')!.splice(variants.get('k3/version/bianbu')!.findIndex(entry => entry.name === 'v4.0.12'), 1)
      const restarted = new BoardLab({ db: openDatabase(join(state, 'tick.sqlite')), stateDir: state, now: () => Date.parse('2026-12-22T00:05:00Z'), modules: [nexusImages({ autocache: { manualTimer: true } })] })
      restarted.markets.offer({ kind: 'memory', title: 'Memory', about: 'test', create: () => memoryMarket(() => variants, () => `http://127.0.0.1:${filePort}`) })
      restarted.markets.configure('nexus-test', { kind: 'memory', title: 'Nexus', config: {}, source: 'test' })
      const api2 = restarted.module<NexusImagesApi>('nexus-images').autocache
      expect(api2.state().rules[0]!.baseline).toBe('4.0.11')
      await api2.tick(Date.parse('2026-12-22T00:05:00Z'))
      expect(api2.state().lastCheckDate).toBe('2026-12-22')
      expect(api2.state().rules[0]!.state.lastStatus).toBe('no-update')
      expect(restarted.has('nexus-images')).toBe(true)
    } finally { await close(host.server); await close(fileServer) }
  })

  it('previews with dry run, reports a host failure without advancing the baseline, and alerts when loaded', async () => {
    const downloads = new Map<string, Buffer>()
    const image11 = Buffer.from('bianbu 4.0.11 bytes')
    downloads.set('Bianbu-LXQt-UEFI-K3-v4.0.11-20261220.tar.gz', image11)
    const fileServer = createServer((request, response) => {
      const name = decodeURIComponent(new URL(request.url ?? '/', 'http://dl').pathname).split('/').at(-1)!
      const body = downloads.get(name)
      if (!body) { response.writeHead(404); return void response.end() }
      response.writeHead(200, { 'content-length': body.length }); response.end(body)
    })
    const filePort = await listen(fileServer)
    const goodHost = fakeHost()
    const goodPort = await listen(goodHost.server)
    const variants = tree({ 'v4.0.10': ['Bianbu-LXQt-UEFI-K3-v4.0.10-20261219.tar.gz'], 'v4.0.11': ['Bianbu-LXQt-UEFI-K3-v4.0.11-20261220.tar.gz'] })
    for (const list of variants.values()) for (const entry of list) if (entry.kind === 'image') { entry.size = image11.length; entry.sha256 = sha(image11) }
    const state = dir()
    let failHost = false
    const sent: unknown[] = []
    try {
      const lab = new BoardLab({
        db: openDatabase(join(state, 'fail.sqlite')), stateDir: state, now: () => Date.parse('2026-12-21T00:00:00Z'),
        modules: [alerts({ post: async (_url, payload) => { sent.push(payload); return { ok: true, detail: 'HTTP 200' } } }), nexusImages({
          autocache: {
            manualTimer: true,
            reach: {
              copy: async (file, _target, remotePath) => {
                if (failHost) throw new Error('scp 网络断了')
                mkdirSync(join(remotePath, '..'), { recursive: true }); writeFileSync(remotePath, readFileSync(file))
              },
            },
          },
        })],
      })
      lab.markets.offer({ kind: 'memory', title: 'Memory', about: 'test', create: () => memoryMarket(() => variants, () => `http://127.0.0.1:${filePort}`) })
      lab.markets.configure('nexus-test', { kind: 'memory', title: 'Nexus', config: {}, source: 'test' })
      lab.backends.register('lab1', boardctrlBackend(['h1']), { kind: 'boardctrl' })
      lab.kernel.settings('lab.lab1').set('url', `boardctrld+http://127.0.0.1:${goodPort}`)
      lab.kernel.settings('lab.lab1').set('password', 'tok-host')
      lab.kernel.settings('lab.lab1').set('enabled', '1')
      await lab.backends.sync('lab1')
      const api = lab.module<NexusImagesApi>('nexus-images').autocache
      api.setYaml('user:dana', RULE_YAML('nexus-test', ''))
      // Rule URL: the highest matching image right now, as a URL for scripts.
      const found = await api.getUrl('bianbu-version')
      expect(found.url).toContain('/repository/raw/k3/version/bianbu/v4.0.11/Bianbu-LXQt-UEFI-K3-v4.0.11-20261220.tar.gz')
      expect(found.version).toBe('4.0.11')
      expect(found.baseline).toBe('4.0.10')
      const preview = await api.preview('bianbu-version', { refresh: true })
      expect(preview).toMatchObject({ update: true, baseline: '4.0.10', candidate: { version: '4.0.11', sha256: sha(image11), size: image11.length } })
      // Dry run: says what would happen, touches neither cache nor baseline.
      const dry = await api.run({ dryRun: true })
      expect(dry.ok).toBe(true)
      expect(dry.results[0]).toMatchObject({ ok: true, update: true, dryRun: true, version: '4.0.11' })
      expect(api.state().cache.entries).toBe(0)
      expect(api.state().rules[0]!.baseline).toBe('4.0.10')

      // A host failure keeps the baseline at 4.0.10, records the error, and raises an alert when the bus is loaded.
      await callEndpoint(lab, 'POST', '/api/alerts/channels', { id: 'lab', kind: 'feishu', url: 'https://open.feishu.cn/open-apis/bot/v2/hook/fail-test' })
      failHost = true
      const failed = await api.run({ trigger: 'api', actor: 'user:dana' })
      expect(failed.ok).toBe(false)
      expect(failed.results[0]!.hosts?.[0]).toMatchObject({ lab: 'lab1', host: 'h1', ok: false, message: expect.stringMatching(/scp 网络断了/) })
      expect(api.state().rules[0]!.baseline).toBe('4.0.10')
      expect(api.state().rules[0]!.state.lastStatus).toBe('error')
      expect(sent.length).toBeGreaterThan(0)
      // The local cache has the verified package, so the next try does not download it again; with the host fixed, it
      // uploads, confirms and advances the baseline.
      expect(api.state().cache.entries).toBe(1)
      failHost = false
      const ok = await api.run({ trigger: 'api', actor: 'user:dana' })
      expect(ok.ok).toBe(true)
      expect(ok.results[0]).toMatchObject({ ok: true, update: true, version: '4.0.11', hosts: [{ lab: 'lab1', host: 'h1', ok: true }] })
      expect(api.state().rules[0]!.baseline).toBe('4.0.11')
      expect(goodHost.store.has(sha(image11))).toBe(true)
    } finally { await close(fileServer); await close(goodHost.server) }
  })
})

/** Call a boardd API endpoint in-process, as the tests of a module do. */
async function callEndpoint(lab: BoardLab, method: 'GET' | 'POST', path: string, body: Record<string, unknown> = {}, holder = 'user:dana'): Promise<any> {
  const url = new URL(path, 'http://boardd')
  const found = lab.api.match(method, url.pathname)
  if (!found) throw new Error(`no ${method} ${url.pathname}`)
  return found.endpoint.handle({ query: url.searchParams, params: found.params, body, caller: { holder, local: true }, signal: new AbortController().signal } as never)
}

describe('a broken rule file and the API', () => {
  it('reports a broken file, does not overwrite it, and refuses to switch it on until fixed', async () => {
    const b = await bench('broken')
    try {
      // Write a broken file by hand into the lab's state directory: the module reads it as a problem.
      const cfgPath = b.api.state().configPath
      mkdirSync(join(cfgPath, '..'), { recursive: true })
      writeFileSync(cfgPath, 'enabled: true\nrules:\n  - id: bad\n')
      const snapshot = readFileSync(cfgPath, 'utf8')
      const current = b.api.state()
      expect(current.problem).toMatch(/market/)
      expect(current.enabled).toBe(false)
      expect(() => b.api.setEnabled('user:dana', true)).toThrow(/规则文件有问题/)
      const run = await b.api.run({ trigger: 'schedule' })
      expect(run.ok).toBe(false)
      expect(run.message).toMatch(/规则文件有问题/)
      // The broken file is untouched, and saving a valid one fixes it.
      expect(readFileSync(cfgPath, 'utf8')).toBe(snapshot)
      const fixed = b.api.setYaml('user:dana', RULE_YAML('nexus-test').replace('enabled: true', 'enabled: false'))
      expect(fixed.problem).toBeNull()
      expect(fixed.enabled).toBe(false)
      expect(() => b.api.setYaml('user:dana', 'enabled: nope')).toThrow(/true 或 false/)
    } finally { await b.stop() }
  })

  it('exposes the endpoints: state, config, switch, rule url/preview, cache list and remove', async () => {
    const files = new Map([['Bianbu-LXQt-UEFI-K3-v4.0.11-20261220.tar.gz', 'api image bytes']])
    const b = await bench('api', { versions: { 'v4.0.10': ['Bianbu-LXQt-UEFI-K3-v4.0.10-20261219.tar.gz'], 'v4.0.11': ['Bianbu-LXQt-UEFI-K3-v4.0.11-20261220.tar.gz'] }, files })
    try {
      const initial = await callEndpoint(b.lab, 'GET', '/api/nexus-images/autocache')
      expect(initial.enabled).toBe(false)
      expect(initial.rules[0]).toMatchObject({ id: 'bianbu-version', baseline: '4.0.10' })
      expect(initial.problem).toBeNull()
      const saved = await callEndpoint(b.lab, 'POST', '/api/nexus-images/autocache/config', { yaml: RULE_YAML('nexus-test') })
      expect(saved.enabled).toBe(true)
      const enabled = await callEndpoint(b.lab, 'POST', '/api/nexus-images/autocache/enabled', { enabled: false })
      expect(enabled.enabled).toBe(false)
      const url = await callEndpoint(b.lab, 'GET', '/api/nexus-images/autocache/rules/bianbu-version/url?refresh=1')
      expect(url.url).toMatch(/v4\.0\.11/)
      expect(url.sha256).toBe(sha('api image bytes'))
      const preview = await callEndpoint(b.lab, 'GET', '/api/nexus-images/autocache/rules/bianbu-version?refresh=1')
      expect(preview).toMatchObject({ ruleId: 'bianbu-version', update: true, candidate: { version: '4.0.11' } })
      // The run endpoint is an event stream: lines, then an exit.
      const found = b.lab.api.match('POST', '/api/nexus-images/autocache/run')!
      const reply = await found.endpoint.handle({ query: new URLSearchParams(), params: found.params, body: { dryRun: true }, caller: { holder: 'user:dana', local: true }, signal: new AbortController().signal } as never) as { start: (emit: (event: string, data: any) => void, end: () => void, signal: AbortSignal) => Promise<void> }
      const events: Array<[string, any]> = []
      await new Promise<void>(resolve => { void reply.start((event, data) => events.push([event, data]), resolve, new AbortController().signal) })
      expect(events.find(([event]) => event === 'exit')?.[1]).toMatchObject({ ok: true, result: { dryRun: true, results: [{ update: true, version: '4.0.11' }] } })
      const cache = await callEndpoint(b.lab, 'GET', '/api/nexus-images/autocache/cache')
      expect(cache.entries).toEqual([])
      await expect(callEndpoint(b.lab, 'POST', '/api/nexus-images/autocache/cache/remove', { rule: 'x', sha256: 'bad' })).rejects.toThrow(/64 位 sha256/)
    } finally { await b.stop() }
  })

  it('never caches when no boardctrl host is set up, and reports it as a failure', async () => {
    const files = new Map([['Bianbu-LXQt-UEFI-K3-v4.0.11-20261220.tar.gz', 'image bytes']])
    const b = await bench('nohost', { versions: { 'v4.0.11': ['Bianbu-LXQt-UEFI-K3-v4.0.11-20261220.tar.gz'] }, files })
    try {
      b.api.setYaml('user:dana', RULE_YAML('nexus-test'))
      const result = await b.api.run({ trigger: 'manual' })
      expect(result.ok).toBe(false)
      expect(result.results[0]!.error).toMatch(/没有启用的 boardctrl 实验室/)
      expect(b.api.state().rules[0]!.baseline).toBe('4.0.10')
      expect(b.api.state().cache.entries).toBe(0)
    } finally { await b.stop() }
  })
})
