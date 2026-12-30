import { createServer } from 'node:http'
import { once } from 'node:events'
import { afterEach, describe, expect, it } from 'vitest'
import { encodePort, requestText, setPortShared } from './client.mjs'

let server
afterEach(async () => { if (server) await new Promise(resolve => server.close(resolve)); server = null })

describe('nyaterm shared HTTP protocol', () => {
  it('encodes a port id as one URL path segment', () => {
    expect(encodePort('/dev/ttyUSB0')).toBe('%2Fdev%2FttyUSB0')
  })

  it('keeps the bearer token and JSON request body on the existing v1 API', async () => {
    let received
    server = createServer(async (req, res) => {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      received = { url: req.url, authorization: req.headers.authorization, body: Buffer.concat(chunks).toString('utf8') }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ports":[]}')
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const { port } = server.address()
    const answer = await requestText(`http://127.0.0.1:${port}`, 'secret', 'POST', '/v1/ports/%2Fdev%2FttyUSB0/input', { body: '{"t":"i"}' })
    expect(answer).toEqual({ status: 200, body: '{"ports":[]}' })
    expect(received).toEqual({ url: '/v1/ports/%2Fdev%2FttyUSB0/input', authorization: 'Bearer secret', body: '{"t":"i"}' })
  })

  it('asks the bridge to share or unshare one port with a JSON body', async () => {
    let received
    server = createServer(async (req, res) => {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      received = { method: req.method, url: req.url, authorization: req.headers.authorization, contentType: req.headers['content-type'], body: Buffer.concat(chunks).toString('utf8') }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"port":"/dev/ttyUSB0","shared":false}')
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const { port } = server.address()
    const answer = await setPortShared(`http://127.0.0.1:${port}`, 'secret', '/dev/ttyUSB0', false)
    expect(answer).toEqual({ status: 200, body: '{"port":"/dev/ttyUSB0","shared":false}' })
    expect(received).toEqual({ method: 'PUT', url: '/v1/ports/%2Fdev%2FttyUSB0/share', authorization: 'Bearer secret', contentType: 'application/json', body: '{"shared":false}' })
  })
})
