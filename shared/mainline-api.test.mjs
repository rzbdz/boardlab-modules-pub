import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { afterEach, describe, expect, it } from 'vitest'
import { readBoardLog, requestBoardlab } from './mainline-api.mjs'

const servers = []
const directories = []
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise(resolve => server.close(resolve))
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})

describe('mainline API client', () => {
  it('keeps the configured base path on Unix-socket state and log requests', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mainline-api-'))
    directories.push(directory)
    const socketPath = join(directory, 'boardlab.sock')
    const paths = []
    const server = createServer((request, response) => {
      paths.push(request.url)
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(request.url.endsWith('/api/state') ? { boards: [{ name: 'b1' }] } : { lines: ['boot'] }))
    })
    server.listen(socketPath)
    await once(server, 'listening')
    servers.push(server)
    expect(await readBoardLog(null, { socketPath, basePath: '/boardlab-mainline', listBoards: true })).toEqual(['b1'])
    expect(await readBoardLog('b1', { socketPath, basePath: '/boardlab-mainline' })).toEqual(['boot'])
    expect(paths).toEqual(['/boardlab-mainline/api/state', '/boardlab-mainline/api/log?board=b1&lines=200'])
  })
})
