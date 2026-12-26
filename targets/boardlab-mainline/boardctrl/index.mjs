import { createServer } from 'node:http'
import { unlinkSync, existsSync } from 'node:fs'
import { request } from 'node:http'
import { join } from 'node:path'
import { normalizeList } from '../../../shared/boardctrl/normalize.mjs'

const upstream = new URL(process.env.BOARDCTRL_URL ?? 'http://127.0.0.1:8765')
const token = process.env.BOARDCTRL_TOKEN ?? ''
const socketPath = process.env.BOARDLAB_MODULE_SOCKET ?? join(process.env.BOARDS_MODULE_DATA_DIR ?? '/tmp', 'boardctrl.sock')
const pathFor = path => path.startsWith('/api/v1/') ? path : `/api/v1${path}`
const json = (res, status, value) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)) }
function upstreamRequest(method, path, body) {
  return new Promise((resolve, reject) => {
    const req = request({ protocol: upstream.protocol, hostname: upstream.hostname, port: upstream.port, method, path: pathFor(path), headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) } }, response => {
      const chunks = []; response.on('data', chunk => chunks.push(chunk)); response.on('end', () => resolve({ status: response.statusCode ?? 500, headers: response.headers, body: Buffer.concat(chunks) }))
    }); req.on('error', reject); if (body) req.write(JSON.stringify(body)); req.end()
  })
}
async function readBody(req) { const chunks = []; for await (const chunk of req) chunks.push(chunk); return chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined }
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://module')
    if (req.method === 'GET' && url.pathname === '/boards') {
      const response = await upstreamRequest('GET', '/dut/list'); return json(res, response.status, { boards: normalizeList(JSON.parse(response.body)) })
    }
    if (req.method === 'GET' && url.pathname === '/events') {
      const response = await upstreamRequest('GET', '/events'); res.writeHead(response.status, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' }); return res.end(response.body)
    }
    const routes = { '/boards/lock': '/dut/acquire', '/boards/unlock': '/dut/release', '/boards/reset': '/dut/reset', '/boards/fastboot': '/dut/stage', '/boards/send': '/sessions/input', '/boards/log': '/dut/log', '/boards/fastboot/status': '/dut/present' }
    const target = routes[url.pathname]
    if (!target || !['POST', 'GET'].includes(req.method ?? '')) return json(res, 404, { error: 'not-found' })
    const body = req.method === 'POST' ? await readBody(req) : undefined
    const response = await upstreamRequest(req.method, target, body); res.writeHead(response.status, { 'content-type': response.headers['content-type'] ?? 'application/json' }); return res.end(response.body)
  } catch (error) { return json(res, 502, { error: error instanceof Error ? error.message : String(error) }) }
})
if (existsSync(socketPath)) unlinkSync(socketPath)
server.listen(socketPath, () => { process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: '$/ipcReady', params: { ipcSocket: socketPath } })}\n`) })
process.on('SIGTERM', () => server.close(() => process.exit(0)))
