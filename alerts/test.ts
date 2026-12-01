/**
 * The notification bus: an alert is recorded and routed to the channels whose rules take it, and a Feishu channel is a
 * webhook posted to boardd itself. The webhook is never called: a test passes `post`, so the request it would send is
 * what is checked.
 */
import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { openDatabase } from 'boardlab-core/core/db.ts'
import { BoardLab } from 'boardlab-core/core/lab.ts'
import { alerts, cardBody, CARD_BODY, feishuPayload, matches } from './index.ts'

const dirs: string[] = []
/** A directory this test owns, removed after it. */
function dir(): string {
  const made = mkdtempSync(join(tmpdir(), 'boardlab-alerts-'))
  dirs.push(made)
  return made
}
process.on('exit', () => { for (const made of dirs) rmSync(made, { recursive: true, force: true }) })

/** The webhook posts a test makes: (url, payload), answered with `answer`. */
function poster(answer: { ok: boolean, detail: string | null } = { ok: true, detail: 'HTTP 200' }) {
  const sent: Array<{ url: string, payload: any }> = []
  return { sent, post: async (url: string, payload: unknown) => { sent.push({ url, payload }); return answer } }
}

async function call(lab: BoardLab, method: 'GET' | 'POST', path: string, body: Record<string, unknown> = {}, holder = 'user:dana'): Promise<any> {
  const url = new URL(path, 'http://boardd')
  const found = lab.api.match(method, url.pathname)
  if (!found) throw new Error(`no ${method} ${url.pathname}`)
  return found.endpoint.handle({ query: url.searchParams, params: found.params, body, caller: { holder, local: true } } as never)
}

const labWith = (post: ((url: string, payload: unknown) => Promise<{ ok: boolean, detail: string | null }>) | undefined, name: string) =>
  new BoardLab({ db: openDatabase(join(dir(), `${name}.sqlite`)), modules: [post ? alerts({ post }) : alerts()] })

describe('the notification bus', () => {
  it('records an alert and posts it to a Feishu channel, with the webhook never read back', async () => {
    const poster1 = poster()
    const lab = labWith(poster1.post, 'alerts-feishu')
    const webhook = 'https://open.feishu.cn/open-apis/bot/v2/hook/00000000-0000-0000-0000-000000000000'
    const added = await call(lab, 'POST', '/api/alerts/channels', { id: 'lab', kind: 'feishu', title: 'BOARDLAB告警群', url: webhook })
    expect(added.channel.url).toMatch(/^https:\/\/open\.feishu\.cn\/…0000…$|…/)
    expect(JSON.stringify(await call(lab, 'GET', '/api/alerts'))).not.toContain('00000000-0000-0000-0000-000000000000')
    const { alert } = await call(lab, 'POST', '/api/alerts', { topic: 'failed', title: 'board-1：复位失败', body: 'GPIO 超时', board: 'board-1' })
    expect(alert.delivered).toEqual([{ channel: 'lab', ok: true, detail: 'HTTP 200' }])
    expect(poster1.sent).toHaveLength(1)
    expect(poster1.sent[0]!.url).toBe(webhook)
    // Feishu's interactive card: a coloured header, the alert's own words, and its fields.
    expect(poster1.sent[0]!.payload).toMatchObject({ msg_type: 'interactive', card: { header: { template: 'red', title: { tag: 'plain_text', content: 'board-1：复位失败' } } } })
    expect(JSON.stringify(poster1.sent[0]!.payload.card.elements)).toContain('GPIO 超时')
    expect(JSON.stringify(poster1.sent[0]!.payload.card.elements)).toContain('board-1')
  })

  it('sends only what a channel\'s rule takes: failures to one group, an aging run to another', async () => {
    const poster2 = poster()
    const lab = labWith(poster2.post, 'alerts-rules')
    await call(lab, 'POST', '/api/alerts/channels', { id: 'failures', kind: 'feishu', url: 'https://open.feishu.cn/open-apis/bot/v2/hook/x-failures', rules: [{ topics: ['failed'], tags: [] }] })
    await call(lab, 'POST', '/api/alerts/channels', { id: 'aging', kind: 'feishu', url: 'https://open.feishu.cn/open-apis/bot/v2/hook/x-aging', rules: [{ topics: [], tags: ['aging-1'] }] })
    await call(lab, 'POST', '/api/alerts', { topic: 'attention', title: 'board-1 等按键' })
    expect(poster2.sent).toHaveLength(0)
    const failed = await call(lab, 'POST', '/api/alerts', { topic: 'failed', title: 'board-1 复位失败' })
    expect(failed.alert.delivered.map((item: { channel: string }) => item.channel)).toEqual(['failures'])
    const aged = await call(lab, 'POST', '/api/alerts', { topic: 'aging', title: 'aging-1：panic', tags: ['aging-1'] })
    expect(aged.alert.delivered.map((item: { channel: string }) => item.channel)).toEqual(['aging'])
    expect(poster2.sent.map(item => item.url)).toEqual(['https://open.feishu.cn/open-apis/bot/v2/hook/x-failures', 'https://open.feishu.cn/open-apis/bot/v2/hook/x-aging'])
  })

  it('says a channel refused a message instead of pretending it went, and sends a test message', async () => {
    const poster3 = poster({ ok: false, detail: '19021 bot not in group' })
    const lab = labWith(poster3.post, 'alerts-refused')
    await call(lab, 'POST', '/api/alerts/channels', { id: 'lab', kind: 'feishu', url: 'https://open.feishu.cn/open-apis/bot/v2/hook/y' })
    const { alert } = await call(lab, 'POST', '/api/alerts', { topic: 'failed', title: 'x' })
    expect(alert.delivered).toEqual([{ channel: 'lab', ok: false, detail: '19021 bot not in group' }])
    // A channel asking for a test is refused with the webhook's own reason.
    await expect(call(lab, 'POST', '/api/alerts/channels/lab', { test: true })).rejects.toMatchObject({ message: expect.stringContaining('19021') })
  })

  it('keeps the browser channel in boardd and marks it, and lets only a person change channels', async () => {
    const poster4 = poster()
    const lab = labWith(poster4.post, 'alerts-browser')
    await call(lab, 'POST', '/api/alerts/channels', { id: 'page', kind: 'browser', title: '页面' })
    const { alert } = await call(lab, 'POST', '/api/alerts', { topic: 'attention', title: 'board-1 等按键' })
    expect(alert.delivered).toEqual([{ channel: 'page', ok: true, detail: '页面自己通知' }])
    expect(poster4.sent).toHaveLength(0)
    await expect(call(lab, 'POST', '/api/alerts/channels', { id: 'evil', kind: 'feishu', url: 'https://open.feishu.cn/open-apis/bot/v2/hook/z' }, 'claude:task-1')).rejects.toMatchObject({ code: 'forbidden' })
  })

  it('posts a webhook over HTTP/1.1, and reads its answer, without fetch', async () => {
    // `fetch` refuses the response headers some chat services answer with (Feishu's edge, as `Invalid header value
    // char`); the request boardd sends is what a webhook has to accept, whatever proxy answers it.
    const server = createServer((request, response) => {
      let body = ''
      request.on('data', chunk => { body += chunk })
      request.on('end', () => {
        seen = { method: request.method ?? '', type: request.headers['content-type'] ?? '', body }
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ code: 19021, msg: 'bot not in group' }))
      })
    })
    let seen: { method: string, type: string, body: string } | null = null
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const port = (server.address() as AddressInfo).port
      const lab = labWith(undefined, 'alerts-http')
      await call(lab, 'POST', '/api/alerts/channels', { id: 'lab', kind: 'feishu', url: `http://127.0.0.1:${port}/open-apis/bot/v2/hook/x` })
      const { alert } = await call(lab, 'POST', '/api/alerts', { topic: 'failed', title: 'board-1 复位失败' })
      expect(seen).toMatchObject({ method: 'POST', type: 'application/json' })
      expect(JSON.parse(seen!.body).card.header.title.content).toBe('board-1 复位失败')
      // A 200 that carries a refusal is a refused message, not a delivered one.
      expect(alert.delivered).toEqual([{ channel: 'lab', ok: false, detail: '19021 bot not in group' }])
    } finally { await new Promise<void>(resolve => server.close(() => resolve())) }
  })

  it('reaches the page: the state carries recent alerts, and matches() is the rule', () => {
    expect(matches([], 'failed', [])).toBe(true)
    expect(matches([{ topics: ['failed'], tags: [] }], 'attention', [])).toBe(false)
    expect(matches([{ topics: [], tags: ['aging-1'] }], 'aging', ['aging-1'])).toBe(true)
    expect(matches([{ topics: ['aging'], tags: ['aging-1'] }], 'aging', ['aging-2'])).toBe(false)
    expect(feishuPayload({ topic: 'failed', board: 'b', title: 't', body: 'x', at: 'now' }).card.header.title.content).toBe('t')
  })

  it('writes a card a person can read at a glance: colour by topic, fields, and the machine it came from', () => {
    const failed = feishuPayload({ topic: 'failed', board: 'board-1', title: 'board-1：复位失败', body: 'GPIO 超时\n再试一次没用', at: '2026-11-26T09:05:00.000Z', actor: 'user:dana' }, { version: '0.5.0', machine: 'lab-1' })
    expect(failed.card.header.template).toBe('red')
    expect(failed.card.config.wide_screen_mode).toBe(true)
    const text = JSON.stringify(failed.card.elements)
    expect(text).toContain('GPIO 超时')
    expect(text).toContain('board-1')
    expect(text).toContain('user:dana')
    expect(text).toContain('lab-1')
    expect(text).toContain('boardlab 0.5.0')
    // Every topic has its own colour, and none is the same as another's: a group reads the header before the words.
    const colours = ['failed', 'attention', 'aging', 'free', 'granted', 'stolen'].map(topic => feishuPayload({ topic: topic as never, board: null, title: 't', body: '', at: 'now' }).card.header.template)
    expect(new Set(colours).size).toBe(colours.length)
    // An alert with no body still has its fields; no empty div is left in the card.
    const bare = feishuPayload({ topic: 'aging', board: null, title: 'aging-1：panic', body: '', at: 'now' })
    expect(bare.card.elements[0]).toMatchObject({ tag: 'div', fields: expect.any(Array) })
  })

  it('posts the cause without the console tail and keeps the exact diagnostic by id', async () => {
    const fake = poster(), lab = labWith(fake.post, 'preview')
    await call(lab, 'POST', '/api/alerts/channels', { id: 'chat', kind: 'feishu', url: 'https://example.invalid/hook' })
    const body = '\r\n  DHCP returned no IPv4 address\r\nfixture> inspect\r\nfixture> inspect'
    const { alert } = await call(lab, 'POST', '/api/alerts', { topic: 'failed', title: 'Boot failed', body })
    expect(fake.sent).toHaveLength(1)
    const card = JSON.stringify(fake.sent[0]!.payload)
    expect(card).toContain('DHCP returned no IPv4 address')
    expect(card).not.toContain('fixture>')
    expect(card).toContain(`boardlab alerts show ${alert.id}`)
    expect((await call(lab, 'GET', `/api/alerts/records/${alert.id}`)).alert.body).toBe(body)
    await expect(call(lab, 'GET', '/api/alerts/records/999')).rejects.toMatchObject({ code: 'not-found' })
  })

  it('tells about a failed run once, not again on every start, and still tells about the next one', async () => {
    // A run that fails after this boardd is up is news, once. A failed run already in the store when a boardd starts is
    // history — its alert was sent then — so a start records the store's end and a restart resumes after it. The restart
    // used to re-read every failure it still held on each start (a reset that failed once came back at every boardd
    // start, as if it had just happened).
    const db = join(dir(), 'alerts-runs.sqlite')
    const sent: string[] = []
    const post = async (_url: string, payload: any) => { sent.push(JSON.stringify(payload)); return { ok: true, detail: 'HTTP 200' } }
    const alertOf = (what: string) => sent.filter(item => item.includes(what)).length
    const first = new BoardLab({ db: openDatabase(db), modules: [alerts({ post, tickMs: 20 })] })
    await call(first, 'POST', '/api/alerts/channels', { id: 'lab', kind: 'feishu', url: 'https://open.feishu.cn/open-apis/bot/v2/hook/00000000-0000-0000-0000-000000000000' })
    // A failure in a boardd that has started watching is news, once…
    await expect(first.kernel.doing(['board-1'], 'reset', '复位', 'user:dana', async () => { throw new Error('GPIO timeout') })).rejects.toThrow('GPIO timeout')
    first.start()
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(alertOf('复位失败')).toBe(1)
    // One that fails while this boardd runs is sent once, and the position moves past it.
    await expect(first.kernel.doing(['board-2'], 'boot', '内存启动', 'user:dana', async () => { throw new Error('no USB') })).rejects.toThrow('no USB')
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(alertOf('内存启动失败')).toBe(1)
    first.stop(); first.kernel.db.close()
    // The same database, a new boardd: nothing old is sent again, not even one that failed before its first look…
    const restarted = new BoardLab({ db: openDatabase(db), modules: [alerts({ post, tickMs: 20 })] })
    restarted.start()
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(alertOf('复位失败')).toBe(1)
    expect(alertOf('内存启动失败')).toBe(1)
    // …and the next failure is still news, once.
    await expect(restarted.kernel.doing(['board-3'], 'flash', '刷机', 'user:dana', async () => { throw new Error('no board') })).rejects.toThrow('no board')
    await new Promise(resolve => setTimeout(resolve, 100))
    restarted.stop(); restarted.kernel.db.close()
    expect(alertOf('刷机失败')).toBe(1)
    expect(alertOf('复位失败')).toBe(1)
    expect(alertOf('内存启动失败')).toBe(1)
  })

  it('bounds even the first line and leaves a short cause unchanged', () => {
    const long = '板'.repeat(CARD_BODY + 30)
    for (const body of [long, `${long}\nconsole output`]) {
      expect(cardBody(body)).toEqual({ text: '板'.repeat(CARD_BODY - 1) + '…', omitted: true })
    }
    expect(cardBody('GPIO 超时')).toEqual({ text: 'GPIO 超时', omitted: false })
    expect(cardBody('  \n')).toEqual({ text: '', omitted: false })
  })
})
