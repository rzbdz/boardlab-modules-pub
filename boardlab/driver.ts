/**
 * Another boardd as a backend: a hub boardd lists the boards of the host boardds it connects to and forwards every
 * request to the boardd that owns the board, as any client would, over its /api. The host boardd stays the authority for
 * its boards (their names, locks and queue, history): a lock taken here is a lock taken there, for the same person or
 * agent, so whoever looks at the host directly sees it too. Boards held on the host by someone else show as held.
 */
import { BoardError, BOOT_MARKS, bootStartLine, transportFor, type Backend, type Board, type BoardTarget, type BootMark, type ConsoleSession, type DiscoveryContext, type DiscoveryMethod, type DiscoveryValues, type LabConfig, type LabDevice, type LabNews, type LabSlots, type LockResult, type SerialConfig, type SerialConfigResult, type State } from 'boardlab'
import { BoardsClient, type Transport } from 'boardlab/client'

export interface HostOptions {
  /** How to reach a host's boardd from its settings (tests pass their own). */
  transport?: (config: LabConfig) => Transport
}

/** `boardlab:<holder>` as the core names a lease it holds for someone: the host is told who that someone is. */
const holderOf = (holder: string) => holder.replace(/^boardlab:/, '')

export function hostLab(options: HostOptions = {}): Backend {
  const transport = options.transport ?? ((config: LabConfig) => transportFor({ url: config.url, user: config.username || undefined, password: config.password || undefined }))
  const transports = new Map<string, Transport>()
  const reach = (config: LabConfig) => { const key = `${config.url}\0${config.username}`; let t = transports.get(key); if (!t) transports.set(key, t = transport(config)); return t }
  /** A client acting for `holder` on the host: a person by name, an agent by its holder. */
  // A host's worker restarting is back within a second or two; a host that is gone is said at once, not after the
  // client's half minute of waiting, since the hub keeps asking anyway.
  const HOST_RETRY_MS = [200, 500, 1000]
  const as = (config: LabConfig, holder?: string | null): BoardsClient => {
    const client = new BoardsClient(reach(config), holder || undefined)
    client.retryMs = HOST_RETRY_MS
    if (!holder) return client
    if (!holder.startsWith('user:')) return client
    const person = holder.slice(5)
    const open = client.open.bind(client)
    client.open = (method, path, headers = {}) => open(method, path, { 'x-boards-user': person, ...headers })
    return client
  }
  // The leases this hub took, by the host's board name: boards held there by anyone else show as held.
  const mine = new Map<string, string>()
  const fail = (error: unknown): never => {
    const e = error as { code?: string | null, message?: string }
    throw new BoardError((e.code as never) ?? 'hardware', e.message ?? String(error))
  }
  const call = async <T>(promise: Promise<T>): Promise<T> => { try { return await promise } catch (error) { return fail(error) } }
  const olderHost = (error: unknown): boolean => {
    const e = error as { status?: number, message?: string }
    return e.status === 404 || /unknown|unrecognized|not found/i.test(e.message ?? '')
  }
  const hostParams = (target: BoardTarget): URLSearchParams => {
    const params = new URLSearchParams({ board: target.device })
    if (target.die && target.die !== 'die0') params.set('die', target.die)
    return params
  }
  const hostMarks = async (client: BoardsClient, target: BoardTarget): Promise<BootMark[]> => {
    try { return await client.bootMarks(target.device, target.die) } catch (error) {
      // A host boardd from before /api/boot-marks: only the core's banners can be used, which the host also knows.
      if (olderHost(error)) return []
      throw error
    }
  }
  /** The first line of the last `boot` boots on the host: ask its boot marks and marked lines (the host's own marks,
   *  from its `/api/logs?marks=1`), then group them by stage order. Null when the log has no boot line. */
  const bootStartOnHost = async (client: BoardsClient, target: BoardTarget, boot: number, signal?: AbortSignal, supplied?: BootMark[]): Promise<number | null> => {
    const host = await hostMarks(client, target)
    const marks = supplied?.length ? supplied : host.length ? host : [...BOOT_MARKS]
    const params = hostParams(target)
    params.set('marks', '1'); params.set('maxMarks', '100000')
    const marked = await client.call<{ marks?: Array<{ line: number, id: string, text: string }>, marksTruncated?: boolean }>('GET', `/api/logs?${params}`, undefined, signal)
    if (marked.marksTruncated) throw new BoardError('invalid', '日志里的启动标记超过 100000 个，无法定位最近 N 次启动')
    return bootStartLine(marked.marks ?? [], marks, boot)
  }
  const lab = (state: State) => state.labs.find(item => item.enabled && item.canDiscover) ?? null
  const hostName = (board: Board) => { const ref = (board.slotRef ?? '').split('/'); return ref.length === 3 ? ref[1]! : 'local' }
  const slotName = (board: Board) => { const ref = (board.slotRef ?? '').split('/'); return ref.length === 3 ? ref[2]! : board.slot != null ? `s${board.slot}` : board.name }

  function device(board: Board): LabDevice {
    const chip = board.chips[0]
    const held = board.lease && board.lease.id !== mine.get(board.name) ? board.lease.holder : board.lab?.heldBy ?? null
    return {
      name: board.name, address: board.name, slot: `${hostName(board)}/${slotName(board)}`, host: hostName(board),
      empty: !!board.lab?.empty, slotGone: !!board.lab?.slotGone, mediaBoot: board.lab?.mediaBoot ?? null,
      model: board.product, soc: board.soc, sdks: board.lab?.sdks ?? [],
      online: board.chips.some(item => item.online), serialPort: chip?.serialPath ?? null, serialConnected: board.chips.some(item => item.online),
      downloadUsbPath: chip?.downloadUsbPath ?? null, ip: board.lab?.ip ?? null,
      heldBy: held, attention: board.lab?.attention ?? null,
    }
  }

  /** The host's console of a board as a session here: its backlog, then its output, and keystrokes sent back. */
  function console_(config: LabConfig, target: BoardTarget, history: boolean): Promise<ConsoleSession> {
    const client = as(config)
    const path = `/api/console?raw=1&board=${encodeURIComponent(target.device)}${target.die && target.die !== 'die0' ? `&die=${encodeURIComponent(target.die)}` : ''}`
    return new Promise((resolve, reject) => {
      const req = client.open('GET', path, { accept: 'text/event-stream' })
      const outputs = new Set<(data: Buffer) => void>(), closes = new Set<(reason: string) => void>()
      let opened = false, closed = false, buffer = ''
      const close = (reason: string) => { if (closed) return; closed = true; for (const fn of closes) fn(reason); req.destroy() }
      req.on('response', response => {
        if ((response.statusCode ?? 500) >= 400) {
          let text = ''
          response.on('data', chunk => { text += chunk })
          response.on('end', () => { let message = text; try { message = JSON.parse(text).error ?? text } catch {} reject(new BoardError('hardware', `主机的串口打不开：${message}`)) })
          return
        }
        response.setEncoding('utf8')
        response.on('data', (chunk: string) => {
          buffer += chunk
          let at: number
          while ((at = buffer.indexOf('\n\n')) >= 0) {
            const block = buffer.slice(0, at); buffer = buffer.slice(at + 2)
            const event = /^event: (.*)$/m.exec(block)?.[1] ?? 'message'
            const data = block.split('\n').filter(line => line.startsWith('data: ')).map(line => line.slice(6)).join('\n')
            if (!data) continue
            const value = JSON.parse(data)
            if (event === 'history' && !opened) {
              opened = true
              resolve({
                hello: { alias: target.device, device: null, baud: 115200, transport: 'boardlab' },
                history: history ? value as string[] : [],
                send: data => void as(config).input(target.device, { die: target.die, data: typeof data === 'string' ? data : Buffer.from(data).toString('utf8'), token: target.lease, human: !target.lease }).catch(() => {}),
                onOutput: listener => { outputs.add(listener); return () => outputs.delete(listener) },
                onClose: listener => { closes.add(listener) },
                close: () => close('关闭'),
              })
            } else if (event === 'output') for (const fn of outputs) fn(Buffer.from(String(value), 'utf8'))
            else if (event === 'closed') close(String(value))
          }
        })
        response.on('end', () => close('主机断开了串口'))
      })
      req.on('error', error => { if (!opened) reject(new BoardError('hardware', `连不上主机：${error.message}`)); else close(error.message) })
      req.end()
    })
  }

  const backend: Backend = {
    kind: 'boardlab 主机',
    about: '另一台 boardd（板卡主机上的 boardlab）：它的板子列在这里，每个请求都转给它，锁和排队以它为准；在主机自己的页面上拿的锁这里也看得到。',
    fields: {
      url: { label: '主机的 boardd', placeholder: 'ssh://boardlab@lab-1，或 http://lab-1:38127', required: true },
      username: { label: '登录名', placeholder: '主机页面要登录时填', required: false },
      password: { label: '密码', placeholder: '主机页面要登录时填', required: false },
    },
    inventory: {
      async verify(config) {
        const state = await call(as(config).state())
        const real = state.boards.filter(board => !board.lab?.empty)
        return `${real.length} 块板子${state.boards.length > real.length ? `，${state.boards.length - real.length} 个空槽位` : ''}（${[...new Set(state.boards.map(hostName))].join('、') || '没有主机'}）`
      },
      async devices(config) { return (await call(as(config).state())).boards.map(device) },
      async refresh(config, target, input) {
        const out = await call(as(config).refresh(target.device, { name: input.name ?? undefined, rename: input.rename }, target.lease))
        return { device: out.board, message: out.message }
      },
      async remove(config, name) { await call(as(config).removeBoard(name)) },
    },
    lease: {
      async take(config, name, holder) {
        const who = holderOf(holder.holder)
        if (holder.token && mine.has(name)) {
          const now = (await call(as(config).state())).boards.find(board => board.name === name)?.lease
          // Still ours for the same holder: a host lock does not run out, so there is nothing to renew (taking it again
          // would issue a new token and cut off the sessions opened under the old one).
          if (now && now.id === mine.get(name) && now.holder === who) return holder.token
          // Handed to someone else here: give the host's lock back, then take it for them.
          if (now && now.id === mine.get(name)) await call(as(config).unlock(name, holder.token))
          mine.delete(name)
        }
        const result: LockResult = await call(as(config, who).lock(name, holder.purpose))
        if (!result.lease || !result.token) throw new BoardError('locked', `主机上 ${name} 正被占用`)
        mine.set(name, result.lease.id)
        return result.token
      },
      async give(config, name, token) {
        // The host answers with what its own lab stopped (a console, a debug server): the central boardd tells the person.
        try {
          const out = await as(config).unlock(name, token) as { sessions?: string[] }
          return out?.sessions?.length ? { sessions: out.sessions } : undefined
        } finally { mine.delete(name) }
      },
    },
    relay: {
      async reset(config, target) { await call(as(config).reset(target.device, target.lease)) },
      async enterDownload(config, target) { await call(as(config).fastboot(target.device, target.lease)) },
      async confirm(config, target, note) { return (await call(as(config).confirm(target.device, note))).message },
    },
    channels: {
      async list(config, target) { return (await call(as(config).channels(target.device))).channels as never },
      async set(config, target, channel, action, ms) { return (await call(as(config).setChannel(target.device, channel, action, ms, target.lease))).message },
    },
    serial: {
      open: (config, target, input) => console_(config, target, input?.history !== false),
      async config(config, target): Promise<SerialConfig> {
        const fallback = Number(target.baud) > 0 ? Number(target.baud) : 115200
        try {
          const answer = await as(config).serialConfig(target.device, target.die)
          return answer.serial
        } catch (error) {
          // A host boardd from before the serial-config endpoint answers 404: that host can still be used, it just
          // cannot change the speed yet. Any other failure is a host that could not be reached or refused the read.
          const e = error as { status?: number, message?: string }
          if (e.status === 404) return { supported: false, reason: '主机上的 boardd 太旧，不支持切换串口波特率；升级主机 boardd 后可用', baud: fallback, presets: [115200, 921600, 1500000, 3000000] }
          throw new BoardError('hardware', e.message ?? String(error))
        }
      },
      async setBaud(config, target, baud, options): Promise<SerialConfigResult> {
        try {
          const answer = await as(config).setSerialBaud(target.device, baud, target.die, target.lease, options?.signal)
          return answer.serial
        } catch (error) {
          const e = error as { status?: number, code?: string | null, message?: string }
          if (e.status === 404) throw new BoardError('invalid', '主机上的 boardd 太旧，不支持切换串口波特率；升级主机 boardd 后可用')
          throw new BoardError((e.code as never) ?? 'hardware', e.message ?? String(error))
        }
      },
      async bootMarks(config, target) {
        // A host boardd keeps its boards' marks (the core's and its backend's); an older host has none.
        return await call(hostMarks(as(config), target))
      },
      async logs(config, target, query, signal) {
        const client = as(config)
        // A host boardd older than boot slicing ignores the boot parameter rather than refusing it: cut here from its
        // boot marks and marked lines and read its log from the first line of the last N boots on. Its marks (core's
        // plus its backend's) are the same ones the host would use.
        if (query.boot !== undefined) {
          const start = await call(bootStartOnHost(client, target, query.boot, signal, query.marks))
          if (start !== null) query = { ...query, boot: undefined, fromLine: Math.max(start, query.fromLine ?? start) }
          else query = { ...query, boot: undefined }
        }
        const params = hostParams(target)
        for (const [key, value] of Object.entries({ since: query.since, until: query.until, grep: query.grep, limit: query.limit, maxHits: query.maxHits, at: query.at, before: query.before, after: query.after, fromLine: query.fromLine })) if (value != null && value !== '') params.set(key, String(value))
        if (query.regex) params.set('regex', '1')
        if (query.first) params.set('first', '1')
        if (query.hits) params.set('hits', '1')
        if (query.marks?.length) {
          params.set('marks', '1')
          if (query.maxMarks != null) params.set('maxMarks', String(query.maxMarks))
        }
        if (query.meta) params.set('meta', '1')
        return await call(client.call('GET', `/api/logs?${params}`, undefined, signal))
      },
    },
    download: {
      async stage(config, target, file) {
        const client = as(config)
        const sent = await call(client.sendFile(file.path))
        return (await call(client.boot(target.device, [sent], target.die, target.lease))).output
      },
      async present() { return true },
      async boot(config, target, files) {
        const client = as(config)
        const sent: string[] = []
        for (const file of files) sent.push(await call(client.sendFile(file.path)))
        return (await call(client.boot(target.device, sent, target.die, target.lease))).output
      },
    },
    builds: {
      async boot(config, target, build) {
        return (await call(as(config).bootSdk(target.device, { sdk: build.sdk, method: build.method, variant: build.variant ?? undefined }, target.lease))).output
      },
    },
    discovery: {
      // The host's boardd finds and registers its boards itself; here they show up at the next listing. Its lab's
      // methods, titles and fields are passed through untouched: this backend adds no idea of its own.
      async methods(config, context): Promise<DiscoveryMethod[]> {
        const state = await call(as(config).state()) as State, labOn = lab(state)
        if (!labOn) return []
        return call(as(config).discoverMethods(labOn.id, context))
      },
      async run(config, method: string, values: DiscoveryValues, context: DiscoveryContext, progress, registered, signal) {
        const state = await call(as(config).state()) as State, labOn = lab(state)
        if (!labOn) throw new BoardError('invalid', '这台主机没有能发现板子的实验室')
        progress(`主机的实验室 ${labOn.id} 在找板子`)
        // The host runs it on its own; a cancel here tells the host's lab to stop it too.
        const stop = () => { void as(config).cancelDiscovery(labOn.id).catch(() => {}) }
        signal?.addEventListener('abort', stop, { once: true })
        try {
          const out = await call(as(config).discoverLab(labOn.id, { method, values, host: context.host ?? undefined, slot: context.slot ?? undefined }, signal))
          for (const name of out.registered ?? []) registered?.(name)
          return { message: out.message, found: [] }
        } finally { signal?.removeEventListener('abort', stop) }
      },
      async register() { throw new BoardError('invalid', '主机的 boardd 自己登记板子') },
      async rebuild(config, host, progress, _registered, input, signal) {
        const state = await call(as(config).state()) as State, labOn = lab(state)
        if (!labOn) throw new BoardError('invalid', '这台主机没有能重建的实验室')
        progress(`主机的实验室 ${labOn.id} ${input?.keepInUse ? '重新发现' : '重建'} ${host}`)
        const out = await call(as(config).rebuildLab(labOn.id, host, !!input?.keepInUse, signal))
        return { message: out.message, found: [] }
      },
      keepsInUse: true,
    },
    ports: {
      async list(config): Promise<LabSlots[]> {
        const state = await call(as(config).state()) as State, labOn = lab(state)
        return labOn?.canListPorts ? (await call(as(config).labSlots(labOn.id))).hosts : []
      },
    },
    news: {
      // The host's events: anything that changes its boards lists them again here; new cables are passed on.
      watch(config, onNews, ended) {
        const req = as(config).open('GET', '/api/events', { accept: 'text/event-stream' })
        let buffer = '', stopped = false
        req.on('response', (response: import('node:http').IncomingMessage) => {
          response.setEncoding('utf8')
          response.on('data', (chunk: string) => {
            buffer += chunk
            let at: number
            while ((at = buffer.indexOf('\n\n')) >= 0) {
              const block = buffer.slice(0, at); buffer = buffer.slice(at + 2)
              const event = /^event: (.*)$/m.exec(block)?.[1]
              const data = block.split('\n').filter(line => line.startsWith('data: ')).map(line => line.slice(6)).join('\n')
              if (event === 'lab-ports' && data) {
                const news = JSON.parse(data) as { host?: string, added?: string[], removed?: string[] }
                onNews({ kind: 'ports', host: news.host ?? '', added: news.added ?? [], removed: news.removed ?? [] } as LabNews)
              } else if (event) onNews({ kind: 'hosts', host: '' })
            }
          })
          response.on('end', () => { if (!stopped) ended('主机的事件流断了') })
        })
        req.on('error', (error: Error) => { if (!stopped) ended(error.message) })
        req.end()
        return () => { stopped = true; req.destroy() }
      },
    },
  }
  return backend
}
