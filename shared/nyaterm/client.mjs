import { request } from 'node:http'

export const encodePort = port => encodeURIComponent(port)

export function nyatermHeaders(token, extra = {}) {
  return {
    accept: 'application/json',
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...extra,
  }
}

export function requestText(baseUrl, token, method, path, init = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(`${baseUrl}${path}`)
    const req = request({
      hostname: target.hostname,
      port: target.port || 80,
      path: `${target.pathname}${target.search}`,
      method,
      headers: nyatermHeaders(token, { ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}), ...init.headers }),
      signal: init.signal,
    }, response => {
      if (init.signal?.aborted) { response.destroy(); return }
      const chunks = []
      response.on('data', chunk => chunks.push(chunk))
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
      response.on('error', reject)
    })
    req.on('error', reject)
    if (init.body !== undefined) req.write(init.body)
    req.end()
  })
}

/** Share or stop sharing one port with boardlab (`PUT /v1/ports/<port>/share`); an older bridge answers 404. */
export function setPortShared(baseUrl, token, port, shared) {
  return requestText(baseUrl, token, 'PUT', `/v1/ports/${encodePort(port)}/share`, { body: JSON.stringify({ shared: !!shared }) })
}
