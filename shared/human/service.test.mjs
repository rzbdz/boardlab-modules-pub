import { describe, expect, it } from 'vitest'
import { createHuman } from './service.mjs'

describe('human mainline service', () => {
  it('creates requests through the core contract and reads or cancels by id', async () => {
    const calls = []
    const requests = { async create(input) { calls.push(['create', input]); return { id: 'r1', status: 'pending', ...input } }, async read(id) { calls.push(['read', id]); return { id, status: 'answered', answer: 'done' } }, async cancel(id) { calls.push(['cancel', id]); return { id, status: 'cancelled' } } }
    const human = createHuman({ requests })
    expect(await human.ask({ title: 'Check USB', body: 'Connect the download cable', timeoutMs: 5000 })).toMatchObject({ id: 'r1', status: 'pending' })
    expect(await human.read('r1')).toMatchObject({ answer: 'done' })
    expect(await human.cancel('r1')).toMatchObject({ status: 'cancelled' })
    expect(calls[0][1]).toMatchObject({ prompt: 'Check USB\n\nConnect the download cable', choices: ['done', 'blocked'], timeoutMs: 5000 })
  })
  it('requires a concise title and instructions', async () => {
    const human = createHuman({ requests: { create: async input => input } })
    await expect(human.ask({ title: '', body: 'x' })).rejects.toThrow(/title is required/)
    await expect(human.ask({ title: 'x', body: ' ' })).rejects.toThrow(/instructions are required/)
  })
})
