/**
 * Downloading one image for `nexus-images` autocache: node's own http/https (the client this module uses for Nexus
 * already, which tolerates its headers), the certificates boardd trusts (its bundled and system roots plus the
 * distribution's own `ca.cert` file), redirects, and a sha256 and size check before the file is kept. A failed or
 * cancelled download removes its partial file.
 */
import { createHash } from 'node:crypto'
import { createWriteStream, readFileSync, rmSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import tls from 'node:tls'

const MAX_REDIRECTS = 5
const IDLE_MS = 60_000

/** Certificates to trust: the bundled and system roots, plus the distribution's CA file when it has one. */
function trusted(caFile: string | null): string[] {
  let system: string[] = []
  try { system = (tls as unknown as { getCACertificates?: (kind: string) => string[] }).getCACertificates?.('system') ?? [] } catch {}
  return [...tls.rootCertificates, ...system, ...(caFile ? [readFileSync(caFile, 'utf8')] : [])]
}

export interface DownloadExpect { sha256: string, size: number }
export interface DownloadOptions {
  caFile?: string | null
  signal?: AbortSignal
  onProgress?: (received: number, total: number) => void
  /** A test seam: replace the request with one answering from memory (same contract as a redirected HTTP GET). */
  request?: (url: URL, options: { headers: Record<string, string>, ca: string[] | null, timeout: number }) => Promise<{
    status: number, headers: Record<string, string | string[] | undefined>, stream: AsyncIterable<Buffer>
  }>
}

/** A URL's bytes to `dest`, checked with `expect`. Rejects with a clear reason and removes `dest` on any failure. */
export async function downloadVerified(url: string, dest: string, expect: DownloadExpect, options: DownloadOptions = {}): Promise<void> {
  const out = createWriteStream(dest, { mode: 0o600 })
  const hash = createHash('sha256')
  let received = 0
  const fail = (error: Error): never => { out.destroy(); try { rmSync(dest, { force: true }) } catch {} ; throw error }
  try {
    let current = new URL(url)
    let response: Awaited<ReturnType<NonNullable<DownloadOptions['request']>>> | null = null
    for (let redirect = 0; redirect <= MAX_REDIRECTS; redirect++) {
      if (current.protocol !== 'http:' && current.protocol !== 'https:') throw new Error(`不下载这个地址：${current.href}`)
      options.signal?.throwIfAborted()
      response = await (options.request ?? directRequest)(current, {
        headers: { accept: '*/*', 'user-agent': 'boardlab-nexus-autocache' },
        ca: current.protocol === 'https:' ? trusted(options.caFile ?? null) : null,
        timeout: IDLE_MS,
      })
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.location
        for await (const _ of response.stream) { /* discard the redirect body */ }
        if (typeof location !== 'string' || !location) throw new Error(`${current.href} 重定向了但没有给目标地址`)
        current = new URL(location, current)
        response = null
        continue
      }
      if (response.status < 200 || response.status >= 300) {
        let text = ''
        for await (const chunk of response.stream) text += chunk.toString('utf8')
        throw new Error(`${current.href} 答了 ${response.status}：${text.slice(0, 120)}`)
      }
      break
    }
    if (!response) throw new Error(`${url} 重定向太多`)
    const headerLength = Number(response.headers['content-length'])
    if (Number.isFinite(headerLength) && headerLength > 0 && headerLength !== expect.size) {
      for await (const _ of response.stream) { /* drain */ }
      throw new Error(`下载前检查失败：Nexus 说文件 ${headerLength} 字节，市场记录是 ${expect.size} 字节（可能刚被替换）`)
    }
    for await (const chunk of response.stream) {
      if (options.signal?.aborted) throw new Error('已取消')
      received += chunk.length
      if (received > expect.size) throw new Error(`下载超过了预期大小 ${expect.size} 字节（到 ${received} 字节就停了）：文件有变或被截断`)
      hash.update(chunk)
      if (!out.write(chunk)) await new Promise<void>(resolve => out.once('drain', resolve))
      options.onProgress?.(received, expect.size)
    }
    await new Promise<void>((resolve, reject) => { out.end(() => resolve()); out.once('error', reject) })
    if (received !== expect.size) throw new Error(`下载大小对不上：收到 ${received} 字节，预期 ${expect.size} 字节`)
    const got = hash.digest('hex')
    if (got !== expect.sha256) throw new Error(`sha256 对不上：下载得到 ${got.slice(0, 16)}…，预期 ${expect.sha256.slice(0, 16)}…`)
  } catch (error) {
    fail(error instanceof Error ? error : new Error(String(error)))
  }
}

/** One plain HTTP(S) GET, streamed; redirects are followed by the caller. */
function directRequest(url: URL, options: { headers: Record<string, string>, ca: string[] | null, timeout: number }): Promise<{ status: number, headers: Record<string, string | string[] | undefined>, stream: AsyncIterable<Buffer> }> {
  return new Promise((resolve, reject) => {
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest
    const req = send(url, { method: 'GET', headers: options.headers, timeout: options.timeout, ...(options.ca ? { ca: options.ca } : {}) }, response => {
      resolve({ status: response.statusCode ?? 500, headers: response.headers, stream: response })
    })
    req.on('timeout', () => req.destroy(new Error(`下载 ${url.host} 超时（${Math.round(options.timeout / 1000)} 秒没有新数据）`)))
    req.on('error', reject)
    req.end()
  })
}
