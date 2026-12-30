import { describe, expect, it } from 'vitest'
import { compilePattern, createConsoleWatch } from './service.mjs'

function fakeState() {
  const values = new Map()
  return { async get(key) { return values.has(key) ? { present: true, value: values.get(key) } : { present: false, value: null } }, async put(key, value) { values.set(key, value) }, async delete(key) { return values.delete(key) } }
}

describe('console-watch mainline service', () => {
  it('watches new history lines, persists match evidence, and raises an alert', async () => {
    const state = fakeState()
    const logs = new Map([['b1', ['booting']]])
    const alerts = []
    const watch = createConsoleWatch({ state, readLog: async board => board === null ? ['b1'] : logs.get(board), raiseAlert: async alert => alerts.push(alert), now: () => 1000 })
    await watch.create({ id: 'panic', boards: ['b1'], pattern: 'str:panic' })
    await watch.start('panic')
    logs.set('b1', ['booting', 'panic: bad state'])
    await watch.tick()
    expect(alerts).toMatchObject([{ topic: 'aging', board: 'b1', body: 'panic: bad state' }])
    expect(await watch.get('panic')).toMatchObject({ running: true, fired: [{ board: 'b1', pattern: 'str:panic' }] })
    await watch.stop('panic')
    expect(await watch.get('panic')).toMatchObject({ running: false })
  })
  it('validates literal and regular-expression patterns', () => {
    expect(compilePattern('str:a.b').regex.test('a.b')).toBe(true)
    expect(compilePattern('re:panic.*').regex.test('panic now')).toBe(true)
    expect(() => compilePattern('re:[')).toThrow(/invalid console pattern/)
  })
  it('raises one silence alert after an expected output window', async () => {
    const state = fakeState()
    const alerts = []
    let now = 1000
    const watch = createConsoleWatch({ state, readLog: async () => ['booting'], raiseAlert: async alert => alerts.push(alert), now: () => now })
    await watch.create({ id: 'quiet', boards: ['b1'], pattern: 'str:ready', mode: 'absent', silentMs: 5000 })
    await watch.start('quiet')
    now = 7000
    await watch.tick()
    expect(alerts).toMatchObject([{ topic: 'aging', body: 'No console output for 6 seconds' }])
  })
})
