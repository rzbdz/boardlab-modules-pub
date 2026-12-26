import { createModuleProcess } from '../../../shared/module-process.mjs'
import { createAlerts } from '../../../shared/alerts/service.mjs'

const config = (() => { try { return JSON.parse(process.env.BOARDS_MODULE_CONFIG ?? '{}') } catch { return {} } })()

async function post(url, payload) {
  const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(10000) })
  const text = await response.text()
  let detail = null
  try {
    const result = JSON.parse(text)
    if (result.code && Number(result.code) !== 0) detail = String(result.msg ?? result.code)
  } catch { if (!response.ok) detail = `HTTP ${response.status}` }
  return { ok: response.ok && !detail, detail }
}

const alerts = createAlerts({ webhookUrl: typeof config.webhookUrl === 'string' ? config.webhookUrl : '', post })
createModuleProcess({
  events: ['lease-granted', 'lease-stolen', 'scan'],
  onEvent: alerts.onEvent,
  onConfigChanged: next => alerts.configure(typeof next.webhookUrl === 'string' ? next.webhookUrl : ''),
  actions: { list: params => alerts.list(params.limit), raise: params => alerts.raise(params) },
  tools: { list: args => alerts.list(args.limit), raise: args => alerts.raise(args) },
})
