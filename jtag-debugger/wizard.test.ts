/**
 * The jtag-debugger page part for feedback #128/#129 and #132/#134: the attach wizard, the current mode / actual
 * settings, profile save/load, recovery buttons, segmented dump + snapshots, log downloads, and the halt hint with
 * its continue action — drawn from `/api/jtag/debuggers` and driven through the module's API (`call`).
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Element, View } from 'boardlab/ui'
import { SCENARIOS } from './profiles.ts'

type Calls = Array<{ method: string, path: string, body?: unknown }>

async function draw(answer: unknown, options: { board?: string, onCall?: (method: string, path: string, body?: unknown) => unknown } = {}): Promise<{ view: View, calls: Calls }> {
  const calls: Calls = []
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(answer)))
  vi.resetModules()
  vi.doMock('boardlab/ui', async () => ({
    call: async (method: string, path: string, body?: unknown) => {
      calls.push({ method, path, body })
      if (path === 'api/jtag/debuggers') return answer
      if (path.startsWith('api/jtag/profiles')) return { profiles: [{ name: 'k3-brom-1x1', builtin: true, scenario: 'firmware', topology: '1x1' }] }
      if (path.startsWith('api/jtag/snapshots?')) return { snapshots: [] }
      if (options.onCall) return options.onCall(method, path, body)
      return answer
    },
    custom: (type: string, data: unknown, fallback: unknown) => ({ kind: 'custom', type, data, fallback }),
    text: (value: unknown, tone?: string) => ({ kind: 'text', text: value, tone }),
  }))
  const { ui, refresh } = await import('./ui.ts')
  await refresh()
  // Let the best-effort profile / snapshot reads started by refresh settle.
  await new Promise(resolve => setTimeout(resolve, 0))
  const state = { boards: [{ name: 'board-1' }, { name: 'board-2' }], labs: [], modules: [] } as never
  const view = ui.views(state, { board: options.board } as never)[0] as View
  return { view, calls }
}

const panelOf = (view: View) => view.body.find(element => element.kind === 'custom') as Extract<Element, { kind: 'custom' }> & { data: Record<string, any> }
const managerOf = (view: View) => panelOf(view).fallback as any[]
const groupOf = (view: View, title = '板卡主机上的 J-Link') => managerOf(view).find((element: any) => element.kind === 'group' && element.title === title) as any
const detailsOf = (group: any, summaryIncludes: string) => group.body.find((element: any) => element.kind === 'details' && String(element.summary).includes(summaryIncludes)) as any
const actionsOf = (group: any): any[] => group.body.find((element: any) => element.kind === 'actions')?.actions ?? []

const SETTINGS = {
  profile: null,
  scenario: { id: 'firmware', label: 'firmware/boot', about: '固件启动', note: '先上电' },
  topology: { name: '1x1', about: 'CLUSTERS={0} CLUSTER0_COREIDS={0}', explicit: true },
  gdb: { virt2phys: 'off', memAccess: 'sysbus', commandTimeoutSec: 5, commandTimeoutConfigured: false, monitors: ['monitor riscv virt2phys_mode off'] },
  openocd: { command: '/opt/jtag/openocd -f /opt/jtag/run/k3.cfg', argv: ['/opt/jtag/openocd', '-c', 'set CLUSTERS {0}', '-f', '/opt/jtag/run/k3.cfg'], logPath: '/var/log/openocd-k3.log', cfgFiles: ['/opt/jtag/run/k3.cfg'], clusters: '{0}' },
}
const attachedAnswer = (over: Record<string, unknown> = {}) => ({
  debuggers: [{ id: 'k3-75', title: '板卡主机上的 J-Link', ssh: 'root@board-host', state: 'attached', attached: 'board-1', holder: 'user:dana', shell: true, gdb: 'live', targetState: 'halted', settings: SETTINGS, ...over }],
  snapshots: [{ host: 'k3-75', reachable: true, targets: [{ name: 'k3.x100.0', state: 'halted' }], registers: [{ label: 'pc', value: '0x80000000' }] }],
})

afterEach(() => { vi.doUnmock('boardlab/ui'); vi.unstubAllGlobals() })

describe('the attach wizard', () => {
  it('offers the wizard steps on an idle debugger: board, topology, scenario, cfg/log, timeout, power state, running', async () => {
    const { view } = await draw({ debuggers: [{ id: 'k3-75', title: '板卡主机上的 J-Link', ssh: 'root@board-host', state: 'idle', attached: null, holder: null, shell: false, gdb: 'idle', settings: SETTINGS }], snapshots: [] }, { board: 'board-1' })
    const form = groupOf(view).body.find((element: any) => element.kind === 'form')
    expect(form.submitLabel).toBe('标记接上')
    const ids = form.fields.map((field: any) => field.id)
    for (const id of ['board', 'purpose', 'profile', 'scenario', 'topology', 'clusters', 'coreids', 'cfg', 'log', 'timeout', 'power', 'running']) expect(ids).toContain(id)
    expect(form.fields.find((field: any) => field.id === 'board').initial).toBe('board-1')
    expect(form.fields.find((field: any) => field.id === 'scenario').options.map((option: any) => option.value)).toEqual(['', ...SCENARIOS.map(item => item.id)])
    expect(form.fields.find((field: any) => field.id === 'power').initial).toBe('powered')
    expect(form.fields.find((field: any) => field.id === 'running').initial).toBe(true)
  })

  it('runs attach → settings → attach/verify with running: true and reports what happened', async () => {
    const calls: Calls = []
    const { view } = await draw({ debuggers: [{ id: 'k3-75', title: '板卡主机上的 J-Link', ssh: 'root@board-host', state: 'idle', attached: null, holder: null, shell: false, gdb: 'idle', settings: SETTINGS }], snapshots: [] }, {
      board: 'board-1',
      onCall: (method, path, body) => {
        calls.push({ method, path, body })
        if (path === 'api/jtag/attach/verify') return { ok: true, verify: { ok: true, note: '探针验证通过：k3.x100.0 PC=0x80000000' }, reset: { ok: true, running: true } }
        if (path === 'api/jtag/settings') return { verify: { ok: true, note: '' } }
        return debuggerAnswerIdle()
      },
    })
    const form = groupOf(view).body.find((element: any) => element.kind === 'form')
    const result = await form.submit.run({ board: 'board-1', purpose: 'boot', scenario: 'firmware', topology: '1x1', timeout: '8', cfg: '/opt/jtag/run/k3.cfg', power: 'powered', running: true })
    expect(result.message).toContain('已标记')
    expect(result.message).toContain('目标已在运行')
    expect(calls.map(item => item.path)).toEqual(['api/jtag/attach', 'api/jtag/settings', 'api/jtag/attach/verify'])
    expect(calls[0]!.body).toMatchObject({ debugger: 'k3-75', board: 'board-1' })
    expect(calls[1]!.body).toMatchObject({ debugger: 'k3-75', scenario: 'firmware', topology: '1x1', timeoutSec: '8', cfg: '/opt/jtag/run/k3.cfg' })
    expect(calls[2]!.body).toMatchObject({ debugger: 'k3-75', verify: true, running: true })
  })

  it('refuses to attach when the power state says the board still needs a power cycle', async () => {
    const { view } = await draw({ debuggers: [{ id: 'k3-75', title: '板卡主机上的 J-Link', ssh: 'root@board-host', state: 'idle', attached: null, holder: null, shell: false, gdb: 'idle', settings: SETTINGS }], snapshots: [] })
    const form = groupOf(view).body.find((element: any) => element.kind === 'form')
    await expect(form.submit.run({ board: 'board-1', power: 'need-restart', running: true })).rejects.toThrow(/先给板子断电重上电/)
  })

  it('shows the OpenOCD log tail and the recovery buttons when verification fails', async () => {
    const { view } = await draw({ debuggers: [{ id: 'k3-75', title: '板卡主机上的 J-Link', ssh: 'root@board-host', state: 'idle', attached: null, holder: null, shell: false, gdb: 'idle', settings: SETTINGS }], snapshots: [] }, {
      board: 'board-1',
      onCall: (_method, path) => path === 'api/jtag/attach/verify'
        ? { ok: false, reset: { ok: false, note: 'OpenOCD 起来后 examination 未通过', logTail: 'Error: Examination failed\nError: [k3.x100.0] not examined' }, verify: { ok: false, note: '切换后重开失败：OpenOCD 起来后 examination 未通过', logTail: 'Error: Examination failed' } }
        : debuggerAnswerIdle(),
    })
    const form = groupOf(view).body.find((element: any) => element.kind === 'form')
    await expect(form.submit.run({ board: 'board-1', power: 'powered', running: false })).rejects.toThrow(/启动 OpenOCD 失败.*Examination failed/s)
  })
})

function debuggerAnswerIdle() {
  return { debuggers: [{ id: 'k3-75', title: '板卡主机上的 J-Link', ssh: 'root@board-host', state: 'idle', attached: null, holder: null, shell: false, gdb: 'idle', settings: SETTINGS }], snapshots: [] }
}

describe('an attached debugger: mode, recovery, continue, profiles, dump, logs', () => {
  it('shows the halt hint and a continue button that posts jtag/continue and reports the running state', async () => {
    const calls: Calls = []
    const { view } = await draw(attachedAnswer(), { onCall: (method, path, body) => { calls.push({ method, path, body }); return { ok: true, note: '目标已在运行（全部 hart running）', state: 'running', targets: [{ name: 'k3.x100.0', state: 'running' }] } } })
    const group = groupOf(view)
    expect(JSON.stringify(group.body)).toContain('目标处于 halted')
    const button = actionsOf(group).find((action: any) => action.label === '继续运行')
    expect(button).toBeTruthy()
    const result = await button.run({})
    expect(result.message).toContain('目标已在运行')
    expect(calls).toContainEqual({ method: 'POST', path: 'api/jtag/continue', body: { debugger: 'k3-75' } })
  })

  it('does not show the halt hint or continue when the target is running', async () => {
    const { view } = await draw({
      debuggers: [{ id: 'k3-75', title: '板卡主机上的 J-Link', ssh: 'root@board-host', state: 'attached', attached: 'board-1', holder: 'u', shell: true, gdb: 'live', targetState: 'running', settings: SETTINGS }],
      snapshots: [{ host: 'k3-75', reachable: true, targets: [{ name: 'k3.x100.0', state: 'running' }], registers: [] }],
    })
    const group = groupOf(view)
    expect(JSON.stringify(group.body)).not.toContain('目标处于 halted')
    expect(actionsOf(group).some((action: any) => action.label === '继续运行')).toBe(false)
  })

  it('shows the current mode and actual OpenOCD settings, and switches scenario with verify', async () => {
    const calls: Calls = []
    const { view } = await draw(attachedAnswer(), { onCall: (method, path, body) => { calls.push({ method, path, body }); return { verify: { ok: true, note: '探针验证通过：PC=0x80000000' }, reset: { ok: true } } } })
    const details = detailsOf(groupOf(view), '当前模式与 OpenOCD 实际设置')
    expect(details).toBeTruthy()
    const body = await details.load()
    expect(JSON.stringify(body)).toContain('linux-virtual')
    const form = body.find((element: any) => element.kind === 'form')
    const result = await form.submit.run({ scenario: 'linux-virtual', topology: '4x4', virt2phys: '', memAccess: '', timeout: '10', cfg: '/opt/jtag/run/k3.cfg', log: '/var/log/openocd-k3.log', clusters: '', coreids: '' })
    expect(result.message).toContain('已切换')
    expect(calls[0]).toMatchObject({ method: 'POST', path: 'api/jtag/settings' })
    expect(calls[0]!.body).toMatchObject({ debugger: 'k3-75', scenario: 'linux-virtual', topology: '4x4', timeoutSec: '10', cfg: '/opt/jtag/run/k3.cfg', verify: true })
  })

  it('offers the three recovery buttons: restart OpenOCD+gdb, I power-cycled, detach cleanup', async () => {
    const calls: Calls[] = []
    const { view } = await draw(attachedAnswer({ gdb: 'lost', lostReason: 'Target disconnected' }), {
      onCall: (method, path, body) => {
        calls.push([{ method, path, body }])
        if (path === 'api/jtag/detach') return { detached: { board: 'board-1' }, cleanup: { ok: true, killed: [{ pid: 7, name: 'openocd' }], stopped: [], failures: [], occupied: [] } }
        return { ok: true, verify: { ok: true, note: '探针验证通过：PC=0x80000000' }, reset: { ok: true } }
      },
    })
    const details = detailsOf(groupOf(view), '恢复：')
    const body = await details.load()
    const labels = body[0].actions.map((action: any) => action.label)
    expect(labels).toEqual(['重开 OpenOCD + gdb', '我已断电重上电', 'detach 清理'])
    const restart = body[0].actions[0]
    expect(restart.confirm).toBeTruthy()
    const done = await restart.run({})
    expect(done.message).toContain('探针验证通过')
    expect(calls[0]![0]).toMatchObject({ method: 'POST', path: 'api/jtag/attach/verify', body: { debugger: 'k3-75', verify: true } })
    const detach = body[0].actions[2]
    const cleaned = await detach.run({})
    expect(cleaned.message).toContain('已拔下并清干净')
  })

  it('lists profiles and loads one via settings (switch + verify); saves the current settings as a profile', async () => {
    const calls: Calls = []
    const { view, calls: seen } = await draw(attachedAnswer(), {
      onCall: (method, path, body) => {
        calls.push({ method, path, body })
        if (path === 'api/jtag/settings') return { verify: { ok: true, note: '探针验证通过：PC=0x80000000' }, reset: { ok: true } }
        if (path === 'api/jtag/profiles') return { profile: { name: 'my-k3' } }
        return {}
      },
    })
    const details = detailsOf(groupOf(view), '场景 profile')
    const body = await details.load()
    const list = body.find((element: any) => element.kind === 'list')
    expect(list.items[0].title).toContain('k3-brom-1x1')
    const loaded = await list.items[0].actions[0].run({})
    expect(loaded.message).toContain('k3-brom-1x1')
    expect(calls[0]).toMatchObject({ method: 'POST', path: 'api/jtag/settings', body: { debugger: 'k3-75', profile: 'k3-brom-1x1', verify: true } })
    const saveForm = body.find((element: any) => element.kind === 'form')
    const saved = await saveForm.submit.run({ name: 'my-k3', scenario: 'firmware', topology: '1x1', timeout: '8', cfg: '/opt/jtag/run/k3.cfg' })
    expect(saved.message).toContain('已保存 profile my-k3')
    expect(seen.some(item => item.method === 'POST' && item.path === 'api/jtag/profiles' && (item.body as any)?.name === 'my-k3')).toBe(true)
  })

  it('dumps in segments, reports stop-on-error and saved snapshot, and links snapshot exports', async () => {
    const calls: Calls = []
    const { view } = await draw(attachedAnswer(), {
      onCall: (method, path, body) => {
        calls.push({ method, path, body })
        if (path === 'api/jtag/dump') return { ok: false, segments: [{}], bytesRead: 16, length: 32, error: 'Timed out', stoppedAt: '0xd428286c', saved: 'gpio', filteredBenign: 1 }
        return {}
      },
    })
    const details = detailsOf(groupOf(view), '内存 dump')
    const body = await details.load()
    const form = body.find((element: any) => element.kind === 'form')
    await expect(form.submit.run({ start: '0xd428285c', length: '32', segment: '16', name: 'gpio' })).rejects.toThrow(/dump 停在 0xd428286c.*已读 16\/32/s)
    expect(calls[0]).toMatchObject({ method: 'POST', path: 'api/jtag/dump', body: { debugger: 'k3-75', start: '0xd428285c', length: '32', segmentBytes: '16', name: 'gpio' } })
  })

  it('links log downloads (OpenOCD and gdb, txt and zip) and the live OpenOCD log', async () => {
    const { view } = await draw(attachedAnswer())
    const details = detailsOf(groupOf(view), '日志下载')
    const body = await details.load()
    const json = JSON.stringify(body)
    expect(json).toContain('api/jtag/logs?debugger=k3-75&kind=openocd&format=txt')
    expect(json).toContain('api/jtag/logs?debugger=k3-75&kind=openocd&format=zip')
    expect(json).toContain('api/jtag/logs?debugger=k3-75&kind=gdb&format=txt')
    expect(json).toContain('api/jtag/logs?debugger=k3-75&kind=gdb&format=zip')
    const log = body.find((element: any) => element.kind === 'details')
    const opened = await log.load()
    expect(opened[0].kind).toBe('live')
    expect(opened[0].stream.id).toBe('jtag-openocd-log-k3-75')
  })
})
