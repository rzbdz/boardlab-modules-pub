import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const children = []
const directories = []
afterEach(async () => {
  for (const child of children.splice(0)) child.kill('SIGTERM')
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})

describe('mainline module process helper', () => {
  it('registers events, answers actions and MCP tools, and calls a core contract', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'module-process-'))
    directories.push(directory)
    const entry = join(directory, 'index.mjs')
    const helper = fileURLToPath(new URL('./module-process.mjs', import.meta.url))
    await import('node:fs/promises').then(fs => fs.writeFile(entry, `
import { createModuleProcess } from ${JSON.stringify(helper)}
let received = null
let app
app = createModuleProcess({
  events: ['changed'],
  actions: { ping: () => ({ pong: true }), read: () => app.state.get('key'), event: () => received },
  tools: { echo: args => args },
  onEvent: event => { received = event },
})
`))
    const child = spawn(process.execPath, [entry], { stdio: ['pipe', 'pipe', 'pipe'] })
    children.push(child)
    const lines = createInterface({ input: child.stdout })
    const messages = []
    const waiters = []
    lines.on('line', line => {
      const message = JSON.parse(line)
      const waiter = waiters.shift()
      if (waiter) waiter(message)
      else messages.push(message)
    })
    const next = () => messages.length ? Promise.resolve(messages.shift()) : new Promise(resolve => waiters.push(resolve))
    const send = message => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)

    expect(await next()).toMatchObject({ method: '$/subscribeEvents', params: { types: ['changed'] } })
    send({ method: '$/moduleEvent', params: { contract: 'module.events@1', event: { type: 'changed', board: 'b1' } } })
    send({ id: 1, method: 'action/ping' })
    expect(await next()).toMatchObject({ id: 1, result: { pong: true } })
    send({ id: 2, method: 'mcp/call', params: { name: 'echo', arguments: { text: 'fixture' } } })
    expect(await next()).toMatchObject({ id: 2, result: { text: 'fixture' } })
    send({ id: 4, method: 'action/event' })
    expect(await next()).toMatchObject({ id: 4, result: { contract: 'module.events@1', event: { type: 'changed', board: 'b1' } } })
    send({ id: 3, method: 'action/read' })
    const stateRequest = await next()
    expect(stateRequest).toMatchObject({ id: expect.any(Number), method: 'module.state@1/get', params: { input: { key: 'key' } } })
    send({ id: stateRequest.id, result: { value: { stored: true }, present: true, secret: false } })
    expect(await next()).toMatchObject({ id: 3, result: { value: { stored: true }, present: true, secret: false } })
  })
})
