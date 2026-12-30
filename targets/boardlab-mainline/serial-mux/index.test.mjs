import { spawn } from 'node:child_process'
import { request } from 'node:http'
import { createServer } from 'node:net'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { afterEach, describe, expect, it } from 'vitest'
import { encodeMessage, FrameDecoder } from '../../../shared/serial-mux/protocol.mjs'

const children = []
const servers = []
const directories = []

afterEach(async () => {
  for (const child of children.splice(0)) child.kill('SIGTERM')
  for (const server of servers.splice(0)) await new Promise(resolve => server.close(resolve))
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})

async function startAdapter() {
  const home = await mkdtemp(join(tmpdir(), 'serial-mux-adapter-'))
  directories.push(home)
  await mkdir(join(home, 'run'))
  await mkdir(join(home, 'sock'))
  const daemonPath = join(home, 'sock', 'bench.sock')
  const calls = []
  const daemon = createServer(socket => {
    const decoder = new FrameDecoder()
    socket.on('data', chunk => {
      for (const message of decoder.push(chunk)) {
        calls.push(message)
        if (message.type === 'hello') {
          socket.write(Buffer.concat([
            encodeMessage({ type: 'hello_ack', alias: 'bench', device: '/dev/ttyUSB0', baud: 115200, transport: 'serial' }),
            encodeMessage({ type: 'history', lines: ['boot line'] }),
          ]))
          setTimeout(() => socket.write(encodeMessage({ type: 'output', data: Buffer.from('live line\n').toString('base64') })), 40)
        }
        if (message.type === 'gate_set' || message.type === 'gate_clear') socket.write(encodeMessage({ type: 'gate_ack', enabled: message.type === 'gate_set' }))
      }
    })
  })
  daemon.listen(daemonPath)
  await once(daemon, 'listening')
  servers.push(daemon)
  await writeFile(join(home, 'run', 'bench.json'), JSON.stringify({ alias: 'bench', device: '/dev/ttyUSB0', socket: daemonPath }))
  const ipcPath = join(home, 'adapter.sock')
  const child = spawn(process.execPath, ['targets/boardlab-mainline/serial-mux/index.mjs'], {
    cwd: process.cwd(),
    env: { ...process.env, SERIAL_MUX_HOME: home, BOARDLAB_MODULE_SOCKET: ipcPath },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  children.push(child)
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
  expect(announcement.params.ipcSocket).toBe(ipcPath)
  return { ipcPath, calls }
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

describe('serial-mux mainline console adapter', () => {
  it('announces online aliases and accepts only running daemon aliases', async () => {
    const { ipcPath } = await startAdapter()
    const stream = request({ socketPath: ipcPath, path: '/console/events' })
    const payload = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('online event timed out')), 1000)
      stream.on('response', response => response.on('data', chunk => {
        const text = chunk.toString()
        if (text.includes('event: online')) { clearTimeout(timer); response.destroy(); resolve(text) }
      }))
      stream.end()
    })
    expect(payload).toContain('"aliases":["bench"]')
    expect(await ipc(ipcPath, 'POST', '/console/start', { alias: 'missing', adapter: { link: '/dev/ttyUSB1' } })).toMatchObject({ status: 502 })
    expect(await ipc(ipcPath, 'POST', '/console/start', { alias: 'bench', adapter: { link: '/dev/ttyUSB0', device: '/dev/ttyUSB0' } })).toMatchObject({ body: { alias: 'bench' } })
  })

  it('forwards gate and input frames, then streams hello, history and output', async () => {
    const { ipcPath, calls } = await startAdapter()
    expect(await ipc(ipcPath, 'POST', '/console/gate', { alias: 'bench', gate: { token: 'lease-token', note: 'alice' } })).toEqual({ status: 200, body: { ok: true } })
    expect(calls).toContainEqual({ type: 'gate_set', token: 'lease-token', note: 'alice' })
    await ipc(ipcPath, 'POST', '/console/send', { alias: 'bench', token: 'lease-token', dataBase64: Buffer.from('help\n').toString('base64') })
    expect(calls).toContainEqual({ type: 'input', data: Buffer.from('help\n').toString('base64') })

    const requestStream = request({ socketPath: ipcPath, path: '/console/stream?alias=bench&token=lease-token' })
    const events = await new Promise((resolve, reject) => {
      let text = ''
      const timer = setTimeout(() => reject(new Error('console events timed out')), 1500)
      requestStream.on('response', response => response.on('data', chunk => {
        text += chunk.toString()
        if (text.includes(Buffer.from('live line\n').toString('base64'))) { clearTimeout(timer); response.destroy(); resolve(text) }
      }))
      requestStream.on('error', error => { if (error.code !== 'ECONNRESET') reject(error) })
      requestStream.end()
    })
    expect(events).toContain('event: hello')
    expect(events).toContain('event: history\ndata: ["boot line"]')
    expect(events).toContain('event: output')
  })
})
