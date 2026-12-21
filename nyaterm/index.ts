/**
 * The `nyaterm` backend: boards whose console is a nyaterm serial port.
 *
 * nyaterm is a desktop terminal manager that can share its serial ports over HTTP
 * (`Serial Ports` panel → **Share serial ports**). This module turns that share into a
 * boardlab backend: each board is a serial port, its console is the port's stream, and
 * typing reaches the same device a person at the nyaterm window is looking at — one
 * owner of the hardware, two readers.
 *
 * A person does not write the wiring by hand: the module offers a discovery method that
 * lists the ports the bridge shares, and the page asks for a port and a board name. What
 * was registered that way is kept with the module (`ctx.stateDir`), one record per lab,
 * and each later listing shows it. A boardd can hold more than one nyaterm lab — one per
 * nyaterm desktop, `lab add <name> --kind nyaterm` — and each keeps its own records and
 * its own ports: core puts the lab's id in front of the slot, so the labs' ports stay
 * apart as `<lab1>/nyaterm/<port>` and `<lab2>/nyaterm/<port>`. Every port
 * is a board whether or not a person named it: a port with no record is listed under its
 * own name in nyaterm (its alias, else the hardware name), and renaming it there makes its
 * first record — a serial port is a board that reads and types, it just cannot be reset,
 * put in a download mode or flashed.
 *
 * A console-only lab: nothing resets a board, puts it in a download mode or flashes it,
 * so `relay` and `download` refuse in words and the page offers no such button.
 *
 * The wire is the console-service API a console lab is documented with, plus nyaterm's
 * presence extension: a remote reader says who it is, so the nyaterm desktop can warn its
 * own user that someone else is typing on this port. Any console service that speaks the
 * documented API works with this module; the presence extension is only what nyaterm adds.
 *
 * Requests go through `node:http`, not `fetch`: boardd must run on every Node a boardd
 * runs on, and some builds (the riscv64 one on an X60 host, for one) fail inside the
 * built-in fetch's WASM response parser on ordinary headers like `Date`, while the plain
 * HTTP client is fine. A backend that owns no HTTP runtime runs everywhere its boardd does.
 */
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import { readFileSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { BoardError, BOOT_MARKS, bootStartLine, findBootLines, readLog, type Backend, type BootMark, type ConsoleSession, type LabConfig, type LabDevice, type LogQuery, type LogRange, type DiscoveryMethod, type Module, type PluginContext } from 'boardlab'

/** One port nyaterm shares (`GET /v1/ports`). */
interface SharedPort {
  id: string
  device: string
  baud: number
  state: 'open' | 'closed' | 'error'
  alias?: string | null
  /** `vid:pid`, for a person. */
  usb?: string | null
  /** The adapter's stable identity across a replug (`vid:pid:serial`); what a
   *  board is bound to, so a port that re-enumerates under another name is the
   *  same board. Absent on a bridge that does not report it. */
  uid?: string | null
  detail?: string | null
  note?: string | null
}

/** A port a person registered: this board's console is on this port. */
interface Binding { name: string, port: string, model?: string | null, soc?: string | null, uid?: string | null }

/** How this module reaches one nyaterm: the address and token from the lab's settings. */
interface NyaTerm { url: string, token: string | null }

/** What was registered on one lab, as it is kept on disk. */
interface Bonds { bindings: Binding[] }

/** The presence label a boardlab request carries, so nyaterm can show who is remote; a service without presence ignores it. */
const PRESENCE_HEADER = 'x-nyaterm-presence'
/**
 * How often a console re-announces itself. The bridge forgets a presence entry after 30 s,
 * so ten is well inside that; a service with no presence endpoint answers 404 and the
 * heartbeat costs one request per ten seconds.
 */
const PRESENCE_HEARTBEAT_MS = 10_000

/** The boot marks a nyaterm board's SoC adds: its boot ROM's mask (the core adds the common stage banners). */
function bootMarksForSoc(soc: string | null | undefined): BootMark[] {
  const name = (soc ?? '').trim().toLowerCase()
  if (name === 'k3' || /^k3[_-]/.test(name)) return [{ id: 'rom', title: 'Boot ROM', pattern: 'sys: 0x10001200', flags: '', stage: 0, tone: 'rom' }]
  if (name === 'k1' || /^k1[_-]/.test(name)) return [{ id: 'rom', title: 'Boot ROM', pattern: 'sys: 0x1200\\b', flags: '', stage: 0, tone: 'rom' }]
  return []
}

const nyatermOf = (config: LabConfig): NyaTerm => {
  if (!config.url) throw new BoardError('invalid', '没有填 nyaterm 的串口桥地址：在设置里填 http://主机:端口')
  return { url: config.url.replace(/\/+$/, ''), token: config.password || null }
}

/** Boardlab's holder, as the nyaterm window shows it (`boardlab: alice`). */
const presenceOf = (config: LabConfig): string => `boardlab${config.username ? `: ${config.username}` : ''}`

const headers = (nyaterm: NyaTerm, extra: Record<string, string> = {}): Record<string, string> => ({
  accept: 'application/json',
  ...(nyaterm.token ? { authorization: `Bearer ${nyaterm.token}` } : {}),
  ...extra,
})

/**
 * One HTTP request through `node:http`, its body collected as text. `fetch` is not used on
 * purpose (see the module comment): the plain client is what every boardd's Node runs
 * correctly.
 */
function request(nyaterm: NyaTerm, method: string, path: string, init: { body?: string, headers?: Record<string, string>, signal?: AbortSignal } = {}): Promise<{ status: number, body: string, stream?: IncomingMessage }> {
  return new Promise((resolve, reject) => {
    const target = new URL(`${nyaterm.url}${path}`)
    const req = httpRequest({
      hostname: target.hostname,
      port: target.port || 80,
      path: `${target.pathname}${target.search}`,
      method,
      headers: headers(nyaterm, { ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}), ...init.headers }),
      signal: init.signal,
    }, response => {
      if (init.signal?.aborted) { response.destroy(); return }
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => chunks.push(chunk))
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
      response.on('error', reject)
    })
    req.on('error', error => reject((error as NodeJS.ErrnoException).code === 'ABORT_ERR' ? error : new BoardError('hardware', `连不上 nyaterm 串口桥 ${nyaterm.url}：${error.message}`)))
    if (init.body !== undefined) req.write(init.body)
    req.end()
  })
}

/** A request whose answer is JSON; a non-2xx answer is a hardware error carrying the bridge's own message. */
async function json<T>(nyaterm: NyaTerm, method: string, path: string, body?: unknown): Promise<T> {
  const answer = await request(nyaterm, method, path, body === undefined ? {} : { body: JSON.stringify(body) })
  if (answer.status < 200 || answer.status >= 300) {
    let detail = answer.body
    try { detail = (JSON.parse(answer.body) as { error?: string }).error ?? answer.body } catch { /* not JSON: as it is */ }
    throw new BoardError('hardware', `nyaterm 串口桥 ${path}：${detail || `HTTP ${answer.status}`}`)
  }
  try { return JSON.parse(answer.body) as T } catch { throw new BoardError('hardware', `nyaterm 串口桥 ${path} 的回答不是 JSON`) }
}

/** The port a board's console is on: the board's record, a device that is itself a port id, or what an empty slot named. */
function portOf(bindings: Binding[], device: string, hinted: string | null): string {
  const binding = bindings.find(item => item.name === device || item.port === device)
  if (binding) return binding.port
  if (hinted) return hinted
  if (device.startsWith('/dev/') || /^[A-Za-z]+:\/\//.test(device) || /^COM\d+$/i.test(device) || device.startsWith('\\\\.\\')) return device
  throw new BoardError('invalid', `${device} 不是登记过的串口：在页面上「发现板子」里把它登记一下`)
}

/**
 * Whether an adapter's `uid` names one device, not a model: `vid:pid:serial` with
 * a serial number does; `vid:pid:product` (two identical adapters report the same)
 * does not. The bridge sends `port:<name>` for a device with no USB identity.
 */
function uniqueIdentity(uid: string): boolean {
  const parts = uid.split(':')
  return parts.length >= 3 && parts[0] !== 'port'
}

/**
 * A boardlab-safe name for a port (`/dev/ttyUSB0` → `ttyUSB0`, `COM17` → `COM17`): a
 * name is `[A-Za-z0-9_.-]`, so a path's separators go and any other run becomes `-`.
 */
function slotName(port: string): string {
  const tail = port.split(/[\\/]/).filter(Boolean).at(-1) ?? port
  const slug = tail.replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '')
  return slug || 'port'
}

/** The encoded port segment of a URL (`/dev/ttyUSB0` travels as one segment). */
const encodePort = (port: string): string => encodeURIComponent(port)

type Frame =
  | { t: 'hello', port: string, device?: string, baud?: number, stamp?: string }
  | { t: 'history', lines: string[] }
  | { t: 'o', d: string }
  | { t: 'lost', reason?: string }
  | { t: 'error', message?: string }

/**
 * One console: `GET /v1/ports/<port>/console`, newline-delimited JSON, read with `node:http`.
 * The hello is waited for before the session is handed back, so a port that cannot open is
 * a thrown error rather than a session that never speaks. `history: false` opens the same
 * stream without the backlog.
 */
async function openConsole(nyaterm: NyaTerm, port: string, name: string, label: string, history: boolean): Promise<ConsoleSession> {
  const controller = new AbortController()
  const outputs = new Set<(data: Buffer) => void>()
  const closes = new Set<(reason: string) => void>()
  let hello: ConsoleSession['hello'] | null = null
  let backlog: string[] = []
  let closed = false
  const end = (reason: string) => {
    if (closed) return
    closed = true
    if (heartbeat) clearInterval(heartbeat)
    heartbeat = null
    for (const fn of closes) fn(reason)
    controller.abort()
  }

  let settle: { resolve: () => void, reject: (error: Error) => void } | null = null
  const opened = new Promise<void>((resolve, reject) => { settle = { resolve, reject } })

  // The bridge forgets a presence entry that stops speaking (30 s), and a console stream is
  // one request: with no heartbeat a person who only watches would fade from the nyaterm
  // window while still reading. Announce again while it is open.
  let heartbeat: ReturnType<typeof setInterval> | null = null
  const announce = () => {
    void request(nyaterm, 'PUT', `/v1/ports/${encodePort(port)}/presence`, {
      // One entry per name, `typing` false while it only reads — a heartbeat must not turn a watcher into a writer.
      body: '{}', headers: { [PRESENCE_HEADER]: label },
    }).catch(() => {})
  }

  const handle = (line: string) => {
    let frame: Frame
    try { frame = JSON.parse(line) as Frame } catch { return }
    if (frame.t === 'hello') {
      hello = {
        alias: frame.device ?? name,
        device: frame.device ?? name,
        baud: frame.baud ?? 0,
        transport: 'nyaterm',
        ...(frame.stamp ? { stamp: frame.stamp } : {}),
      }
      settle?.resolve()
    } else if (frame.t === 'history') {
      backlog = frame.lines ?? []
    } else if (frame.t === 'o') {
      const data = Buffer.from(frame.d, 'base64')
      for (const fn of outputs) fn(data)
    } else if (frame.t === 'lost') {
      end(`${name} 的串口断了${frame.reason ? `：${frame.reason}` : ''}`)
    } else if (frame.t === 'error') {
      end(`${name} 的串口桥出错${frame.message ? `：${frame.message}` : ''}`)
    }
  }

  const target = new URL(`${nyaterm.url}/v1/ports/${encodePort(port)}/console${history ? '?history=1' : ''}`)
  const req = httpRequest({
    hostname: target.hostname,
    port: target.port || 80,
    path: `${target.pathname}${target.search}`,
    method: 'GET',
    headers: headers(nyaterm, { accept: 'application/x-ndjson', [PRESENCE_HEADER]: label }),
    signal: controller.signal,
  }, response => {
    if ((response.statusCode ?? 0) < 200 || (response.statusCode ?? 0) >= 300) {
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => chunks.push(chunk))
      response.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8')
        let detail = body
        try { detail = (JSON.parse(body) as { error?: string }).error ?? body } catch { /* as it is */ }
        end(`打不开 ${name} 的串口：${detail || `HTTP ${response.statusCode}`}`)
      })
      return
    }
    let pending = ''
    response.setEncoding('utf8')
    response.on('data', (chunk: string) => {
      pending += chunk
      const lines = pending.split('\n')
      pending = lines.pop() ?? ''
      for (const line of lines) if (line.trim()) handle(line)
    })
    response.on('end', () => { if (!closed) end(`${name} 的串口连接关了`) })
    response.on('error', error => {
      if ((error as NodeJS.ErrnoException).code !== 'ABORT_ERR') end(`${name} 的串口连接断了：${error.message}`)
    })
  })
  req.on('error', error => {
    // Our own close aborts the stream; anything else is the connection gone.
    if ((error as NodeJS.ErrnoException).code !== 'ABORT_ERR') end(`打不开 ${name} 的串口：${error.message}`)
  })
  req.end()

  // The stream closing before a hello is an open failure, not a session.
  closes.add(reason => { if (!hello) settle?.reject(new BoardError('hardware', reason)) })
  await opened
  heartbeat = setInterval(announce, PRESENCE_HEARTBEAT_MS)
  ;(heartbeat as { unref?: () => void }).unref?.()

  return {
    get hello() { return hello ?? { alias: name, device: name, baud: 0, transport: 'nyaterm' } },
    get history() { return backlog },
    send(data: string | Uint8Array) {
      const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data)
      if (!bytes.length) return
      // Input is its own request; a port that has gone takes the keystroke with it and the console's close says so.
      void request(nyaterm, 'POST', `/v1/ports/${encodePort(port)}/input`, {
        body: JSON.stringify({ t: 'i', d: bytes.toString('base64') }), headers: { [PRESENCE_HEADER]: label },
      }).catch(() => {})
    },
    onOutput: listener => { outputs.add(listener); return () => outputs.delete(listener) },
    onClose: listener => { closes.add(listener); if (closed) listener(`${name} 的串口连接关了`) },
    close: () => { controller.abort() },
  }
}

/**
 * What a lab's page has registered, kept in the module's own state: one JSON file per lab
 * (the lab's id, made a file name), written whole and moved into place so a crash never
 * leaves half a record.
 */
class Registry {
  private readonly dirty = new Map<string, Bonds>()
  private readonly dir: string | null
  constructor(dir: string | null) { this.dir = dir }
  private file(lab: string): string | null {
    return this.dir ? join(this.dir, `${lab.replace(/[^A-Za-z0-9_.-]+/g, '-')}.json`) : null
  }
  load(lab: string): Bonds {
    const cached = this.dirty.get(lab)
    if (cached) return cached
    const file = this.file(lab)
    let bonds: Bonds = { bindings: [] }
    if (file) {
      try { bonds = JSON.parse(readFileSync(file, 'utf8')) as Bonds } catch { /* none yet, or unreadable: start empty */ }
      if (!Array.isArray(bonds.bindings)) bonds = { bindings: [] }
    }
    this.dirty.set(lab, bonds)
    return bonds
  }
  save(lab: string, bonds: Bonds): void {
    this.dirty.set(lab, bonds)
    const file = this.file(lab)
    if (!file) return
    mkdirSync(dirname(file), { recursive: true })
    const temp = `${file}.new`
    writeFileSync(temp, JSON.stringify(bonds, null, 2))
    renameSync(temp, file)
  }
  /** Register one port under a name, replacing an earlier record with either name or port. */
  bind(lab: string, binding: Binding): void {
    const bonds = this.load(lab)
    const rest = bonds.bindings.filter(item => item.name !== binding.name && item.port !== binding.port)
    this.save(lab, { bindings: [...rest, binding] })
  }
  /** A board renamed here: its record follows, and the bridge's alias is updated by the rename itself. */
  rename(lab: string, from: string, to: string): void {
    const bonds = this.load(lab)
    const found = bonds.bindings.find(item => item.name === from)
    if (!found) return
    this.save(lab, { bindings: bonds.bindings.map(item => item === found ? { ...item, name: to } : item) })
  }
  /** A board forgotten here (its registry removed it): the record goes too. */
  forget(lab: string, device: string): void {
    const bonds = this.load(lab)
    this.save(lab, { bindings: bonds.bindings.filter(item => item.name !== device && item.port !== device) })
  }
}

/** A bridge's optional log answer as a `LogRange`; an older bridge has no `/logs` endpoint (404) and falls back to
 *  the console's bounded history. */
function logParams(query: LogQuery): URLSearchParams {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries({ since: query.since, until: query.until, grep: query.grep, limit: query.limit, maxHits: query.maxHits, at: query.at, before: query.before, after: query.after, fromLine: query.fromLine, boot: query.boot, maxMarks: query.maxMarks })) {
    if (value !== undefined && value !== null && value !== '') params.set(key, String(value))
  }
  if (query.regex) params.set('regex', '1')
  if (query.first) params.set('first', '1')
  if (query.hits) params.set('hits', '1')
  if (query.meta) params.set('meta', '1')
  if (query.marks?.length) params.set('marks', JSON.stringify(query.marks.map(({ id, pattern, flags }) => ({ id, pattern, flags: flags ?? '' }))))
  return params
}
function normalizeLog(answer: Record<string, unknown>): LogRange {
  const lines = Array.isArray(answer.lines) ? answer.lines.map(line => String(line)) : []
  return {
    lines, matched: Number(answer.matched ?? lines.length), truncated: !!answer.truncated,
    ...(answer.positions ? { positions: (answer.positions as unknown[]).map(position => String(position ?? '')) } : {}),
    ...(answer.numbers ? { numbers: answer.numbers as number[] } : {}),
    ...(answer.total !== undefined ? { total: Number(answer.total), base: Number(answer.base ?? 0) } : {}),
    ...(answer.origin !== undefined ? { origin: answer.origin as string | null } : {}),
    ...(answer.hits ? { hits: answer.hits as number[], hitsTruncated: !!answer.hitsTruncated } : {}),
    ...(answer.marks ? { marks: answer.marks as never, marksTruncated: !!answer.marksTruncated } : {}),
    ...(answer.at !== undefined ? { at: answer.at as string | null, moreBefore: !!answer.moreBefore, moreAfter: !!answer.moreAfter, snapped: !!answer.snapped } : {}),
  }
}

/** The `Backend` for one nyaterm lab: it reads the bridge, and the records the module keeps, on every call. */
function nyatermBackend(lab: string, registry: Registry): Backend {
  const bonds = () => registry.load(lab)
  return {
    kind: 'nyaterm 串口',
    about: '一台开着 nyaterm 的机器：它把串口共享出来，板子只有串口，读和打字；没有复位、下载模式或刷机。',
    fields: {
      url: { label: 'nyaterm 串口桥地址', placeholder: 'http://10.0.91.21:8765', required: true },
      username: { label: '你的名字', placeholder: '在 nyaterm 窗口上显示为 boardlab: 你的名字', required: false },
      password: { label: '桥的令牌', placeholder: '串口桥不要令牌时留空', required: false },
    },

    inventory: {
      async verify(config) {
        const nyaterm = nyatermOf(config)
        const answer = await json<{ ok: boolean, ports: number, hosts?: number, detail?: string }>(nyaterm, 'GET', '/v1/health')
        if (!answer.ok) throw new BoardError('hardware', answer.detail || 'nyaterm 串口桥说不健康')
        // Tell the bridge what boardlab calls this machine, so its window (and a
        // boardlab name shown there) matches; best effort, an older bridge 404s.
        void request(nyaterm, 'PUT', '/v1/aliases', { body: JSON.stringify({ '@host': lab }) }).catch(() => {})
        return `nyaterm 串口桥正常：${answer.hosts ?? 1} 台机器，${answer.ports} 个串口`
      },
      async devices(config): Promise<LabDevice[]> {
        const nyaterm = nyatermOf(config)
        const { ports } = await json<{ ports?: SharedPort[] }>(nyaterm, 'GET', '/v1/ports')
        const list = ports ?? []
        const byPort = new Map(list.map(port => [port.id, port]))
        const bound = new Set(bonds().bindings.map(binding => binding.port))
        const devices: LabDevice[] = []
        for (const binding of bonds().bindings) {
          // A board follows its adapter: by the port it was registered on, by the
          // alias, or (a replug renamed the port) by the adapter's stable id — but
          // that last step only when the id tells the adapter apart from every
          // other one (it carries a USB serial number); two identical adapters
          // without one are followed by name only. A learned name is kept, so the
          // console and the slot follow it too.
          const port = byPort.get(binding.port)
            ?? list.find(item => item.alias === binding.port)
            ?? (binding.uid && uniqueIdentity(binding.uid) ? list.find(item => item.uid === binding.uid) : undefined)
          if (port && port.id !== binding.port) {
            binding.port = port.id
            if (port.uid) binding.uid = port.uid
            registry.save(lab, bonds())
          }
          // A registered port the bridge no longer shares is not reported; the board vanishes until it is back.
          if (!port) continue
          devices.push({
            name: binding.name,
            // One serial port is one board. The slot is the port as a person sees it
            // in nyaterm (its alias, else the hardware name), so renaming the port in
            // nyaterm changes what the page shows here; the board's name stays
            // boardlab's, and the hardware id stays the backend's address. The leading
            // `nyaterm/` is the host segment: core spells a lab's slot as
            // `<lab>/<slot>`, so the page groups these under `<lab>` with host `nyaterm`,
            // and two nyaterm labs each keep their own `<lab>/nyaterm/<port>`.
            slot: `nyaterm/${port.alias || port.id}`,
            address: port.id,
            model: binding.model ?? null,
            soc: binding.soc ?? null,
            host: null,
            serialPort: port.alias ? `${port.alias} (${port.id})` : port.id,
            serialConnected: port.state === 'open',
            online: false,
            downloadUsbPath: null,
            ip: null,
            // Nothing resets or downloads to a console-only board; the stubs below refuse anyway.
            can: { reset: false, download: false },
          })
        }
        // Every port the bridge shares is a board, named already or not: nyaterm
        // has a serial port, so it has a board — it can be read and typed on, just
        // not reset, put in a download mode or flashed. A port nobody named here is
        // reported under its own name in nyaterm (the alias, else the hardware name,
        // else a slug), so it is a real, renameable board from the first listing —
        // never an empty slot a person has to register before it takes a name.
        for (const port of list) {
          if (bound.has(port.id)) continue
          devices.push({
            // A boardlab name takes no `/`: a device path (`/dev/ttyUSB0`) travels
            // as a slug, with the raw id in `address`.
            name: port.alias || slotName(port.id),
            address: port.id,
            slot: `nyaterm/${port.alias || port.id}`,
            model: null,
            soc: null,
            host: null,
            serialPort: port.id,
            serialConnected: port.state === 'open',
            online: false,
            downloadUsbPath: null,
            ip: null,
            // Console-only until someone tells it more; the stubs below refuse anyway.
            can: { reset: false, download: false },
          })
        }
        return devices
      },
      async remove(_config, device) { registry.forget(lab, device) },
    },

    // The ways a person registers a board here: pick a shared port, name it. The bridge resets nothing,
    // so a scan of this lab is a listing of its ports, not a reset of anything.
    discovery: {
      async methods(config): Promise<DiscoveryMethod[]> {
        const nyaterm = nyatermOf(config)
        const { ports } = await json<{ ports?: SharedPort[] }>(nyaterm, 'GET', '/v1/ports')
        const free = (ports ?? []).filter(port => !bonds().bindings.some(binding => binding.port === port.id))
        return [{
          id: 'register',
          title: '登记一个共享的串口',
          about: free.length
            ? '选一个还没登记的串口，给它起个板名。登记后它按这块扳子出现在列表里，读和打字都走 nyaterm 共享的那个串口。'
            : '这个桥上每个串口都已经登记了；nyaterm 那边新共享一个串口后会出现在这里。',
          compose: true,
          fields: [
            {
              id: 'port', label: '串口', kind: 'choice', required: true,
              initial: free.length === 1 ? free[0]!.id : null,
              options: free.map(port => ({ value: port.id, label: `${port.alias ? `${port.alias} = ` : ''}${port.id}${port.detail ? `（${port.detail}）` : ''}${port.state === 'open' ? ' · 已打开' : ''}` })),
              note: free.length ? null : '没有还没登记的串口：在 nyaterm 的「串口」面板里勾上共享，或者先移除一块已经登记的板子。',
            },
            { id: 'name', label: '板名', kind: 'text', required: true, placeholder: '例：bench-a、k3-alpha', note: '只能用字母、数字和 . _ -。nyaterm 里给串口改的名字会显示成槽位，板名由 boardlab 管，两者不冲突。' },
            { id: 'model', label: '型号（可选）', kind: 'text', required: false, placeholder: '例：k3-com260-ifx-8g' },
            { id: 'soc', label: 'SoC（可选）', kind: 'text', required: false, placeholder: '例：k3', note: '板子跑什么系统时填上，列表里会显示。' },
          ],
        }]
      },
      async run(config, method, values, _context, progress) {
        if (method !== 'register') throw new Error(`nyaterm 后端没有发现方法 ${method}`)
        // A scan here registers nothing by itself (only a person naming a port does), so it lists what is there.
        const { ports } = await json<{ ports?: SharedPort[] }>(nyatermOf(config), 'GET', '/v1/ports')
        const free = (ports ?? []).filter(port => !bonds().bindings.some(binding => binding.port === port.id))
        progress(free.length ? `这个桥共享了 ${ports?.length ?? 0} 个串口，其中 ${free.length} 个还没登记：用「登记一个共享的串口」给它们起名。` : '这个桥的串口都已登记。')
        return { message: free.length ? `还有 ${free.length} 个串口没登记` : '每个串口都登记了', found: [] }
      },
      async register(_config, finding, name) {
        // A scan never finds boards of this kind (registering is a person's choice); kept so a proposal applied by hand works.
        const detail = finding.detail as { port?: string } | null
        if (!detail?.port) throw new Error('不知道这块板子接在哪个串口')
        registry.bind(lab, { name, port: detail.port })
      },
      async compose(config, method, values): Promise<{ name: string, message: string }> {
        if (method !== 'register') throw new Error(`nyaterm 后端没有手工登记方法 ${method}`)
        const port = values.port?.trim() ?? ''
        const name = values.name?.trim() ?? ''
        if (!port) throw new Error('登记一块板子要选它的串口')
        if (!name) throw new Error('登记一块板子要给它起个名字')
        if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(name)) throw new Error('板名只能用字母、数字和 . _ -，最长 64')
        if (bonds().bindings.some(binding => binding.name === name && binding.port !== port)) throw new Error(`已经有板子叫 ${name}`)
        const { ports } = await json<{ ports?: SharedPort[] }>(nyatermOf(config), 'GET', '/v1/ports')
        const uid = (ports ?? []).find(item => item.id === port)?.uid ?? null
        registry.bind(lab, { name, port, model: values.model?.trim() || null, soc: values.soc?.trim() || null, uid })
        return { name, message: `登记了 ${name}：串口 ${port}${values.model?.trim() ? `，型号 ${values.model.trim()}` : ''}` }
      },
    },

    // A console lab names the board here; the alias nyaterm shows for the port is
    // the port's own name, so a boardlab rename does not overwrite it. The board's
    // name is boardlab's; a person renaming the port in nyaterm changes the slot.
    rename: {
      async rename(config, target, to) {
        const binding = bonds().bindings.find(item => item.name === target.device || item.port === target.device)
        const port = binding?.port ?? target.port ?? target.device
        if (binding) {
          registry.rename(lab, binding.name, to)
          return { device: to, message: `${binding.name} → ${to}（串口 ${port}）` }
        }
        // A port nobody named yet is still a board: renaming it makes the first
        // record, so the new name is where the board lives from now on (it would
        // otherwise fall back to its auto name on the next listing).
        const uid = (await json<{ ports?: SharedPort[] }>(nyatermOf(config), 'GET', '/v1/ports'))
          .ports?.find(item => item.id === port)?.uid ?? null
        registry.bind(lab, { name: to, port, uid })
        return { device: to, message: `${target.device} → ${to}（串口 ${port}）` }
      },
    },

    // Console-only: the two capabilities every board has refuse in words a person understands.
    relay: {
      async reset() { throw new BoardError('invalid', '这块板子只接了串口，没有复位：在它的电源上手动重启') },
      async enterDownload() { throw new BoardError('invalid', '这块板子只接了串口，不能进下载模式') },
    },
    download: {
      async stage() { throw new BoardError('invalid', '这块板子只接了串口，不能从下载口加载') },
      async present() { return false },
    },

    serial: {
      bootMarks(_config, target) {
        const binding = bonds().bindings.find(item => item.name === target.device || item.port === target.device || item.port === target.port)
        return [...BOOT_MARKS, ...bootMarksForSoc(target.soc ?? target.product ?? binding?.soc ?? null)]
      },
      async logs(config, target, query, signal): Promise<LogRange> {
        const port = portOf(bonds().bindings, target.device, target.port)
        const nyaterm = nyatermOf(config)
        const params = logParams(query)
        // Newer bridges may keep a real log and answer `/v1/ports/<port>/logs` (including `boot=N`); an older bridge
        // has no such endpoint (404) and its console history is read instead, so logs and boot slicing still work on
        // the bounded backlog without changing the console/input/presence protocol.
        const answer = await request(nyaterm, 'GET', `/v1/ports/${encodePort(port)}/logs${params.size ? `?${params}` : ''}`, { signal })
        if (answer.status >= 200 && answer.status < 300) {
          try { return normalizeLog(JSON.parse(answer.body) as Record<string, unknown>) }
          catch { throw new BoardError('hardware', `nyaterm 串口桥 /v1/ports/${port}/logs 的回答不是 JSON`) }
        }
        if (answer.status !== 404 && answer.status !== 405 && answer.status !== 501) {
          let detail = answer.body
          try { detail = (JSON.parse(answer.body) as { error?: string }).error ?? answer.body } catch { /* as it is */ }
          throw new BoardError('hardware', `nyaterm 串口桥 /v1/ports/${port}/logs：${detail || `HTTP ${answer.status}`}`)
        }
        // Older bridge: the bounded console history, read with the core's log reader (marks/window/search included).
        const label = `${presenceOf(config)} (${target.device})`
        const session = await openConsole(nyaterm, port, target.device, label, true)
        const history = [...session.history]
        session.close()
        if (query.meta) return { lines: [], matched: history.length, truncated: false, total: history.length, base: 0 }
        const { boot, ...plain } = query
        let asked: LogQuery = plain
        if (boot !== undefined) {
          const binding = bonds().bindings.find(item => item.name === target.device || item.port === target.device || item.port === target.port)
          const defs = [...BOOT_MARKS, ...bootMarksForSoc(target.soc ?? target.product ?? binding?.soc ?? null)]
          const found = findBootLines({ length: history.length, at: index => history[index]! }, 0, defs)
          if (found.marksTruncated) throw new BoardError('invalid', '日志里的启动标记超过 100000 个，无法定位最近 N 次启动')
          const start = bootStartLine(found.marks, defs, boot)
          if (start !== null) asked = { ...asked, fromLine: Math.max(start, asked.fromLine ?? start) }
        }
        return readLog(history, 0, 'nyaterm', asked, undefined, signal)
      },
      async open(config, target, options): Promise<ConsoleSession> {
        const port = portOf(bonds().bindings, target.device, target.port)
        // A header is ASCII: the label names who is remote and the board in bracket ascii.
        const label = `${presenceOf(config)} (${target.device})`
        return openConsole(nyatermOf(config), port, target.device, label, options?.history !== false)
      },
    },
  }
}

const module: Module = {
  id: 'nyaterm',
  title: 'nyaterm 串口',
  about: '开着 nyaterm 的机器把它的串口共享出来：板子只有串口（读和打字），没有复位、下载模式或刷机',
  tags: ['backend', 'console', 'serial'],
  setup(lab, ctx: PluginContext) {
    const registry = new Registry(ctx.stateDir ? join(ctx.stateDir, 'nyaterm') : null)
    // The machine that configures this module in boardd gets this lab under the module's id.
    lab.backends.register(ctx.id, nyatermBackend(ctx.id, registry), { configurable: true })
    // Anyone can add another nyaterm at runtime (page 设置, `boardlab lab add`).
    lab.backends.offer({
      kind: 'nyaterm',
      title: 'nyaterm 串口',
      about: '在设置里填那台 nyaterm 机器的串口桥地址，再到页面上「发现板子」里把它的串口登记成板子',
      create: id => nyatermBackend(id, registry),
    })
    // Exported for the module's tests, which build a lab around the module and ask for its backend back.
    return { registry }
  },
}

export default module
