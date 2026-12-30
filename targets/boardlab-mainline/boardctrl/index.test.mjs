import { spawn } from 'node:child_process'
import { createServer, request } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { afterEach, describe, expect, it } from 'vitest'

const children = []
const servers = []
const directories = []

afterEach(async () => {
  for (const child of children.splice(0)) child.kill('SIGTERM')
  for (const server of servers.splice(0)) await new Promise(resolve => server.close(resolve))
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})

async function startAdapter() {
  const calls = []
  const upstream = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
    calls.push({ method: req.method, url: req.url, body })
    const url = new URL(req.url, 'http://fixture')
    if (url.pathname.endsWith('/dut/console') && !body.lease) {
      res.writeHead(403, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ ok: false, error: { code: 'forbidden', message: 'lease required' } }))
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    const result = url.pathname.endsWith('/dut/list')
      ? [{ id: 'dut-a', host: 'fixture', board: 'K1', soc: 'k1', console: 's1', control: 'gpio', usb: '2-1.2', slot_online: true }]
      : url.pathname.endsWith('/dut/status')
        ? { id: 'dut-a', stage: 'fastboot', slot_online: true, lease: { holder: 'alice', purpose: 'fixture', acquired: '2026-12-26T00:00:00Z', token: 'secret-lease' } }
      : url.pathname.endsWith('/dut/acquire')
        ? { dut: 'dut-a', host: 'fixture', token: 'remote-lease-token', holder: body.holder, purpose: body.purpose }
        : url.pathname.endsWith('/dut/present')
          ? { dut: 'dut-a', usb: '2-1.2', present: true, fastboot: { serial: 'serial-a', product: 'fake-k1' } }
          : url.pathname.endsWith('/dut/log')
            ? { lines: ['boot one', 'boot two'] }
            : url.pathname.endsWith('/dut/console')
              ? { output: `ran: ${body.cmd}`, matched: true }
              : { ok: true }
    res.end(JSON.stringify({ ok: true, result }))
  })
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  servers.push(upstream)
  const directory = await mkdtemp(join(tmpdir(), 'boardctrl-adapter-'))
  directories.push(directory)
  const socketPath = join(directory, 'adapter.sock')
  const child = spawn(process.execPath, ['targets/boardlab-mainline/boardctrl/index.mjs'], {
    cwd: process.cwd(),
    env: { ...process.env, BOARDCTRL_URL: `http://127.0.0.1:${upstream.address().port}`, BOARDLAB_MODULE_SOCKET: socketPath },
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
      clearInterval(poll); clearTimeout(deadline); resolve(JSON.parse(line))
    }, 10)
    child.once('exit', code => { clearInterval(poll); clearTimeout(deadline); reject(new Error(`adapter exited: ${code}`)) })
  })
  expect(announcement.params.ipcSocket).toBe(socketPath)
  return { socketPath, calls }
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

describe('boardctrl mainline adapter process', () => {
  it('returns generic boards and fastboot status from boardctrld', async () => {
    const { socketPath } = await startAdapter()
    const list = await ipc(socketPath, 'GET', '/boards')
    expect(list.body.boards[0]).toMatchObject({ name: 'dut-a', source: 'remote', mode: 'fastboot', lease: { holder: 'alice' }, remote: { remoteBoard: 'dut-a' } })
    expect(JSON.stringify(list.body)).not.toContain('secret-lease')
    expect(list.body.boards[0].chips[0]).toMatchObject({ alias: 's1', online: true, downloadUsbPath: '2-1.2' })
    expect((await ipc(socketPath, 'GET', '/boards/fastboot/status?board=dut-a')).body).toMatchObject({ board: 'dut-a', present: true, usbPath: '2-1.2' })
    expect((await ipc(socketPath, 'GET', '/boards/log?board=dut-a&lines=2')).body.lines).toEqual(['boot one', 'boot two'])
  })

  it('delegates lease and reset operations and rejects console input without the lease gate', async () => {
    const { socketPath, calls } = await startAdapter()
    const locked = await ipc(socketPath, 'POST', '/boards/lock', { board: 'dut-a', holder: 'user:alice', purpose: 'test', queue: 'none' })
    expect(locked.body).toMatchObject({ token: 'remote-lease-token', gateToken: 'remote-lease-token', lease: { board: 'dut-a', holder: 'boardlab:user:alice' } })
    expect(await ipc(socketPath, 'POST', '/boards/send', { board: 'dut-a', text: 'help\n' })).toMatchObject({ status: 403, body: { code: 'forbidden' } })
    expect((await ipc(socketPath, 'POST', '/console/send', { alias: 's1', dataBase64: Buffer.from('help\n').toString('base64'), token: 'wrong' })).status).toBe(423)
    await ipc(socketPath, 'POST', '/console/gate', { alias: 's1', gate: { token: locked.body.gateToken, note: 'user:alice' } })
    const sent = await ipc(socketPath, 'POST', '/console/send', { alias: 's1', dataBase64: Buffer.from('help\n').toString('base64'), token: locked.body.gateToken })
    expect(sent.body).toMatchObject({ output: 'ran: help\n', matched: true })
    await ipc(socketPath, 'POST', '/boards/reset', { board: 'dut-a', holder: 'user:alice', token: locked.body.token })
    await ipc(socketPath, 'POST', '/boards/fastboot', { board: 'dut-a', holder: 'user:alice', token: locked.body.token })
    await ipc(socketPath, 'POST', '/boards/unlock', { board: 'dut-a', holder: 'user:alice', token: locked.body.token })
    expect(calls.filter(call => call.url?.includes('/dut/reset')).map(call => call.body.fdl)).toEqual([false, true])
    expect(calls.find(call => call.url?.includes('/dut/release'))?.body.lease).toBe('remote-lease-token')
  })

  it('announces console history over SSE and denies queued locks the remote host cannot honor', async () => {
    const { socketPath } = await startAdapter()
    const stream = request({ socketPath, path: '/boards/console?board=dut-a&die=s1' })
    const events = await new Promise((resolve, reject) => {
      let text = ''
      stream.on('response', response => {
        response.setEncoding('utf8')
        response.on('data', chunk => {
          text += chunk
          if (text.includes('event: history')) { response.destroy(); resolve(text) }
        })
      })
      stream.on('error', error => { if (error.code !== 'ECONNRESET') reject(error) })
      stream.end()
    })
    expect(events).toContain('event: hello')
    expect(events).toContain('event: history')
    const queued = await ipc(socketPath, 'POST', '/boards/lock', { board: 'dut-a', holder: 'user:alice', purpose: 'test', queue: 'wait' })
    expect(queued).toMatchObject({ status: 409, body: { code: 'conflict' } })
  })
})
