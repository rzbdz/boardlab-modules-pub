import { request } from 'node:http'

export function requestBoardlab(path, { method = 'GET', body, socketPath = process.env.BOARDS_SOCKET, basePath = '', headers = {} } = {}) {
  if (!socketPath) return Promise.reject(new Error('BOARDS_SOCKET is not available'))
  const prefix = basePath ? `/${basePath.replace(/^\/+|\/+$/g, '')}` : ''
  const data = body === undefined ? null : Buffer.from(JSON.stringify(body))
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path: `${prefix}${path.startsWith('/') ? path : `/${path}`}`, method,
      headers: { ...headers, ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}) } }, response => {
      const chunks = []
      response.on('data', chunk => chunks.push(chunk))
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let value
        try { value = text ? JSON.parse(text) : {} } catch { value = { error: text } }
        if ((response.statusCode ?? 500) >= 400) reject(Object.assign(new Error(value.error ?? `boardlab returned HTTP ${response.statusCode}`), { status: response.statusCode, code: value.code }))
        else resolve(value)
      })
    })
    req.on('error', reject)
    if (data) req.write(data)
    req.end()
  })
}

export async function readBoardLog(board, options = {}) {
  if (board === null && options.listBoards) {
    const state = await requestBoardlab('/api/state', options)
    return Array.isArray(state.boards) ? state.boards.map(item => item.name) : []
  }
  const query = new URLSearchParams({ board, lines: String(options.lines ?? 200) })
  const response = await requestBoardlab(`/api/log?${query}`, options)
  return Array.isArray(response.lines) ? response.lines.map(String) : []
}
