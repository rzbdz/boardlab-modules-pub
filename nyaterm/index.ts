/**
 * The `nyaterm` backend: boards whose console is a nyaterm serial port.
 *
 * nyaterm is a desktop terminal manager that can share its serial ports over HTTP
 * (`Serial Ports` panel → **Share serial ports**). This module turns that share into a
 * boardlab backend: each board is a serial port, its console is the port's stream, and
 * typing reaches the same device a person at the nyaterm window is looking at — one
 * owner of the hardware, two readers.
 *
 * A console-only lab: nothing resets a board, puts it in a download mode or flashes it,
 * so `relay` and `download` refuse in words and the page offers no such button.
 *
 * The wire is the console-service API a console lab is documented with (the two APIs in
 * `docs/backends/console` of boardlab), plus nyaterm's presence extension: a remote
 * reader says who it is, so the nyaterm desktop can warn its own user that someone else
 * is typing on this port. Any console service that speaks the documented API (the
 * guide's example, another terminal manager that adopts it) works with this module; the
 * presence extension is only what nyaterm adds, and a service without it simply reports
 * nobody remote.
 */
import { BoardError, type Backend, type ConsoleSession, type LabConfig, type LabDevice, type Module, type PluginContext } from 'boardlab'

/** One port nyaterm shares (`GET /v1/ports`). */
interface SharedPort {
  id: string
  device: string
  baud: number
  state: 'open' | 'closed' | 'error'
  alias?: string | null
  usb?: string | null
  note?: string | null
}

/** A port a person named in the lab's settings: this board's console is on this port. */
interface Binding { name: string, port: string, model?: string | null, soc?: string | null }

/** How this module reaches one nyaterm: the address and token from the lab's settings. */
interface NyaTerm { url: string, token: string | null }

/** The presence label a boardlab request carries, so nyaterm can show who is remote; a service without presence ignores it. */
const PRESENCE_HEADER = 'x-nyaterm-presence'
const PRESENCE_ID_HEADER = 'x-nyaterm-presence-id'
/**
 * How often a console re-announces itself. The bridge forgets a presence entry after 30 s,
 * so ten is well inside that; a service with no presence endpoint answers 404 and the
 * heartbeat costs one request per ten seconds.
 */
const PRESENCE_HEARTBEAT_MS = 10_000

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

async function json<T>(nyaterm: NyaTerm, path: string, init?: RequestInit): Promise<T> {
  let response: Response
  try { response = await fetch(`${nyaterm.url}${path}`, { ...init, headers: headers(nyaterm, init?.headers as Record<string, string> | undefined) }) }
  catch (error) { throw new BoardError('hardware', `连不上 nyaterm 串口桥 ${nyaterm.url}：${(error as Error).message}`) }
  const body = await response.text()
  if (!response.ok) {
    let detail = body
    try { detail = (JSON.parse(body) as { error?: string }).error ?? body } catch { /* not JSON: as it is */ }
    throw new BoardError('hardware', `nyaterm 串口桥 ${path}：${detail || `HTTP ${response.status}`}`)
  }
  try { return JSON.parse(body) as T } catch { throw new BoardError('hardware', `nyaterm 串口桥 ${path} 的回答不是 JSON`) }
}

/** The ports a person bound in the lab's `devices` setting, as JSON: `[{"name":"bench-a","port":"/dev/ttyUSB0"}]`. */
const bindingsOf = (config: LabConfig): Binding[] => {
  const raw = config.fields?.devices?.trim()
  if (!raw) return []
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch (error) { throw new BoardError('invalid', `设置里的 devices 不是 JSON：${(error as Error).message}`) }
  if (!Array.isArray(parsed)) throw new BoardError('invalid', '设置里的 devices 要是一个数组：[{"name":"bench-a","port":"/dev/ttyUSB0"}]')
  return parsed.map((item: unknown, at: number) => {
    const entry = item as Partial<Binding> | null
    if (!entry || typeof entry.name !== 'string' || !entry.name || typeof entry.port !== 'string' || !entry.port) {
      throw new BoardError('invalid', `devices 的第 ${at + 1} 项要有 name 和 port`)
    }
    return { name: entry.name, port: entry.port, model: entry.model ?? null, soc: entry.soc ?? null }
  })
}

/** The port a board's console is on: its binding, or a device that is itself a port id. */
function portOf(config: LabConfig, device: string, hinted: string | null): string {
  const binding = bindingsOf(config).find(item => item.name === device || item.port === device)
  if (binding) return binding.port
  if (hinted) return hinted
  if (device.startsWith('/dev/') || /^[A-Za-z]+:\/\//.test(device) || /^COM\d+$/.test(device) || device.startsWith('\\\\.\\')) return device
  throw new BoardError('invalid', `${device} 没有说它的串口：在设置的 devices 里给它一个 port`)
}

/**
 * A boardlab-safe name for a port (`/dev/ttyUSB0` → `ttyUSB0`, `COM3` → `COM3`): a
 * name is `[A-Za-z0-9_.-]`, so the path's separators go and any other run of
 * characters becomes `-`.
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
 * One console: `GET /v1/ports/<port>/console`, newline-delimited JSON. The hello is waited for
 * before the session is handed back, so a port that cannot open is a thrown error rather than
 * a session that never speaks. `history: false` opens the same stream without the backlog.
 */
async function openConsole(nyaterm: NyaTerm, port: string, name: string, label: string, history: boolean): Promise<ConsoleSession> {
  const controller = new AbortController()
  const url = `${nyaterm.url}/v1/ports/${encodePort(port)}/console${history ? '?history=1' : ''}`
  let response: Response
  try { response = await fetch(url, { headers: headers(nyaterm, { accept: 'application/x-ndjson', [PRESENCE_HEADER]: label }), signal: controller.signal }) }
  catch (error) { throw new BoardError('hardware', `打不开 ${name} 的串口：${(error as Error).message}`) }
  if (!response.ok || !response.body) {
    const body = await response.text().catch(() => '')
    let detail = body
    try { detail = (JSON.parse(body) as { error?: string }).error ?? body } catch { /* as it is */ }
    throw new BoardError('hardware', `打不开 ${name} 的串口：${detail || `HTTP ${response.status}`}`)
  }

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

  // The bridge forgets a presence entry that stops speaking (30 s), and a console
  // stream is one request: with no heartbeat a person who only watches would fade
  // from the nyaterm window while still reading. Announce again while it is open.
  let heartbeat: ReturnType<typeof setInterval> | null = null
  const announce = () => {
    void fetch(`${nyaterm.url}/v1/ports/${encodePort(port)}/presence`, {
      method: 'PUT',
      // The identity and what it is doing: one entry per name, `typing` false while it
      // only reads — a heartbeat must not turn a watcher into a writer.
      headers: headers(nyaterm, { 'content-type': 'application/json', [PRESENCE_HEADER]: label }),
      body: '{}',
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

  let pending = ''
  void (async () => {
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        pending += decoder.decode(value, { stream: true })
        const lines = pending.split('\n')
        pending = lines.pop() ?? ''
        for (const line of lines) if (line.trim()) handle(line)
      }
    } catch (error) {
      // Our own close aborts the stream; anything else is the connection gone.
      if ((error as Error).name !== 'AbortError') end(`${name} 的串口连接断了：${(error as Error).message}`)
    }
    if (!closed) end(`${name} 的串口连接关了`)
  })()

  // The stream closing before a hello is an open failure, not a session.
  closes.add(reason => { if (!hello) settle?.reject(new BoardError('hardware', `打不开 ${name} 的串口：${reason}`)) })
  await opened
  heartbeat = setInterval(announce, PRESENCE_HEARTBEAT_MS)
  ;(heartbeat as { unref?: () => void }).unref?.()

  return {
    get hello() { return hello ?? { alias: name, device: name, baud: 0, transport: 'nyaterm' } },
    get history() { return backlog },
    send(data: string | Uint8Array) {
      const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data)
      if (!bytes.length) return
      // Input is its own request; a port that has gone takes the keystroke with it and
      // the console's close says so.
      void fetch(`${nyaterm.url}/v1/ports/${encodePort(port)}/input`, {
        method: 'POST',
        headers: headers(nyaterm, { 'content-type': 'application/json', [PRESENCE_HEADER]: label }),
        body: JSON.stringify({ t: 'i', d: bytes.toString('base64') }),
      }).catch(() => {})
    },
    onOutput: listener => { outputs.add(listener); return () => outputs.delete(listener) },
    onClose: listener => { closes.add(listener); if (closed) listener(`${name} 的串口连接关了`) },
    close: () => { controller.abort() },
  }
}

/** The `Backend` for one nyaterm lab: it reads the bridge and the bindings from every call's `config`. */
function nyatermBackend(): Backend {
  return {
    kind: 'nyaterm 串口',
    about: '一台开着 nyaterm 的机器：它把串口共享出来，板子只有串口，读和打字；没有复位、下载模式或刷机。',
    fields: {
      url: { label: 'nyaterm 串口桥地址', placeholder: 'http://10.0.91.21:8765', required: true },
      username: { label: '你的名字', placeholder: '在 nyaterm 窗口上显示为 boardlab: 你的名字', required: false },
      password: { label: '桥的令牌', placeholder: '串口桥不要令牌时留空', required: false },
      devices: {
        label: '哪块板子接在哪个串口', custom: true, required: false,
        placeholder: '[{"name":"bench-a","port":"/dev/ttyUSB0"}]',
      },
    },

    inventory: {
      async verify(config) {
        const answer = await json<{ ok: boolean, ports: number, hosts?: number, detail?: string }>(nyatermOf(config), '/v1/health')
        if (!answer.ok) throw new BoardError('hardware', answer.detail || 'nyaterm 串口桥说不健康')
        return `nyaterm 串口桥正常：${answer.hosts ?? 1} 台机器，${answer.ports} 个串口`
      },
      async devices(config): Promise<LabDevice[]> {
        const nyaterm = nyatermOf(config)
        const [{ ports }, bindings] = await Promise.all([json<{ ports?: SharedPort[] }>(nyaterm, '/v1/ports'), Promise.resolve(bindingsOf(config))])
        const list = ports ?? []
        const byPort = new Map(list.map(port => [port.id, port]))
        const bound = new Set(bindings.map(binding => binding.port))
        const devices: LabDevice[] = []
        for (const binding of bindings) {
          const port = byPort.get(binding.port) ?? list.find(item => item.alias === binding.port)
          // A binding whose port is gone is not reported; the board vanishes from boardlab.
          if (!port) continue
          devices.push({
            name: binding.name,
            model: binding.model ?? null,
            soc: binding.soc ?? null,
            host: null,
            serialPort: port.id,
            serialConnected: port.state === 'open',
            online: false,
            downloadUsbPath: null,
            ip: null,
            // Nothing resets or downloads to a console-only board; the stubs below refuse anyway.
            can: { reset: false, download: false },
          })
        }
        // A port nobody bound is still watchable: an empty slot, so a person can open it and bind it later.
        for (const port of list) {
          if (bound.has(port.id)) continue
          devices.push({
            // A boardlab name is `[A-Za-z0-9_.-]`: a device path (`/dev/ttyUSB0`) travels as a slug,
            // with the raw id in `address` (which is what a console opens).
            name: port.alias || slotName(port.id),
            address: port.id,
            slot: `nyaterm/${port.id}`,
            empty: true,
            model: null,
            soc: null,
            host: null,
            serialPort: port.id,
            serialConnected: port.state === 'open',
            online: false,
            downloadUsbPath: null,
            ip: null,
            can: { reset: false, download: false },
          })
        }
        return devices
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
      async open(config, target, options): Promise<ConsoleSession> {
        const port = portOf(config, target.device, target.port)
        // A header is ASCII: the port id the label names is bracket ascii.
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
    const backend = nyatermBackend()
    // The machine that configures this module in boardd gets this lab under the module's id.
    lab.backends.register(ctx.id, backend, { configurable: true })
    // Anyone can add another nyaterm at runtime (page 设置, `boardlab lab add`).
    lab.backends.offer({
      kind: 'nyaterm',
      title: 'nyaterm 串口',
      about: '在设置里填那台 nyaterm 机器的串口桥地址，再写哪块板子接在哪个串口；板子按串口登记',
      create: () => nyatermBackend(),
    })
  },
}

export default module
