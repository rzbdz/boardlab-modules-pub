import { createServer, request } from 'node:http'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { existsSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { normalizeList } from '../../../shared/boardctrl/normalize.mjs'

const config = (() => {
  try { return JSON.parse(process.env.BOARDLAB_MODULE_CONFIG ?? '{}') } catch { return {} }
})()
const upstreamAddress = process.env.BOARDCTRL_URL ?? config.url ?? 'http://127.0.0.1:8765'
let upstream = null
let tunnel = null
const token = process.env.BOARDCTRL_TOKEN ?? config.token ?? ''
const socketPath = process.env.BOARDLAB_MODULE_SOCKET ?? join(process.env.BOARDS_MODULE_DATA_DIR ?? '/tmp', 'boardctrl.sock')
const gates = new Map()
const startedAliases = new Set()
const pathFor = path => path.startsWith('/api/v1/') ? path : `/api/v1${path}`
const json = (res, status, value) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)) }
const routeError = error => {
  const code = String(error?.code ?? '')
  const status = ({ 'not-found': 404, not_found: 404, invalid: 400, forbidden: 403, locked: 423, conflict: 409 })[code] ?? 502
  return { status, body: { error: error?.message ?? 'boardctrld request failed', code: status === 502 ? 'hardware' : code.replaceAll('_', '-') } }
}
function upstreamRequest(method, path, body, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    if (!upstream) return reject(new Error('boardctrld connection is not configured'))
    const req = request({ protocol: upstream.protocol, hostname: upstream.hostname, port: upstream.port, method, path: pathFor(path), headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) } }, response => {
      const chunks = []; response.on('data', chunk => chunks.push(chunk)); response.on('end', () => resolve({ status: response.statusCode ?? 500, headers: response.headers, text: Buffer.concat(chunks).toString('utf8') }))
    })
    req.setTimeout(timeoutMs, () => req.destroy(new Error('boardctrld request timed out')))
    req.on('error', reject)
    if (body) req.write(JSON.stringify(body))
    req.end()
  })
}
async function call(method, path, body, timeoutMs = 30000) {
  const response = await upstreamRequest(method, path, body, timeoutMs)
  let envelope
  try { envelope = response.text ? JSON.parse(response.text) : {} } catch { envelope = {} }
  if (response.status >= 400 || envelope?.ok === false) {
    const error = envelope?.error ?? {}
    const mapped = routeError(typeof error === 'object' ? error : { message: String(error) })
    throw Object.assign(new Error(mapped.body.error), { status: mapped.status, code: mapped.body.code })
  }
  return envelope?.result ?? envelope
}
async function listBoards() {
  const summaries = await call('GET', '/dut/list')
  const items = Array.isArray(summaries) ? summaries : []
  const details = new Map(await Promise.all(items.map(async item => {
    try { return [item.id, await boardStatus(item.id)] }
    catch { return [item.id, {}] }
  })))
  return normalizeList(summaries, details)
}
async function findBoard(name) {
  const board = (await listBoards()).find(item => item.name === name || item.chips.some(chip => chip.alias === name))
  if (!board) throw Object.assign(new Error(`board not found: ${name}`), { status: 404, code: 'not-found' })
  return board
}
async function boardStatus(name) { return call('GET', `/dut/status?dut=${encodeURIComponent(name)}`) }
async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
}
function sendSse(res, event, value) { res.write(`event: ${event}\ndata: ${JSON.stringify(value)}\n\n`) }
async function consoleStream(res, boardName, alias) {
  const board = await findBoard(boardName ?? alias)
  const consoleAlias = alias ?? board.chips[0]?.alias
  if (!consoleAlias || !board.chips.some(chip => chip.alias === consoleAlias)) throw Object.assign(new Error('board has no configured console'), { status: 404, code: 'not-found' })
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
  sendSse(res, 'hello', { alias: consoleAlias, device: null, baud: 115200, transport: 'boardctrl' })
  let previous = []
  let initialized = false
  let stopped = false
  res.on('close', () => { stopped = true })
  const poll = async () => {
    try {
      const result = await call('GET', `/dut/log?dut=${encodeURIComponent(board.name)}&lines=200`)
      const lines = Array.isArray(result.lines) ? result.lines.map(String) : []
      if (!initialized) { sendSse(res, 'history', lines); initialized = true }
      else {
        let overlap = Math.min(previous.length, lines.length)
        while (overlap > 0 && previous.slice(-overlap).some((line, index) => line !== lines[index])) overlap--
        if (overlap < lines.length) sendSse(res, 'output', lines.slice(overlap).join('\n') + '\n')
      }
      previous = lines
    } catch (error) {
      if (!previous.length) sendSse(res, 'history', [])
      sendSse(res, 'closed', error instanceof Error ? error.message : String(error))
      stopped = true
      res.end()
      return
    }
    if (!stopped) setTimeout(poll, 750).unref()
  }
  await poll()
}
async function controlRequest(path, body, extra = {}) {
  const board = await findBoard(body.board)
  const result = await call('POST', path, { dut: board.name, ...extra, ...(body.token ? { lease: body.token } : {}) }, 120000)
  return { board, result }
}
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://module')
    if (req.method === 'GET' && url.pathname === '/boards') return json(res, 200, { boards: await listBoards() })
    if (req.method === 'GET' && url.pathname === '/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
      let closed = false
      let previous = ''
      res.on('close', () => { closed = true })
      const poll = async () => {
        try {
          const snapshot = JSON.stringify(await listBoards())
          if (snapshot !== previous) { previous = snapshot; sendSse(res, 'changed', {}) }
        } catch {}
        if (!closed) setTimeout(poll, 2000).unref()
      }
      void poll()
      return
    }
    if (req.method === 'GET' && url.pathname === '/boards/console') return await consoleStream(res, url.searchParams.get('board'), url.searchParams.get('die') ?? undefined)
    if (req.method === 'GET' && url.pathname === '/console/stream') return await consoleStream(res, undefined, url.searchParams.get('alias') ?? undefined)
    if (req.method === 'POST' && url.pathname === '/boards/lock') {
      const body = await readBody(req)
      if (body.queue && body.queue !== 'none') return json(res, 409, { error: 'boardctrld does not provide a queue for this board' , code: 'conflict' })
      const board = await findBoard(body.board)
      const acquired = await call('POST', '/dut/acquire', { dut: board.name, holder: `boardlab:${body.holder}`, purpose: body.purpose, ttl: 3600 })
      const lease = { id: randomUUID(), board: board.name, holder: acquired.holder, purpose: acquired.purpose ?? body.purpose, startedAt: new Date().toISOString(), status: 'held', endedAt: null, endReason: null }
      return json(res, 200, { lease, token: acquired.token, gateToken: acquired.token, queued: null })
    }
    if (req.method === 'POST' && !url.pathname.startsWith('/console/')) {
      const body = await readBody(req)
      if (url.pathname === '/boards/unqueue') return json(res, 200, {})
      if (url.pathname === '/boards/unlock') { await controlRequest('/dut/release', body, { force: false }); return json(res, 200, {}) }
      if (url.pathname === '/boards/reset') { await controlRequest('/dut/reset', body, { fdl: false }); return json(res, 200, {}) }
      if (url.pathname === '/boards/fastboot') { await controlRequest('/dut/reset', body, { fdl: true }); return json(res, 200, {}) }
      if (url.pathname === '/boards/send') {
        const board = await findBoard(body.board)
        const result = await call('POST', '/dut/console', { dut: board.name, lease: body.token ?? null, cmd: String(body.text ?? ''), expect: body.wait, timeout: Math.ceil((body.timeoutMs ?? 15000) / 1000) }, Math.min((body.timeoutMs ?? 15000) + 15000, 320000))
        return json(res, 200, { output: String(result.output ?? ''), matched: Boolean(result.matched) })
      }
      if (url.pathname === '/boards/fastboot/command') return json(res, 501, { error: 'fastboot command passthrough is not implemented', code: 'hardware' })
      return json(res, 404, { error: 'not-found', code: 'not-found' })
    }
    if (req.method === 'GET' && url.pathname === '/boards/log') {
      const board = await findBoard(url.searchParams.get('board') ?? '')
      const result = await call('GET', `/dut/log?dut=${encodeURIComponent(board.name)}&lines=${encodeURIComponent(url.searchParams.get('lines') ?? '200')}`)
      return json(res, 200, { lines: Array.isArray(result.lines) ? result.lines : [] })
    }
    if (req.method === 'GET' && url.pathname === '/boards/fastboot/status') {
      const board = await findBoard(url.searchParams.get('board') ?? '')
      const status = await call('GET', `/dut/present?dut=${encodeURIComponent(board.name)}`)
      return json(res, 200, { board: board.name, die: url.searchParams.get('die') ?? 'die0', present: Boolean(status.present), usbPath: status.usb || null, usbId: status.fastboot?.serial ?? null, serial: status.fastboot?.serial ?? null, product: status.fastboot?.product ?? null })
    }
    if (req.method === 'GET' && url.pathname === '/console/events') {
      const boards = await listBoards()
      const aliases = boards.flatMap(board => board.chips.filter(chip => chip.online).map(chip => chip.alias).filter(Boolean))
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
      sendSse(res, 'online', { aliases })
      const timer = setInterval(async () => { try { sendSse(res, 'online', { aliases: (await listBoards()).flatMap(board => board.chips.filter(chip => chip.online).map(chip => chip.alias).filter(Boolean)) }) } catch {} }, 2000)
      res.on('close', () => clearInterval(timer))
      return
    }
    if (req.method === 'POST' && url.pathname.startsWith('/console/')) {
      const body = await readBody(req)
      if (url.pathname === '/console/start') { await findBoard(body.alias); startedAliases.add(body.alias); return json(res, 200, { alias: body.alias }) }
      if (url.pathname === '/console/stop') { startedAliases.delete(body.alias); gates.delete(body.alias); return json(res, 200, {}) }
      if (url.pathname === '/console/stop-all') { const stopped = [...startedAliases]; startedAliases.clear(); gates.clear(); return json(res, 200, { stopped }) }
      if (url.pathname === '/console/gate') { if (body.gate?.token) gates.set(body.alias, body.gate); else gates.delete(body.alias); return json(res, 200, {}) }
      if (url.pathname === '/console/send') {
        const gate = gates.get(body.alias)
        if (!gate || body.token !== gate.token) return json(res, 423, { error: 'board console input requires the active lease', code: 'locked' })
        const board = await findBoard(body.alias)
        const result = await call('POST', '/dut/console', { dut: board.name, lease: gate.token, cmd: Buffer.from(String(body.dataBase64 ?? ''), 'base64').toString('utf8') }, 30000)
        return json(res, 200, { output: result.output ?? '', matched: Boolean(result.matched) })
      }
    }
    return json(res, 404, { error: 'not-found', code: 'not-found' })
  } catch (error) {
    const status = Number(error?.status) || 502
    return json(res, status, { error: error instanceof Error ? error.message : String(error), code: error?.code ?? 'hardware' })
  }
})
async function configureUpstream() {
  const rawAddress = upstreamAddress.startsWith('boardctrld+') ? upstreamAddress.slice('boardctrld+'.length) : upstreamAddress
  const address = new URL(rawAddress)
  if (address.protocol === 'http:') { upstream = address; return }
  if (address.protocol !== 'ssh:' || !address.hostname) throw new Error('Boardctrl URL must use http:// or boardctrld+ssh://')
  const portProbe = createServer()
  await new Promise((resolve, reject) => { portProbe.once('error', reject); portProbe.listen(0, '127.0.0.1', resolve) })
  const localPort = portProbe.address().port
  await new Promise((resolve, reject) => portProbe.close(error => error ? reject(error) : resolve()))
  const remotePort = Number(address.port || 8765)
  const target = `${address.username || 'root'}@${address.hostname}`
  const args = ['-N', '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes', '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=30', '-L', `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`]
  if (config.sshKey) args.push('-i', config.sshKey, '-o', 'IdentitiesOnly=yes')
  if (address.password) throw new Error('password SSH URLs are not supported; configure an SSH key')
  args.push(target)
  tunnel = spawn(process.env.BOARDCTRL_SSH ?? 'ssh', args, { stdio: 'ignore' })
  await new Promise((resolve, reject) => {
    const deadline = Date.now() + 12000
    const probe = () => {
      if (tunnel?.exitCode !== null && tunnel?.exitCode !== undefined) return reject(new Error(`SSH tunnel exited with code ${tunnel.exitCode}`))
      const req = request({ host: '127.0.0.1', port: localPort, path: '/api/v1/health', timeout: 750 }, response => {
        response.resume()
        if ((response.statusCode ?? 500) < 500) return resolve()
        retry()
      })
      req.on('error', retry)
      req.on('timeout', () => req.destroy())
      req.end()
    }
    const retry = () => {
      if (Date.now() >= deadline) return reject(new Error('SSH tunnel did not reach boardctrld'))
      setTimeout(probe, 200)
    }
    tunnel?.once('error', reject)
    probe()
  })
  upstream = new URL(`http://127.0.0.1:${localPort}`)
}
await configureUpstream()
if (existsSync(socketPath)) unlinkSync(socketPath)
server.listen(socketPath, () => { process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: '$/ipcReady', params: { ipcSocket: socketPath } })}\n`) })
process.on('SIGTERM', () => { tunnel?.kill('SIGTERM'); server.close(() => process.exit(0)) })
