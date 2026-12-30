import { describe, expect, it } from 'vitest'
import { createAlerts } from './service.mjs'

function fakeState() {
  const values = new Map()
  return { values, async get(key) { return values.has(key) ? { present: true, value: values.get(key) } : { present: false, value: null } }, async put(key, value) { values.set(key, value) } }
}

describe('alerts mainline service', () => {
  it('persists raised alerts and translates core-owned events', async () => {
    const state = fakeState()
    const posts = []
    const alerts = createAlerts({ state, now: () => '2026-12-27T00:00:00.000Z', webhookUrl: 'https://chat.invalid/hook', post: async (url, payload) => { posts.push({ url, payload }); return { ok: true } } })
    const raised = await alerts.raise({ topic: 'failed', title: 'Reset failed', body: 'pin busy', board: 'b1' })
    await alerts.onEvent({ type: 'lease-granted', board: 'b2', holder: 'user:alice' })
    expect(await alerts.list()).toMatchObject([{ topic: 'granted', board: 'b2' }, { id: raised.id, topic: 'failed', body: 'pin busy' }])
    expect(posts).toHaveLength(2)
    expect(state.values.get('alerts:index')).toHaveLength(2)
  })
  it('rejects unknown topics and empty titles', async () => {
    const alerts = createAlerts({ state: fakeState() })
    await expect(alerts.raise({ topic: 'vendor', title: 'x' })).rejects.toThrow(/unknown alert topic/)
    await expect(alerts.raise({ topic: 'failed', title: ' ' })).rejects.toThrow(/title is required/)
  })
  it('applies webhook configuration changes to later alerts', async () => {
    const posts = []
    const alerts = createAlerts({ state: fakeState(), post: async url => { posts.push(url); return { ok: true } } })
    alerts.configure('https://chat.invalid/new-hook')
    await alerts.raise({ topic: 'aging', title: 'watch matched' })
    expect(posts).toEqual(['https://chat.invalid/new-hook'])
  })
})
