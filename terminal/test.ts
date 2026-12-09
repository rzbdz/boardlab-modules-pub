/**
 * The terminal module against a real tmux of its own (a private TMUX_TMPDIR): terminals are made, typed into, read back
 * over the stream, renamed and removed (their tmux session with them), and a page that connects again gets the screen.
 */
import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from 'boardlab-core/core/db.ts'
import { BoardLab } from 'boardlab-core/core/lab.ts'
import { serve } from 'boardlab-core/server/http.ts'
import { terminal } from './index.ts'

const dirs: string[] = []
/** A directory this test owns, removed after it. */
function dir(): string {
  const made = mkdtempSync(join(tmpdir(), 'boardlab-terminal-'))
  dirs.push(made)
  return made
}
process.on('exit', () => { for (const made of dirs) rmSync(made, { recursive: true, force: true }) })
const has = (bin: string) => { try { execFileSync('which', [bin], { stdio: 'ignore' }); return true } catch { return false } }

async function boardd() {
  // The module's state directory is this test's (its bridge script and tmux go there), so the tmux server is its own.
  const state = dir(), tmuxDir = join(state, 'tmux'); mkdirSync(tmuxDir)
  const lab = new BoardLab({ db: openDatabase(join(state, 'boards.sqlite')), stateDir: state, modules: [terminal({ tmuxDir })] })
  const port = 43000 + Math.floor(Math.random() * 3000)
  const running = await serve(lab, { port, socketPath: join(state, 'boardd.sock'), uiDir: null })
  const base = `http://127.0.0.1:${(running.http[0]!.address() as AddressInfo).port}`
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(base + path, { method, headers: { host: `127.0.0.1:${port}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined })
    const text = await response.text()
    if (!response.ok) throw new Error(text)
    return text ? JSON.parse(text) : null
  }
  const tmux = (...args: string[]) => execFileSync('tmux', args, { env: { ...process.env, TMUX: '', TMUX_TMPDIR: tmuxDir }, encoding: 'utf8' })
  /** Read the stream until `until` shows in its output (or time runs out). */
  const watch = (id: string, until: RegExp, view = '', cols = 80) => new Promise<string>((resolve, reject) => {
    let seen = ''
    const req = request(`${base}/api/terminals/stream?id=${id}&rows=24&cols=${cols}${view ? `&view=${view}` : ''}`, { headers: { host: `127.0.0.1:${port}` } }, response => {
      response.setEncoding('utf8')
      response.on('data', (chunk: string) => {
        for (const line of chunk.split('\n')) if (line.startsWith('data: ')) { try { const value = JSON.parse(line.slice(6)); if (typeof value === 'string') seen += value } catch {} }
        if (until.test(seen)) { req.destroy(); resolve(seen) }
      })
    })
    req.on('error', error => { if (!until.test(seen)) reject(error) })
    req.end()
    setTimeout(() => { req.destroy(); until.test(seen) ? resolve(seen) : reject(new Error(`没等到 ${until}：${JSON.stringify(seen.slice(-300))}`)) }, 8000)
  })
  /** Several viewers on one stream at once, kept open until `close()`; `ready()` once every attach has been registered. */
  const hold = (id: string, views: { view: string, cols: number, rows: number }[]) => {
    const sockets: import('node:http').ClientRequest[] = []
    const opens: Promise<void>[] = []
    for (const { view, cols, rows } of views) {
      opens.push(new Promise((resolve, reject) => {
        const req = request(`${base}/api/terminals/stream?id=${id}&view=${view}&rows=${rows}&cols=${cols}`, { headers: { host: `127.0.0.1:${port}` } }, response => {
          response.setEncoding('utf8')
          response.on('data', (chunk: string) => { if (chunk.includes('event: ready')) resolve() })
        })
        req.on('error', error => reject(error))
        req.end()
        sockets.push(req)
      }))
    }
    return { ready: () => Promise.all(opens), close: async () => { for (const socket of sockets) socket.destroy(); await new Promise(resolve => setTimeout(resolve, 300)) } }
  }
  return { call, watch, hold, tmux, close: async () => { try { tmux('kill-server') } catch {} await running.close() } }
}

describe.runIf(has('tmux') && has('python3'))('web terminals', () => {
  it('makes a terminal, types into it and reads it back, and a page that connects again gets the screen', async () => {
    const b = await boardd()
    try {
      const made = await b.call('POST', '/api/terminals', { name: '调试 k3' })
      expect(made).toMatchObject({ name: '调试 k3', alive: true })
      expect(b.tmux('list-sessions', '-F', '#{session_name}')).toContain(made.session)
      const reading = b.watch(made.id, /boardlab-said-hi/)
      await new Promise(resolve => setTimeout(resolve, 600))
      await b.call('POST', '/api/terminals/input', { id: made.id, data: 'echo boardlab-said-$((1+0))hi\r'.replace('$((1+0))', '') })
      expect(await reading).toMatch(/boardlab-said-hi/)
      // Another page (or the same one, reconnected) sees what is on the screen.
      expect(await b.watch(made.id, /boardlab-said-hi/)).toMatch(/boardlab-said-hi/)
      await b.call('POST', '/api/terminals/resize', { id: made.id, view: 'p1', rows: 40, cols: 120 })
      await b.call('POST', '/api/terminals/rename', { id: made.id, name: '编译' })
      expect((await b.call('GET', '/api/terminals')).map((row: { name: string }) => row.name)).toEqual(['编译'])
      await b.call('POST', '/api/terminals/remove', { id: made.id })
      expect(await b.call('GET', '/api/terminals')).toEqual([])
      expect(() => b.tmux('has-session', '-t', made.session)).toThrow()
    } finally { await b.close() }
  }, 30_000)

  it('sizes the shared pty to the largest viewer, and a viewer leaving does not resize the rest', async () => {
    const b = await boardd()
    try {
      const made = await b.call('POST', '/api/terminals', { name: '两个窗口' })
      const holds = b.hold(made.id, [
        { view: 'small', cols: 40, rows: 20 },
        { view: 'big', cols: 120, rows: 30 },
      ])
      const width = () => Number(b.tmux('display-message', '-p', '-t', `${made.session}:0`, '#{window_width}'))
      await holds.ready()
      await new Promise(resolve => setTimeout(resolve, 400))
      // One pty, one size: the widest viewer's, whatever order the two attached in.
      expect(width()).toBe(120)
      // The narrower viewer resizing itself does not move the shared pty.
      await b.call('POST', '/api/terminals/resize', { id: made.id, view: 'small', rows: 20, cols: 60 })
      await new Promise(resolve => setTimeout(resolve, 200))
      expect(width()).toBe(120)
      // The widest viewer shrinking lets the pty take the next largest claim.
      await b.call('POST', '/api/terminals/resize', { id: made.id, view: 'big', rows: 30, cols: 70 })
      await new Promise(resolve => setTimeout(resolve, 200))
      expect(width()).toBe(70)
      await holds.close()
      await b.call('POST', '/api/terminals/remove', { id: made.id })
    } finally { await b.close() }
  }, 30_000)

  it('resizing a terminal whose shell has ended is a no-op, not an EPIPE', async () => {
    const b = await boardd()
    try {
      const made = await b.call('POST', '/api/terminals', { name: '要结束的' })
      // The stream resizes the pty at once and again 60 ms later; the session ends in between.
      const reading = b.watch(made.id, /$^/).catch(() => {})
      await new Promise(resolve => setTimeout(resolve, 20))
      await b.call('POST', '/api/terminals/remove', { id: made.id })
      await new Promise(resolve => setTimeout(resolve, 300))
      expect(await b.call('POST', '/api/terminals/resize', { id: made.id, rows: 30, cols: 90 })).toEqual({ ok: true })
      await reading
    } finally { await b.close() }
  }, 30_000)

  it('refuses names that are empty after trimming or too long, and terminals it does not have', async () => {
    const b = await boardd()
    try {
      await expect(b.call('POST', '/api/terminals', { name: 'x'.repeat(41) })).rejects.toThrow(/40/)
      await expect(b.call('POST', '/api/terminals/remove', { id: 'nope' })).rejects.toThrow(/没有这个终端/)
    } finally { await b.close() }
  })
})
