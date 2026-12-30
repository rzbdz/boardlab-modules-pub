import { describe, expect, it } from 'vitest'
import { createFeedback } from './service.mjs'

function fakeState() {
  const values = new Map()
  return { async get(key) { return values.has(key) ? { present: true, value: values.get(key) } : { present: false, value: null } }, async put(key, value) { values.set(key, value) } }
}

describe('feedback mainline service', () => {
  it('submits, lists, resolves, and reopens persisted requests', async () => {
    const feedback = createFeedback({ state: fakeState(), now: () => '2026-12-27T00:00:00.000Z' })
    const item = await feedback.submit({ body: 'State helper needs a read API', kind: 'api', actor: 'agent:test' })
    expect(await feedback.inbox()).toMatchObject({ open: 1, items: [{ id: item.id, status: 'open' }] })
    expect(await feedback.resolve(item.id, 'fixed', 'Added in mainline', 'user:maintainer')).toMatchObject({ status: 'fixed', resolvedBy: 'user:maintainer' })
    expect(await feedback.list()).toEqual([])
    expect(await feedback.resolve(item.id, 'open', null, 'user:maintainer')).toMatchObject({ status: 'open', resolvedAt: null, resolvedBy: null })
  })
  it('rejects empty bodies and unknown kinds', async () => {
    const feedback = createFeedback({ state: fakeState() })
    await expect(feedback.submit({ body: ' ' })).rejects.toThrow(/body is required/)
    await expect(feedback.submit({ body: 'x', kind: 'vendor' })).rejects.toThrow(/unknown feedback kind/)
  })
})
