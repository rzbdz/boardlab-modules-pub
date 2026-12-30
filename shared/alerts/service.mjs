export const ALERT_TOPICS = ['failed', 'attention', 'aging', 'free', 'granted', 'stolen']

export function createAlerts({ state, now = () => new Date().toISOString(), webhookUrl = '', post = async () => ({ ok: false, detail: 'no webhook configured' }) }) {
  let activeWebhook = webhookUrl
  let queue = Promise.resolve()
  const serialize = operation => {
    const next = queue.then(operation)
    queue = next.catch(() => {})
    return next
  }
  const index = async () => {
    const result = await state.get('alerts:index')
    return Array.isArray(result.value) ? result.value : []
  }
  const list = async limit => {
    const ids = await index()
    const rows = await Promise.all(ids.slice(-Math.max(1, Math.min(63, Number(limit) || 20))).reverse().map(id => state.get(`alerts:${id}`)))
    return rows.filter(row => row.present && row.value).map(row => row.value)
  }
  const raise = input => serialize(async () => {
    if (!ALERT_TOPICS.includes(input.topic)) throw new Error(`unknown alert topic: ${input.topic}`)
    if (typeof input.title !== 'string' || !input.title.trim()) throw new Error('alert title is required')
    const ids = await index()
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    const alert = {
      id,
      at: now(),
      topic: input.topic,
      board: typeof input.board === 'string' ? input.board : null,
      title: input.title.trim().slice(0, 200),
      body: typeof input.body === 'string' ? input.body.slice(0, 4096) : '',
      tags: Array.isArray(input.tags) ? input.tags.filter(tag => typeof tag === 'string').slice(0, 16) : [],
      actor: typeof input.actor === 'string' ? input.actor : 'module',
      delivery: [],
    }
    if (activeWebhook) {
      try {
        const result = await post(activeWebhook, { msg_type: 'text', content: { text: `${alert.title}${alert.body ? `\n${alert.body}` : ''}` } })
        alert.delivery.push({ ok: Boolean(result.ok), detail: result.detail ?? null })
      } catch (error) { alert.delivery.push({ ok: false, detail: error instanceof Error ? error.message : String(error) }) }
    }
    await state.put(`alerts:${id}`, alert)
    await state.put('alerts:index', [...ids.slice(-62), id])
    return alert
  })
  const onEvent = event => {
    if (event?.type === 'lease-granted') return raise({ topic: 'granted', board: event.board, title: `${event.board} is available`, actor: event.holder })
    if (event?.type === 'lease-stolen') return raise({ topic: 'stolen', board: event.board, title: `Lease taken from ${event.from}`, body: event.reason, actor: event.by })
    if (event?.type === 'scan' && ['failed', 'cancelled'].includes(event.scan?.status)) return raise({ topic: 'failed', title: `Scan ${event.scan.status}`, body: event.scan.message ?? '', actor: event.scan.holder })
    return Promise.resolve(null)
  }
  const configure = value => { activeWebhook = typeof value === 'string' ? value : '' }
  return { configure, list, raise, onEvent }
}
