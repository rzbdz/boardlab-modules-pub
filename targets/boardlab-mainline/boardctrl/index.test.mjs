import { spawn } from 'node:child_process'
import { createServer, request } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { afterEach, describe, expect, it } from 'vitest'

const children = []
const servers = []

afterEach(async () => {
  for (const child of children.splice(0)) child.kill('SIGTERM')
  for (const server of servers.splice(0)) await new Promise(resolve => server.close(resolve))
})

describe('boardctrl mainline adapter process', () => {
  it('announces its IPC socket and returns generic boards from boardctrld', async () => {
    const upstream = createServer((req, res) => {
      expect(req.url).toBe('/api/v1/dut/list')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, result: [{ id: 'dut-a', host: 'fixture', board: 'K1', soc: 'k1', console: 's1', control: 'human' }] }))
    })
    upstream.listen(0, '127.0.0.1')
    await once(upstream, 'listening')
    servers.push(upstream)
    const directory = await mkdtemp(join(tmpdir(), 'boardctrl-adapter-'))
    const socketPath = join(directory, 'adapter.sock')
    const child = spawn(process.execPath, ['targets/boardlab-mainline/boardctrl/index.mjs'], {
      cwd: process.cwd(),
      env: { ...process.env, BOARDCTRL_URL: `http://127.0.0.1:${upstream.address().port}`, BOARDLAB_MODULE_SOCKET: socketPath },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    children.push(child)
    let stdout = ''
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
    await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('adapter did not announce IPC socket')), 3000)
      const poll = setInterval(() => {
        const line = stdout.split('\n').find(value => value.includes('$/ipcReady'))
        if (!line) return
        clearInterval(poll); clearTimeout(deadline); resolve(JSON.parse(line))
      }, 10)
      child.once('exit', code => { clearInterval(poll); clearTimeout(deadline); reject(new Error(`adapter exited: ${code}`)) })
    }).then(async announcement => {
      expect(announcement.params.ipcSocket).toBe(socketPath)
      const body = await new Promise((resolve, reject) => {
        const req = request({ socketPath, path: '/boards', method: 'GET' }, response => {
          const chunks = []
          response.on('data', chunk => chunks.push(chunk))
          response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }))
        })
        req.on('error', reject)
        req.end()
      })
      expect(body.status).toBe(200)
      expect(body.body.boards[0]).toMatchObject({ name: 'dut-a', source: 'remote', remote: { remoteBoard: 'dut-a' } })
      expect(body.body.boards[0].chips[0]).toMatchObject({ alias: 's1', online: false })
    })
    await rm(directory, { recursive: true, force: true })
  })
})
