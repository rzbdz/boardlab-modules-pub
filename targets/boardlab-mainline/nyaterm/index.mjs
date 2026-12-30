import { randomUUID } from 'node:crypto'
import { createServer, request } from 'node:http'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { encodePort, requestText, nyatermHeaders } from '../../../shared/nyaterm/client.mjs'
import { applyPorts, isIgnored, isShared, supportsSharing } from '../../../shared/nyaterm/policy.mjs'

const config = (() => { try { return JSON.parse(process.env.BOARDLAB_MODULE_CONFIG ?? '{}') } catch { return {} } })()
const baseUrl = String(config.url ?? process.env.NYATERM_URL ?? '').replace(/\/+$/, '')
const token = config.token ?? process.env.NYATERM_TOKEN ?? null
const socketPath = process.env.BOARDLAB_MODULE_SOCKET ?? join(process.env.BOARDS_MODULE_DATA_DIR ?? '/tmp', 'nyaterm.sock')
// What this adapter remembers of the shared ports it has seen (so an unplugged
// port stays an offline board) and of ports removed on an older bridge (which
// has no share route to close them).
const stateFile = join(process.env.BOARDS_MODULE_DATA_DIR ?? dirname(socketPath), 'nyaterm-state.json')
const leases = new Map()
const gates = new Map()
const streams = new Map()
const server = createServer((req, res) => { void route(req, res) })

const json = (res, status, value) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)) }
const sendSse = (res, event, value) => res.write(`event: ${event}\ndata: ${JSON.stringify(value)}\n\n`)
const slug = value => String(value).split(/[\\/]/).filter(Boolean).at(-1)?.replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '') || 'port'

function loadState() {
  try {
    const raw = JSON.parse(readFileSync(stateFile, 'utf8'))
    return {
      observed: Array.isArray(raw?.observed) ? raw.observed : [],
      ignored: Array.isArray(raw?.ignored) ? raw.ignored : [],
    }
  } catch {
    return { observed: [], ignored: [] }
  }
}

function saveState(state) {
  try {
    mkdirSync(dirname(stateFile), { recursive: true })
    const temp = `${stateFile}.new`
    writeFileSync(temp, JSON.stringify(state, null, 2))
    renameSync(temp, stateFile)
  } catch {
    // A state write failure keeps the adapter running; the next listing rebuilds from the bridge.
  }
}

async function requestJson(method, path, body, headers = {}) {
  if (!baseUrl) throw Object.assign(new Error('nyaterm URL is not configured'), { status: 400, code: 'invalid' })
  const answer = await requestText(baseUrl, token, method, path, {
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    headers,
  })
  let parsed = {}
  try { parsed = answer.body ? JSON.parse(answer.body) : {} } catch {}
  if (answer.status >= 400) throw Object.assign(new Error(parsed.error ?? answer.body ?? `nyaterm returned HTTP ${answer.status}`), { status: answer.status === 404 ? 404 : 502, code: answer.status === 404 ? 'not-found' : 'hardware' })
  return parsed
}

/** Ask the bridge to share or close one port. `supported: false` means an older bridge without the share route. */
async function sharePort(port, shared) {
  if (!baseUrl) throw Object.assign(new Error('nyaterm URL is not configured'), { status: 400, code: 'invalid' })
  const answer = await requestText(baseUrl, token, 'PUT', `/v1/ports/${encodePort(port)}/share`, { body: JSON.stringify({ shared }) })
  if (answer.status >= 200 && answer.status < 300) return { supported: true }
  if (answer.status === 404 || answer.status === 405 || answer.status === 501) return { supported: false }
  let detail = answer.body
  try { detail = JSON.parse(answer.body).error ?? answer.body } catch {}
  throw Object.assign(new Error(detail || `nyaterm returned HTTP ${answer.status}`), { status: 502, code: 'hardware' })
}

async function ports() {
  const result = await requestJson('GET', '/v1/ports')
  return Array.isArray(result.ports) ? result.ports.filter(port => typeof port.id === 'string') : []
}

function boardRow(port, name, lease) {
  const online = port.state !== 'error'
  return {
    name,
    slot: `nyaterm/${port.alias || port.id}`,
    serial: port.uid ?? null,
    product: port.detail ?? null,
    baseMac: null,
    soc: null,
    notes: port.note ?? null,
    source: 'remote',
    mode: online ? 'normal' : 'unknown',
    lastSeenAt: null,
    chips: [{ board: name, die: 'die0', serialPath: `nyaterm:${port.id}`, baud: Number(port.baud) || 115200, alias: port.id, online, usbId: port.usb ?? null, downloadUsbPath: null, lastSeenAt: null, gateError: null }],
    lease: lease ? { id: lease.id, board: name, holder: lease.holder, purpose: lease.purpose, startedAt: lease.startedAt, status: 'held', endedAt: null, endReason: null } : null,
    waiters: [],
    lab: null,
    remote: { moduleId: 'nyaterm', peerId: 'nyaterm', peerLabel: 'nyaterm', remoteBoard: port.id, remoteSlot: null, connected: online, canReset: false, canFastboot: false, permissions: { consoleRead: true, control: false, ramBoot: false, flash: false, steal: false } },
  }
}

function offlineRow(record, name, lease) {
  return {
    name,
    slot: `nyaterm/${record.alias || record.id}`,
    serial: record.uid ?? null,
    product: null,
    baseMac: null,
    soc: null,
    notes: null,
    source: 'remote',
    mode: 'unknown',
    lastSeenAt: null,
    chips: [{ board: name, die: 'die0', serialPath: `nyaterm:${record.id}`, baud: 115200, alias: record.id, online: false, usbId: null, downloadUsbPath: null, lastSeenAt: null, gateError: null }],
    lease: lease ? { id: lease.id, board: name, holder: lease.holder, purpose: lease.purpose, startedAt: lease.startedAt, status: 'held', endedAt: null, endReason: null } : null,
    waiters: [],
    lab: null,
    remote: { moduleId: 'nyaterm', peerId: 'nyaterm', peerLabel: 'nyaterm', remoteBoard: record.id, remoteSlot: null, connected: false, canReset: false, canFastboot: false, permissions: { consoleRead: true, control: false, ramBoot: false, flash: false, steal: false } },
  }
}

async function boardRows() {
  const list = await ports()
  const state = loadState()
  // Only shared ports are boards. A port the bridge lists as not shared
  // (`shared: false`) is closed on purpose; a port it does not list at all was
  // seen before and stays as an offline board until it is plugged back.
  const resolved = applyPorts(state.observed, list, Date.now())
  const sharing = supportsSharing(list)
  const ignored = sharing ? [] : state.ignored
  if (JSON.stringify(resolved.observed) !== JSON.stringify(state.observed)) {
    state.observed = resolved.observed
    saveState(state)
  }
  const used = new Set()
  const unique = base => {
    let name = base
    if (used.has(name)) name = `${name}-${slug(base)}`
    used.add(name)
    return name
  }
  const rows = []
  for (const { port, record } of resolved.present) {
    if (isIgnored(ignored, record)) continue
    const name = unique(`nyaterm-${slug(port.alias || port.id)}`)
    rows.push(boardRow(port, name, leases.get(name)))
  }
  for (const record of resolved.gone) {
    if (isIgnored(ignored, record)) continue
    const name = unique(`nyaterm-${slug(record.alias || record.id)}`)
    rows.push(offlineRow(record, name, leases.get(name)))
  }
  return rows
}

async function findPort(board) {
  const rows = await boardRows()
  const row = rows.find(item => item.name === board || item.chips.some(chip => chip.alias === board))
  if (!row) throw Object.assign(new Error(`nyaterm board not found: ${board}`), { status: 404, code: 'not-found' })
  return { row, port: row.chips[0].alias }
}

async function bodyOf(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
}

async function sendInput(port, data, label) {
  await requestJson('POST', `/v1/ports/${encodePort(port)}/input`, { t: 'i', d: data }, { 'x-nyaterm-presence': label })
}

async function streamPort(port, res, mode, label = 'boardlab') {
  const target = new URL(`${baseUrl}/v1/ports/${encodePort(port)}/console?history=1`)
  const upstream = request({ hostname: target.hostname, port: target.port || 80, path: `${target.pathname}${target.search}`, method: 'GET', headers: nyatermHeaders(token, { accept: 'application/x-ndjson', 'x-nyaterm-presence': label }) }, response => {
    if ((response.statusCode ?? 500) >= 400) {
      const chunks = []
      response.on('data', chunk => chunks.push(chunk))
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let message = text
        try { message = JSON.parse(text).error ?? text } catch {}
        json(res, response.statusCode === 404 ? 404 : 502, { error: message || `nyaterm returned HTTP ${response.statusCode}`, code: response.statusCode === 404 ? 'not-found' : 'hardware' })
      })
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
    if (!streams.has(port)) streams.set(port, new Set())
    streams.get(port).add(upstream)
    let pending = ''
    let closed = false
    const close = () => { if (closed) return; closed = true; streams.get(port)?.delete(upstream); if (!streams.get(port)?.size) streams.delete(port); upstream.destroy() }
    res.on('close', close)
    response.setEncoding('utf8')
    response.on('data', chunk => {
      pending += chunk
      const lines = pending.split('\n')
      pending = lines.pop() ?? ''
      for (const line of lines) {
        if (!line.trim()) continue
        let frame
        try { frame = JSON.parse(line) } catch { continue }
        if (frame.t === 'hello') sendSse(res, 'hello', { alias: String(frame.device ?? port), device: String(frame.device ?? port), baud: Number(frame.baud) || 115200, transport: 'nyaterm' })
        else if (frame.t === 'history') sendSse(res, 'history', Array.isArray(frame.lines) ? frame.lines : [])
        else if (frame.t === 'o') {
          const bytes = Buffer.from(String(frame.d ?? ''), 'base64')
          sendSse(res, 'output', mode === 'external' ? bytes.toString('utf8') : { dataBase64: bytes.toString('base64') })
        } else if (frame.t === 'lost' || frame.t === 'error') { sendSse(res, 'closed', String(frame.reason ?? frame.message ?? 'nyaterm console closed')); close() }
      }
    })
    response.on('end', () => { if (!closed) { sendSse(res, 'closed', 'nyaterm console ended'); close(); res.end() } })
    response.on('error', error => { if (!closed) { sendSse(res, 'closed', error.message); close(); res.end() } })
  })
  upstream.on('error', error => { if (!res.headersSent) json(res, 502, { error: error.message, code: 'hardware' }); else res.end() })
  reqStreamCleanup(res, upstream, port)
  upstream.end()
}

function reqStreamCleanup(res, upstream, port) {
  res.on('close', () => { streams.get(port)?.delete(upstream); if (!streams.get(port)?.size) streams.delete(port); upstream.destroy() })
}

async function route(req, res) {
  try {
    const url = new URL(req.url ?? '/', 'http://module')
    if (req.method === 'GET' && url.pathname === '/boards') return json(res, 200, { boards: await boardRows() })
    if (req.method === 'GET' && (url.pathname === '/events' || url.pathname === '/console/events')) {
      const consoleEvents = url.pathname === '/console/events'
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
      const publish = async () => {
        try {
          const list = await ports()
          if (consoleEvents) sendSse(res, 'online', { aliases: list.filter(port => isShared(port) && port.state !== 'error').map(port => port.id) })
          else sendSse(res, 'changed', {})
        } catch (error) { sendSse(res, 'error', { message: error.message }) }
      }
      await publish()
      const timer = setInterval(() => { void publish() }, 3000)
      timer.unref()
      res.on('close', () => clearInterval(timer))
      return
    }
    if (req.method === 'POST' && url.pathname === '/boards/lock') {
      const body = await bodyOf(req)
      const { row } = await findPort(body.board)
      if (body.queue && body.queue !== 'none') return json(res, 409, { error: 'nyaterm does not provide a lease queue', code: 'conflict' })
      const existing = leases.get(row.name)
      if (existing && existing.holder !== body.holder) return json(res, 423, { error: 'board is already locked', code: 'locked' })
      const current = existing ?? { id: randomUUID(), token: randomUUID(), gateToken: randomUUID(), holder: body.holder, purpose: body.purpose || 'console', startedAt: new Date().toISOString() }
      leases.set(row.name, current)
      return json(res, 200, { lease: { id: current.id, board: row.name, holder: current.holder, purpose: current.purpose, startedAt: current.startedAt, status: 'held' }, token: current.token, gateToken: current.gateToken, queued: null })
    }
    if (req.method === 'POST' && url.pathname === '/boards/unlock') {
      const body = await bodyOf(req)
      const { row } = await findPort(body.board)
      const lease = leases.get(row.name)
      if (!lease || lease.holder !== body.holder || lease.token !== body.token) return json(res, 423, { error: 'lease does not match', code: 'locked' })
      leases.delete(row.name)
      gates.delete(row.chips[0].alias)
      return json(res, 200, { ok: true })
    }
    if (req.method === 'POST' && url.pathname === '/boards/unqueue') return json(res, 200, { ok: true })
    if (req.method === 'POST' && url.pathname === '/boards/remove') {
      const body = await bodyOf(req)
      const { row, port } = await findPort(body.board)
      const state = loadState()
      const record = state.observed.find(item => item.id === port) ?? state.observed.find(item => item.uid && row.chips[0].serial === item.uid)
      const uid = record?.uid ?? row.chips[0].serial ?? null
      // Removing a board closes its port in nyaterm: the bridge stops sharing it
      // at once and its desktop closes the port's tabs and saves the setting.
      const answer = await sharePort(port, false)
      if (!answer.supported) {
        // An older bridge has no share route: keep the port hidden here until it is shared again.
        state.ignored = [...state.ignored.filter(item => item.id !== port), { id: port, ...(uid ? { uid } : {}), at: Date.now() }]
      }
      state.observed = state.observed.filter(item => item.id !== port && !(uid && item.uid === uid))
      saveState(state)
      leases.delete(row.name)
      gates.delete(port)
      for (const stream of streams.get(port) ?? []) stream.destroy()
      streams.delete(port)
      return json(res, 200, { ok: true })
    }
    if (req.method === 'POST' && url.pathname === '/boards/send') {
      const body = await bodyOf(req)
      const { row, port } = await findPort(body.board)
      const lease = leases.get(row.name)
      if (!lease || lease.holder !== body.holder || lease.token !== body.token) return json(res, 423, { error: 'lease does not match', code: 'locked' })
      const text = String(body.text ?? '') + (body.newline ? '\n' : '')
      await sendInput(port, Buffer.from(text).toString('base64'), `boardlab: ${body.holder}`)
      return json(res, 200, { output: '', matched: false })
    }
    if (req.method === 'GET' && url.pathname === '/boards/console') {
      const { row, port } = await findPort(url.searchParams.get('board'))
      return await streamPort(port, res, 'external', `boardlab: ${row.name}`)
    }
    if (req.method === 'GET' && url.pathname === '/boards/log') {
      const { port } = await findPort(url.searchParams.get('board'))
      try {
        const result = await requestJson('GET', `/v1/ports/${encodePort(port)}/logs${url.searchParams.has('lines') ? `?lines=${encodeURIComponent(url.searchParams.get('lines'))}` : ''}`)
        return json(res, 200, { lines: Array.isArray(result.lines) ? result.lines : [] })
      } catch (error) { if (error.status === 404) return json(res, 200, { lines: [] }); throw error }
    }
    if (req.method === 'GET' && url.pathname === '/boards/fastboot/status') return json(res, 200, { board: url.searchParams.get('board'), present: false, usbPath: null, usbId: null, serial: null, product: null })
    if (req.method === 'POST' && ['/boards/reset', '/boards/fastboot', '/boards/fastboot/command', '/boards/stage', '/boards/boot', '/boards/flash'].includes(url.pathname)) return json(res, 409, { error: 'nyaterm boards support console access only', code: 'conflict' })
    if (req.method === 'POST' && url.pathname === '/console/start') {
      const body = await bodyOf(req)
      const alias = body.alias ?? body.adapter?.link
      if (typeof alias !== 'string' || !(await ports()).some(port => isShared(port) && (port.id === alias || port.alias === alias))) return json(res, 404, { error: 'nyaterm port not found', code: 'not-found' })
      return json(res, 200, { alias })
    }
    if (req.method === 'POST' && url.pathname === '/console/stop') {
      const body = await bodyOf(req)
      for (const stream of streams.get(body.alias) ?? []) stream.destroy()
      return json(res, 200, { ok: true })
    }
    if (req.method === 'POST' && url.pathname === '/console/stop-all') {
      const aliases = [...streams.keys()]
      for (const alias of aliases) for (const stream of streams.get(alias) ?? []) stream.destroy()
      return json(res, 200, { stopped: aliases })
    }
    if (req.method === 'POST' && url.pathname === '/console/gate') {
      const body = await bodyOf(req)
      if (!body.gate) gates.delete(body.alias)
      else gates.set(body.alias, body.gate)
      return json(res, 200, { ok: true })
    }
    if (req.method === 'POST' && url.pathname === '/console/send') {
      const body = await bodyOf(req)
      const gate = gates.get(body.alias)
      if (!gate || gate.token !== body.token) return json(res, 423, { error: 'console input requires the active lease gate', code: 'locked' })
      await sendInput(body.alias, String(body.dataBase64 ?? ''), gate.note)
      return json(res, 200, { ok: true })
    }
    if (req.method === 'GET' && url.pathname === '/console/stream') {
      const alias = url.searchParams.get('alias')
      return await streamPort(alias, res, 'backend', gates.get(alias)?.note ?? 'boardlab')
    }
    return json(res, 404, { error: 'not-found', code: 'not-found' })
  } catch (error) {
    if (!res.headersSent) return json(res, error.status ?? 502, { error: error.message ?? 'nyaterm request failed', code: error.code ?? 'hardware' })
    res.end()
  }
}

if (existsSync(socketPath)) unlinkSync(socketPath)
server.listen(socketPath, () => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: '$/ipcReady', params: { ipcSocket: socketPath } })}\n`))
process.on('SIGTERM', () => { for (const sessions of streams.values()) for (const stream of sessions) stream.destroy(); server.close(() => process.exit(0)) })
