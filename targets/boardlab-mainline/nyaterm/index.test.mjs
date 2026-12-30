import { spawn } from 'node:child_process'
import { createServer, request } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

let upstream
let child
let directory

afterEach(async () => {
  if (child && child.exitCode === null) {
    child.kill('SIGTERM')
    await once(child, 'exit')
  }
  child = null
  if (upstream) await new Promise(resolve => upstream.close(resolve))
  upstream = null
  if (directory) await rm(directory, { recursive: true, force: true })
  directory = null
})

async function startAdapter(options = {}) {
  directory = await mkdtemp(join(tmpdir(), 'nyaterm-adapter-'))
  const inputs = []
  const shares = []
  const sharing = options.sharing !== false
  const ports = [{ id: '/dev/ttyUSB0', device: 'USB console', baud: 115200, state: 'open', ...(sharing ? { shared: true } : {}) }]
  upstream = createServer(async (req, res) => {
    if (req.url === '/v1/ports') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ ports }))
    }
    if (req.method === 'PUT' && req.url === '/v1/ports/%2Fdev%2FttyUSB0/share') {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      if (!sharing) { res.writeHead(404, { 'content-type': 'application/json' }); return res.end('{"error":"missing"}') }
      if (options.shareFails) { res.writeHead(500, { 'content-type': 'application/json' }); return res.end('{"error":"bridge broke"}') }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
      const shared = body.shared === true
      shares.push({ port: '/dev/ttyUSB0', shared })
      ports[0].shared = shared
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ port: '/dev/ttyUSB0', shared }))
    }
    if (req.url?.startsWith('/v1/ports/%2Fdev%2FttyUSB0/logs')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ lines: ['boot line'] }))
    }
    if (req.url === '/v1/ports/%2Fdev%2FttyUSB0/input') {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      inputs.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end('{"ok":true}')
    }
    if (req.url === '/v1/ports/%2Fdev%2FttyUSB0/console?history=1') {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' })
      res.write(`${JSON.stringify({ t: 'hello', device: 'USB console', baud: 115200 })}\n`)
      res.write(`${JSON.stringify({ t: 'history', lines: ['boot line'] })}\n`)
      res.write(`${JSON.stringify({ t: 'o', d: Buffer.from('live line\n').toString('base64') })}\n`)
      return res.end()
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end('{"error":"missing"}')
  })
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const socketPath = join(directory, 'adapter.sock')
  child = spawn(process.execPath, ['targets/boardlab-mainline/nyaterm/index.mjs'], {
    cwd: process.cwd(),
    env: { ...process.env, BOARDLAB_MODULE_CONFIG: JSON.stringify({ url: `http://127.0.0.1:${upstream.address().port}` }), BOARDLAB_MODULE_SOCKET: socketPath },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
  const announcement = await new Promise((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error('adapter did not announce IPC socket')), 3000)
    const poll = setInterval(() => {
      const line = stdout.split('\n').find(value => value.includes('$/ipcReady'))
      if (!line) return
      clearInterval(poll)
      clearTimeout(deadline)
      resolve(JSON.parse(line))
    }, 10)
    child.once('exit', code => { clearInterval(poll); clearTimeout(deadline); reject(new Error(`adapter exited: ${code}`)) })
  })
  expect(announcement.params.ipcSocket).toBe(socketPath)
  return { socketPath, inputs, shares, ports }
}

function ipc(socketPath, method, path, body) {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path, method, headers: body ? { 'content-type': 'application/json' } : {} }, response => {
      const chunks = []
      response.on('data', chunk => chunks.push(chunk))
      response.on('end', () => resolve({ status: response.statusCode, body: chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {} }))
    })
    req.on('error', reject)
    if (body) req.write(JSON.stringify(body))
    req.end()
  })
}

describe('nyaterm mainline adapter', () => {
  it('lists console-only boards and returns logs', async () => {
    const { socketPath } = await startAdapter()
    const listed = await ipc(socketPath, 'GET', '/boards')
    expect(listed.status).toBe(200)
    expect(listed.body.boards[0]).toMatchObject({ name: 'nyaterm-ttyUSB0', remote: { canReset: false, canFastboot: false } })
    expect(await ipc(socketPath, 'GET', '/boards/log?board=nyaterm-ttyUSB0&lines=20')).toMatchObject({ status: 200, body: { lines: ['boot line'] } })
    expect(await ipc(socketPath, 'POST', '/boards/reset', { board: 'nyaterm-ttyUSB0' })).toMatchObject({ status: 409 })
    expect(await ipc(socketPath, 'POST', '/boards/fastboot', { board: 'nyaterm-ttyUSB0' })).toMatchObject({ status: 409 })
  })

  it('requires a matching lease before accepting board input', async () => {
    const { socketPath, inputs } = await startAdapter()
    expect(await ipc(socketPath, 'POST', '/boards/send', { board: 'nyaterm-ttyUSB0', holder: 'alice', text: 'help' })).toMatchObject({ status: 423 })
    const locked = await ipc(socketPath, 'POST', '/boards/lock', { board: 'nyaterm-ttyUSB0', holder: 'alice', purpose: 'console' })
    expect(locked.status).toBe(200)
    expect(locked.body.token).toBeTruthy()
    expect(locked.body.gateToken).toBeTruthy()
    expect(await ipc(socketPath, 'POST', '/boards/send', { board: 'nyaterm-ttyUSB0', holder: 'alice', token: locked.body.token, text: 'help', newline: true })).toMatchObject({ status: 200 })
    expect(inputs).toEqual([{ t: 'i', d: Buffer.from('help\n').toString('base64') }])
    expect(await ipc(socketPath, 'POST', '/boards/unlock', { board: 'nyaterm-ttyUSB0', holder: 'alice', token: locked.body.token })).toMatchObject({ status: 200 })
    expect(await ipc(socketPath, 'POST', '/boards/send', { board: 'nyaterm-ttyUSB0', holder: 'alice', token: locked.body.token, text: 'again' })).toMatchObject({ status: 423 })
  })

  it('lists only shared ports and keeps an unplugged port as an offline board', async () => {
    const { socketPath, ports } = await startAdapter()
    expect((await ipc(socketPath, 'GET', '/boards')).body.boards).toHaveLength(1)
    // Closed in nyaterm: still listed by the bridge (shared:false), not a board.
    ports[0].shared = false
    expect((await ipc(socketPath, 'GET', '/boards')).body.boards).toEqual([])
    expect(await ipc(socketPath, 'POST', '/console/start', { alias: '/dev/ttyUSB0' })).toMatchObject({ status: 404 })
    ports[0].shared = true
    expect((await ipc(socketPath, 'GET', '/boards')).body.boards).toHaveLength(1)
    // Unplugged: stays listed offline, then comes back online.
    ports.splice(0, 1)
    const offline = (await ipc(socketPath, 'GET', '/boards')).body.boards
    expect(offline).toHaveLength(1)
    expect(offline[0]).toMatchObject({ name: 'nyaterm-ttyUSB0', mode: 'unknown', remote: { connected: false } })
    expect(offline[0].chips[0]).toMatchObject({ alias: '/dev/ttyUSB0', online: false })
    ports.push({ id: '/dev/ttyUSB0', device: 'USB console', baud: 115200, state: 'closed', shared: true })
    const online = (await ipc(socketPath, 'GET', '/boards')).body.boards
    expect(online[0]).toMatchObject({ mode: 'normal', remote: { connected: true } })
    expect(online[0].chips[0]).toMatchObject({ alias: '/dev/ttyUSB0', online: true })
  })

  it('removes a board by closing its port through the bridge', async () => {
    const { socketPath, ports, shares } = await startAdapter()
    await ipc(socketPath, 'GET', '/boards')
    expect(await ipc(socketPath, 'POST', '/boards/remove', { board: 'nyaterm-ttyUSB0', holder: 'alice' })).toMatchObject({ status: 200, body: { ok: true } })
    expect(shares).toEqual([{ port: '/dev/ttyUSB0', shared: false }])
    expect(ports[0].shared).toBe(false)
    expect((await ipc(socketPath, 'GET', '/boards')).body.boards).toEqual([])
    // A bridge that cannot close the port leaves the board in place.
    const failing = await startAdapter({ shareFails: true })
    expect(await ipc(failing.socketPath, 'POST', '/boards/remove', { board: 'nyaterm-ttyUSB0', holder: 'alice' })).toMatchObject({ status: 502 })
    expect((await ipc(failing.socketPath, 'GET', '/boards')).body.boards).toHaveLength(1)
  })

  it('hides a removed port on an older bridge that has no share route', async () => {
    const { socketPath, shares } = await startAdapter({ sharing: false })
    await ipc(socketPath, 'GET', '/boards')
    expect(await ipc(socketPath, 'POST', '/boards/remove', { board: 'nyaterm-ttyUSB0', holder: 'alice' })).toMatchObject({ status: 200, body: { ok: true } })
    expect(shares).toEqual([])
    expect((await ipc(socketPath, 'GET', '/boards')).body.boards).toEqual([])
  })

  it('gates console-backend input and forwards console history and output as SSE', async () => {
    const { socketPath, inputs } = await startAdapter()
    expect(await ipc(socketPath, 'POST', '/console/send', { alias: '/dev/ttyUSB0', token: 'wrong', dataBase64: 'aGk=' })).toMatchObject({ status: 423 })
    expect(await ipc(socketPath, 'POST', '/console/gate', { alias: '/dev/ttyUSB0', gate: { token: 'gate', note: 'alice' } })).toMatchObject({ status: 200 })
    expect(await ipc(socketPath, 'POST', '/console/send', { alias: '/dev/ttyUSB0', token: 'gate', dataBase64: 'aGk=' })).toMatchObject({ status: 200 })
    expect(inputs.at(-1)).toEqual({ t: 'i', d: 'aGk=' })
    const response = await new Promise((resolve, reject) => {
      const req = request({ socketPath, path: '/boards/console?board=nyaterm-ttyUSB0' }, result => {
        const chunks = []
        result.on('data', chunk => chunks.push(chunk))
        result.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
      })
      req.on('error', reject)
      req.end()
    })
    expect(response).toContain('event: hello')
    expect(response).toContain('event: history\ndata: ["boot line"]')
    expect(response).toContain('event: output\ndata: "live line\\n"')
  })
})
