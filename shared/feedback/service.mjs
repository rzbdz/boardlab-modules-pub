export const FEEDBACK_KINDS = ['bug', 'api', 'design', 'feature', 'other']
export const FEEDBACK_STATUSES = ['open', 'fixed', 'declined']

export function createFeedback({ state, now = () => new Date().toISOString() }) {
  let queue = Promise.resolve()
  const serialize = operation => {
    const next = queue.then(operation)
    queue = next.catch(() => {})
    return next
  }
  const ids = async () => {
    const result = await state.get('feedback:index')
    return Array.isArray(result.value) ? result.value : []
  }
  const find = async id => {
    const result = await state.get(`feedback:${id}`)
    return result.present ? result.value : null
  }
  const list = async ({ status = 'open', limit = 100 } = {}) => {
    if (status !== 'all' && !FEEDBACK_STATUSES.includes(status)) throw new Error(`unknown feedback status: ${status}`)
    const keys = (await ids()).slice(-Math.max(1, Math.min(63, Number(limit) || 100))).reverse()
    const rows = await Promise.all(keys.map(find))
    return rows.filter(row => row && (status === 'all' || row.status === status))
  }
  const submit = input => serialize(async () => {
    const body = typeof input.body === 'string' ? input.body.trim().slice(0, 8192) : ''
    if (!body) throw new Error('feedback body is required')
    const kind = input.kind ?? 'other'
    if (!FEEDBACK_KINDS.includes(kind)) throw new Error(`unknown feedback kind: ${kind}`)
    const key = await ids()
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    const item = { id, at: now(), updatedAt: now(), actor: typeof input.actor === 'string' ? input.actor : 'module', kind,
      subject: (typeof input.subject === 'string' ? input.subject.trim().replace(/\s+/g, ' ') : '') || body.split('\n')[0].slice(0, 120),
      body, context: input.context ?? null, status: 'open', resolution: null, resolvedAt: null, resolvedBy: null }
    await state.put(`feedback:${id}`, item)
    await state.put('feedback:index', [...key.slice(-62), id])
    return item
  })
  const resolve = (id, status, resolution, actor) => serialize(async () => {
    if (!['open', 'fixed', 'declined'].includes(status)) throw new Error(`unknown feedback status: ${status}`)
    const item = await find(id)
    if (!item) throw new Error('feedback not found')
    const updated = { ...item, status, resolution: status === 'open' ? null : (resolution ?? item.resolution),
      resolvedAt: status === 'open' ? null : now(), resolvedBy: status === 'open' ? null : actor, updatedAt: now() }
    await state.put(`feedback:${id}`, updated)
    return updated
  })
  const inbox = async () => ({ open: (await list({ status: 'open', limit: 63 })).length, items: await list({ status: 'open', limit: 20 }) })
  return { find, inbox, list, resolve, submit }
}
