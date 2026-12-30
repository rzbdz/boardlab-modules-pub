import { createInterface } from 'node:readline'

export function createModuleProcess({ events = [], actions = {}, tools = {}, onEvent = () => {}, onRequestChanged = () => {}, onConfigChanged = () => {} } = {}) {
  const pending = new Map()
  let nextId = 1
  const send = message => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
  const request = (contract, method, input) => new Promise((resolve, reject) => {
    const id = nextId++
    pending.set(id, { resolve, reject })
    send({ id, method: `${contract}/${method}`, params: { input } })
  })

  const input = createInterface({ input: process.stdin })
  input.on('line', line => {
    let message
    try { message = JSON.parse(line) } catch { return }
    if (message.jsonrpc !== '2.0') return
    if (message.id !== undefined && message.method) {
      void (async () => {
        try {
          const params = message.params ?? {}
          let result
          if (String(message.method).startsWith('action/')) {
            const name = String(message.method).slice('action/'.length)
            if (typeof actions[name] !== 'function') throw new Error(`unknown module action: ${name}`)
            result = await actions[name](params)
          } else if (message.method === 'mcp/call') {
            const handler = tools[params.name]
            if (typeof handler !== 'function') throw new Error(`unknown module tool: ${params.name}`)
            result = await handler(params.arguments ?? {}, params)
          } else throw new Error(`unsupported module method: ${message.method}`)
          send({ id: message.id, result: result ?? null })
        } catch (error) {
          send({ id: message.id, error: { code: -32000, message: error instanceof Error ? error.message : String(error) } })
        }
      })()
      return
    }
    if (message.id !== undefined) {
      const handler = pending.get(message.id)
      if (!handler) return
      pending.delete(message.id)
      if (message.error) handler.reject(new Error(message.error.message ?? 'module request failed'))
      else handler.resolve(message.result)
      return
    }
    if (message.method === '$/moduleEvent') void Promise.resolve(onEvent(message.params)).catch(() => {})
    else if (message.method === '$/moduleRequestChanged') void Promise.resolve(onRequestChanged(message.params?.request)).catch(() => {})
    else if (message.method === '$/configChanged') void Promise.resolve(onConfigChanged(message.params?.config ?? {})).catch(() => {})
  })

  if (events.length) send({ method: '$/subscribeEvents', params: { types: [...new Set(events)] } })
  return {
    request,
    state: {
      get: key => request('module.state@1', 'get', { key }),
      put: (key, value, secret = false) => request('module.state@1', 'put', { key, value, secret }),
      delete: key => request('module.state@1', 'delete', { key }),
    },
    humanRequest: {
      create: input => request('module.request-answer@1', 'create', input),
      read: id => request('module.request-answer@1', 'read', { id }),
      cancel: id => request('module.request-answer@1', 'cancel', { id }),
    },
  }
}
