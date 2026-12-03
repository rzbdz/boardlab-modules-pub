/**
 * The host's GPIO page (boardctrl's own web page, proxied) presents the leases of the boards the person holds.
 *
 * A board's own control lines are changed only by whoever holds that board's lease, and the host token says nothing
 * about which board (`core/caller.py` on the host). boardd holds a lease for every lock, so the proxy forwards those
 * tokens as `X-Boardctrl-Lease`; it used to refuse every change while any board of the lab was locked by someone else,
 * which kept a person from working the lines of a board nobody held at all.
 */
import { describe, expect, it } from 'vitest'
import { createServer, type IncomingMessage } from 'node:http'
import { join } from 'node:path'
import { openDatabase } from 'boardlab-core/core/db.ts'
import { BoardLab } from 'boardlab-core/core/lab.ts'
import type { Backend } from 'boardlab-core/core/backend.ts'
import { boardctrl } from './boardctrl/index.ts'
import { dir, useTempDir } from './bench.ts'

useTempDir()

/** A host answering the panel's requests with what it was sent: the lease header as the host's own guard reads it. */
function host(onPost: (request: IncomingMessage) => unknown) {
  const seen: Array<{ method: string, lease: string | undefined }> = []
  const server = createServer((request, response) => {
    seen.push({ method: request.method ?? '', lease: request.headers['x-boardctrl-lease'] as string | undefined })
    request.resume()
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({ ok: true, seen: seen.at(-1), result: onPost(request) }))
  })
  return { server, seen }
}

async function setup(hostPort: number) {
  const lab = new BoardLab({ db: openDatabase(join(dir, 'l.sqlite')), modules: [boardctrl({ sdk: { run: async () => 0 } as never })] })
  const backend = {
    title: 'boardctrl', serial: { open: async () => { throw new Error('no console') } },
    relay: { reset: async () => {}, enterDownload: async () => {}, confirm: async () => '' },
    inventory: { verify: async () => 'ok', devices: async () => [
      { name: 'k1-a', host: 'h1', model: null, soc: 'k1', online: false, serialPort: 'h1:a', serialConnected: true, downloadUsbPath: null, ip: null },
      { name: 'k1-b', host: 'h1', model: null, soc: 'k1', online: false, serialPort: 'h1:b', serialConnected: true, downloadUsbPath: null, ip: null },
    ] },
    lease: {
      take: async (_config: unknown, device: string) => `tok-${device}`,
      give: async () => {},
    },
  }
  lab.backends.register('live', backend as unknown as Backend, { kind: 'boardctrl' })
  await lab.backends.configure('user:alice', 'live', { enabled: true, url: `boardctrld+http://127.0.0.1:${hostPort}`, username: '', password: '', devices: '' })
  await lab.backends.sync('live')
  return lab
}

/** The panel's answer: the host's JSON body, or the refusal boardd itself made. */
const panel = async (lab: BoardLab, holder: string, path: string) => {
  const found = lab.api.match('POST', '/api/boardctrl/hosts/:lab/panel/*')!
  const reply = await found.endpoint.handle({ method: 'POST', params: { ...found.params, lab: 'live', '*': path }, query: new URLSearchParams(),
    headers: {}, body: {}, caller: { holder, local: true }, signal: new AbortController().signal, upload: null } as never) as { status?: number, body: AsyncIterable<Buffer | string> }
  let text = ''
  for await (const chunk of reply.body) text += chunk.toString()
  return { status: reply.status, ...(text ? JSON.parse(text) as { seen?: { lease?: string } } : {}) }
}

describe('the Host GPIO page and board leases', () => {
  it('presents the leases of the boards the person holds, and works a board nobody holds', async () => {
    const { server } = host(() => 'ok')
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const lab = await setup((server.address() as { port: number }).port)
      await lab.locks.lock('live-k1-a', 'user:alice', '调试')
      await lab.locks.lock('live-k1-b', 'user:bob', '别人的板子')
      const reply = await panel(lab, 'user:alice', '/button/live-k1-a/reset/click')
      expect(reply.status, JSON.stringify(reply)).toBe(200)
      expect(reply.seen?.lease?.split(' ').filter(Boolean)).toEqual(['tok-k1-a'])
      // A board of the lab that alice does not hold: no token is sent for it, so the host refuses its line — and only
      // its line, not the whole host's page.
      const other = await panel(lab, 'user:alice', '/button/live-k1-b/reset/click')
      expect(other.status).toBe(200)
      expect(other.seen?.lease ?? '').not.toContain('tok-k1-b')
    } finally {
      server.close()
    }
  })
})
