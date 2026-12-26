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

async function startAdapter() {
  directory = await mkdtemp(join(tmpdir(), 'nyaterm-adapter-'))
  const inputs = []
  upstream = createServer(async (req, res) => {
    if (req.url === '/v1/ports') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ ports: [{ id: '/dev/ttyUSB0', device: 'USB console', baud: 115200, state: 'open' }] }))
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
  return { socketPath, inputs }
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
