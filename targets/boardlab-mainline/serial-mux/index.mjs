import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { existsSync, readFileSync, readdirSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { encodeMessage, FrameDecoder } from '../../../shared/serial-mux/protocol.mjs'

const config = (() => { try { return JSON.parse(process.env.BOARDLAB_MODULE_CONFIG ?? '{}') } catch { return {} } })()
const home = config.home || process.env.SERIAL_MUX_HOME || join(homedir(), '.serial-mux')
const socketPath = process.env.BOARDLAB_MODULE_SOCKET || join(process.env.BOARDS_MODULE_DATA_DIR || '/tmp', 'serial-mux.sock')
const server = createServer((req, res) => { void route(req, res) })
const streams = new Map()
const runSerialMux = promisify(execFile)

const json = (res, status, value) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)) }
const aliasPath = alias => join(home, 'sock', `${alias}.sock`)
const safeAlias = value => typeof value === 'string' && /^[A-Za-z0-9_.-]+$/.test(value)
const runDir = join(home, 'run')
const aliases = () => !existsSync(runDir) ? [] : readdirSync(runDir, { withFileTypes: true }).filter(file => file.isFile() && file.name.endsWith('.json')).flatMap(file => {
  try {
    const record = JSON.parse(readFileSync(join(home, 'run', file.name), 'utf8'))
    return safeAlias(record.alias) && existsSync(aliasPath(record.alias)) ? [record.alias] : []
  } catch { return [] }
})
const records = () => !existsSync(runDir) ? [] : readdirSync(runDir, { withFileTypes: true }).filter(file => file.isFile() && file.name.endsWith('.json')).flatMap(file => {
  try { return [JSON.parse(readFileSync(join(home, 'run', file.name), 'utf8'))] } catch { return [] }
})
const run = args => runSerialMux(process.env.SERIAL_MUX_BIN || 'serial-mux', args, { timeout: 15000 })
async function startAlias(adapter, alias) {
  if (!safeAlias(alias) || alias.length > 64) throw Object.assign(new Error(`invalid serial-mux alias: ${alias}`), { status: 400 })
  if (!adapter || typeof adapter.link !== 'string' || !adapter.link) throw Object.assign(new Error('serial adapter link is required'), { status: 400 })
  const port = (adapter.usbInterface || adapter.usbPath || '').replace(/^\d+-/, '')
  for (const record of records()) {
    const segments = typeof record.usb_port === 'string' ? record.usb_port.split('/') : []
    const samePort = record.device === adapter.device || record.device === adapter.link
      || Boolean(port && segments.some(segment => adapter.usbInterface ? segment === `usb-${port}` : segment.includes(`usb-${port}`)))
    if (record.alias === alias && samePort && existsSync(aliasPath(alias))) return alias
    if (samePort || record.alias === alias) await run(['stop', String(record.alias)])
  }
  await run(['start', '--alias', alias, '--baud', String(Number(adapter.baud) || 115200), adapter.link])
  for (let attempt = 0; attempt < 50 && !existsSync(aliasPath(alias)); attempt++) await new Promise(resolve => setTimeout(resolve, 100))
  if (!existsSync(aliasPath(alias))) throw Object.assign(new Error(`serial-mux ${alias} did not create a socket`), { status: 502 })
  return alias
}
async function stopAlias(alias) {
  for (const socket of streams.get(alias) || []) socket.destroy()
  streams.delete(alias)
  if (records().some(record => record.alias === alias)) await run(['stop', alias])
}

async function bodyOf(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
}

function open(alias, token) {
  if (!safeAlias(alias)) return Promise.reject(Object.assign(new Error('invalid serial-mux alias'), { status: 400 }))
  const path = aliasPath(alias)
  if (!existsSync(path)) return Promise.reject(Object.assign(new Error(`serial-mux daemon is not running: ${alias}`), { status: 404 }))
  const socket = connect(path)
  const decoder = new FrameDecoder()
  return new Promise((resolve, reject) => {
    let hello = null
    let history = []
    let settled = false
    const timer = setTimeout(() => finish(new Error(`serial-mux ${alias} handshake timed out`)), 5000)
    const finish = error => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) { socket.destroy(); reject(error) }
      else resolve({ socket, hello, history })
    }
    socket.on('error', finish)
    socket.on('close', () => { if (!settled) finish(new Error(`serial-mux ${alias} closed`)) })
    socket.on('connect', () => socket.write(encodeMessage({ type: 'hello', interactive: false, ...(token ? { token } : {}) })))
    socket.on('data', chunk => {
      let messages
      try { messages = decoder.push(chunk) } catch (error) { return finish(error) }
      for (const message of messages) {
        if (message.type === 'hello_ack') hello = message
        if (message.type === 'history' && hello) { history = Array.isArray(message.lines) ? message.lines : []; finish() }
        if (message.type === 'error') finish(new Error(String(message.message || 'serial-mux error')))
      }
    })
  })
}

async function gate(alias, value) {
  const { socket } = await open(alias)
  const decoder = new FrameDecoder()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => done(new Error('serial-mux gate acknowledgement timed out')), 5000)
    const done = error => { clearTimeout(timer); socket.destroy(); error ? reject(error) : resolve() }
    socket.on('error', done)
    socket.on('data', chunk => {
      let messages
      try { messages = decoder.push(chunk) } catch (error) { return done(error) }
      for (const message of messages) {
        if (message.type === 'gate_ack') return done()
        if (message.type === 'error') return done(new Error(String(message.message || 'serial-mux gate failed')))
      }
    })
    socket.write(encodeMessage(value ? { type: 'gate_set', token: value.token, note: value.note } : { type: 'gate_clear' }))
  })
}

function sse(res, event, data) { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`) }

async function stream(alias, token, res) {
  const { socket, hello, history } = await open(alias, token)
  const sessions = streams.get(alias) || new Set()
  sessions.add(socket)
  streams.set(alias, sessions)
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
  sse(res, 'hello', { alias, device: hello.device ?? null, baud: Number(hello.baud) || 115200, transport: 'serial-mux' })
  sse(res, 'history', history)
  const decoder = new FrameDecoder()
  let closed = false
  const close = () => { if (closed) return; closed = true; sessions.delete(socket); if (!sessions.size) streams.delete(alias); socket.destroy() }
  res.on('close', close)
  socket.on('error', error => { if (!closed) sse(res, 'lost', { reason: error.message }); close() })
  socket.on('close', close)
  socket.on('data', chunk => {
    try {
      for (const message of decoder.push(chunk)) {
        if (message.type === 'history') sse(res, 'history', Array.isArray(message.lines) ? message.lines : [])
        if (message.type === 'output') sse(res, 'output', { dataBase64: String(message.data || ''), ...(typeof message.ts === 'number' ? { at: Math.round(message.ts * 1000) } : {}) })
        if (message.type === 'serial_lost') { sse(res, 'lost', { reason: message.reason || 'serial lost' }); close() }
      }
    } catch (error) { sse(res, 'lost', { reason: error.message }); close() }
  })
}

async function route(req, res) {
  try {
    const url = new URL(req.url || '/', 'http://module')
    if (req.method === 'GET' && url.pathname === '/console/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
      const publish = () => { if (!res.destroyed) sse(res, 'online', { aliases: aliases() }) }
      publish()
      const timer = setInterval(publish, 2000)
      timer.unref()
      res.on('close', () => clearInterval(timer))
      return
    }
    if (req.method === 'POST' && url.pathname === '/console/start') {
      const body = await bodyOf(req)
      const alias = await startAlias(body.adapter, body.alias)
      return json(res, 200, { alias })
    }
    if (req.method === 'POST' && url.pathname === '/console/stop') {
      const body = await bodyOf(req)
      await stopAlias(body.alias)
      return json(res, 200, { ok: true })
    }
    if (req.method === 'POST' && url.pathname === '/console/stop-all') {
      const stopped = aliases()
      for (const alias of stopped) await stopAlias(alias)
      return json(res, 200, { stopped })
    }
    if (req.method === 'POST' && url.pathname === '/console/gate') {
      const body = await bodyOf(req)
      await gate(body.alias, body.gate)
      return json(res, 200, { ok: true })
    }
    if (req.method === 'POST' && url.pathname === '/console/send') {
      const body = await bodyOf(req)
      const { socket } = await open(body.alias, body.token)
      socket.write(encodeMessage({ type: 'input', data: String(body.dataBase64 || '') }))
      socket.end()
      return json(res, 200, { ok: true })
    }
    if (req.method === 'GET' && url.pathname === '/console/stream') return await stream(url.searchParams.get('alias'), url.searchParams.get('token'), res)
    return json(res, 404, { error: 'not-found', code: 'not-found' })
  } catch (error) {
    if (!res.headersSent) return json(res, error.status || 502, { error: error.message || 'serial-mux request failed', code: error.status === 404 ? 'not-found' : error.status === 400 ? 'invalid' : 'hardware' })
    res.end()
  }
}

if (existsSync(socketPath)) unlinkSync(socketPath)
server.listen(socketPath, () => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: '$/ipcReady', params: { ipcSocket: socketPath } })}\n`))
process.on('SIGTERM', () => { for (const sessions of streams.values()) for (const socket of sessions) socket.destroy(); server.close(() => process.exit(0)) })
