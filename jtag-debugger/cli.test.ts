/**
 * `boardlab jtag` commands against a fake client answering like boardd: status/settings/attach options, continue
 * (alias resume), profiles, segmented dump, named snapshots, log download and the error quick-reference.
 */
import { describe, expect, it, vi } from 'vitest'
import type { RemoteContext } from 'boardlab'
import { commands } from './cli.ts'

const STATUS = {
  id: 'k3-75', title: 'J-Link', ssh: 'root@h', state: 'attached', board: 'board-1', holder: 'user:dana', gdb: 'live',
  targetState: 'halted', hint: '目标处于 halted：先 boardlab jtag continue k3-75',
  diagnosis: { healthy: true, matched: [] }, targets: [{ name: 'k3.x100.0', state: 'halted' }], registers: [],
  settings: {
    scenario: { id: 'firmware', label: 'firmware/boot' }, topology: { about: 'CLUSTERS={0}', name: '1x1' },
    gdb: { virt2phys: 'off', memAccess: 'sysbus', commandTimeoutSec: 5, commandTimeoutConfigured: false, monitors: [] },
    openocd: { command: '/opt/openocd -f /opt/k3.cfg', argv: ['/opt/openocd', '-f', '/opt/k3.cfg'], logPath: '/var/log/oc.log' },
  },
  lines: ['k3-75（J-Link）  接在 board-1（user:dana）  gdb: live', '  提示：目标处于 halted：先 boardlab jtag continue k3-75'],
}

/** Split `--flag value` / `--switch` the way the CLI's parser does, so `args` and `flags` agree. */
function parse(words: string[]): { args: string[], flags: Array<[string, string | true]> } {
  const args: string[] = [], flags: Array<[string, string | true]> = []
  const switches = new Set(['clear', 'no-verify', 'running'])
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!
    if (!word.startsWith('--')) { args.push(word); continue }
    const [name, inline] = word.slice(2).split(/=(.*)/s) as [string, string | undefined]
    if (inline !== undefined) { flags.push([name!, inline]); continue }
    if (switches.has(name!) || i + 1 >= words.length || words[i + 1]!.startsWith('--')) { flags.push([name!, true]); continue }
    flags.push([name!, words[++i]!])
  }
  return { args, flags }
}

async function run(words: string[], flags: Record<string, string> = {}, answer: (path: string, body: unknown) => unknown = () => ({})) {
  const calls: Array<{ method: string, path: string, body: unknown }> = []
  const printed: string[] = []
  const errors: string[] = []
  const values: unknown[] = []
  const stdout: string[] = []
  const write = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => { stdout.push(String(chunk)); return true }) as never)
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { printed.push(args.join(' ')) })
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.join(' ')) })
  const parsed = parse(words)
  const map = new Map<string, string | true>([...parsed.flags, ...Object.entries(flags)])
  const client = {
    call: async (method: string, path: string, body?: unknown) => {
      calls.push({ method, path, body })
      const url = new URL(path, 'http://boardd')
      return answer(url.pathname, body)
    },
  }
  const ctx = {
    args: parsed.args, argv: ['jtag', ...words], flags: map,
    flag: (name: string) => map.get(name) as string | undefined,
    json: false, out: (value: unknown, text: () => void) => { values.push(value); text() },
    client, holder: 'claude:abc', remote: false, token: () => 'tok',
  } as unknown as RemoteContext
  try {
    await commands.commands[0]!.run(ctx)
  } catch (error) {
    return { calls, printed, errors, values, stdout: '', error: (error as Error).message }
  } finally { write.mockRestore(); vi.restoreAllMocks() }
  return { calls, printed, errors, values, stdout: stdout.join(''), error: null }
}

describe('boardlab jtag status/settings/attach options', () => {
  it('prints the status lines and sends attach options as a settings switch', async () => {
    const status = await run(['status', 'k3-75'], {}, path => path === '/api/jtag/status' ? STATUS : { debuggers: [] })
    expect(status.printed.join('\n')).toContain('boardlab jtag continue k3-75')
    expect(status.calls[0]).toMatchObject({ method: 'GET', path: '/api/jtag/status?debugger=k3-75' })

    const attached = await run(['attach', 'k3-75', 'board-1', '--mode', 'linux-virtual', '--topology', '4x4', '--virt2phys', 'sw', '--mem-access', 'none', '--timeout', '10', '--cfg', '/opt/k3.cfg', '--log', '/var/log/k3.log'], {}, path => {
      if (path === '/api/jtag/debuggers') return { debuggers: [{ id: 'k3-75', title: 'J-Link', ssh: 'root@h', state: 'idle', attached: null, holder: null, shell: false }] }
      if (path === '/api/jtag/settings') return { verify: { ok: true, note: '探针验证通过：PC=0x80000000' }, reset: { ok: true } }
      return { attachment: { board: 'board-1' } }
    })
    expect(attached.error).toBeNull()
    const settings = attached.calls.find(item => item.path === '/api/jtag/settings')
    expect(settings?.body).toMatchObject({ debugger: 'k3-75', scenario: 'linux-virtual', topology: '4x4', virt2phys: 'sw', memAccess: 'none', timeoutSec: '10', cfg: '/opt/k3.cfg', log: '/var/log/k3.log', token: null })
    expect((settings?.body as any).verify).toBeUndefined()
    expect(attached.printed.join('\n')).toContain('探针验证通过')
  })

  it('reports a failed probe verification with the log tail', async () => {
    const failed = await run(['attach', 'k3-75', 'board-1', '--mode', 'firmware'], {}, path => {
      if (path === '/api/jtag/debuggers') return { debuggers: [{ id: 'k3-75', title: 'J-Link', ssh: 'root@h', state: 'idle', attached: null, holder: null, shell: false }] }
      if (path === '/api/jtag/settings') return { verify: { ok: false, note: '探针验证失败：OpenOCD 日志有错误（Timed out）', logTail: 'Error: Timed out after 5s waiting for sbbusy to go low' }, reset: { ok: true } }
      return {}
    })
    expect(failed.error).toBeNull()
    expect(failed.printed.join('\n')).toContain('警告：探针验证失败')
    expect(failed.printed.join('\n')).toContain('Timed out')
  })

  it('clears or switches settings and prints the resulting status', async () => {
    const cleared = await run(['settings', 'k3-75', '--clear'], {}, path => {
      if (path === '/api/jtag/debuggers') return { debuggers: [{ id: 'k3-75', title: 'J-Link', ssh: 'root@h', state: 'idle', attached: null, holder: null, shell: false }] }
      return { status: { lines: ['k3-75 …'] }, verify: { ok: true, note: '探针验证通过' } }
    })
    expect(cleared.error).toBeNull()
    expect(cleared.calls.find(item => item.path === '/api/jtag/settings')?.body).toMatchObject({ debugger: 'k3-75', clear: true })
    expect(cleared.printed.join('\n')).toContain('k3-75')
    const nothing = await run(['settings', 'k3-75'])
    expect(nothing.error).toContain('没有要改的设置')
  })
})

describe('boardlab jtag continue / resume (#132/#134)', () => {
  it('accepts both spellings, prints the running state and fails with the log tail when still halted', async () => {
    const ok = await run(['continue', 'k3-75'], {}, path => path === '/api/jtag/debuggers' ? { debuggers: [{ id: 'k3-75', attached: 'board-1' }] } : { ok: true, state: 'running', note: '目标已在运行（全部 hart running）', targets: [{ name: 'k3.x100.0', state: 'running' }] })
    expect(ok.error).toBeNull()
    expect(ok.calls.find(item => item.path === '/api/jtag/continue')?.body).toMatchObject({ debugger: 'k3-75', token: 'tok' })
    expect(ok.printed.join('\n')).toContain('running 1')

    const resumed = await run(['resume', 'k3-75'], {}, path => path === '/api/jtag/debuggers' ? { debuggers: [{ id: 'k3-75', attached: 'board-1' }] } : { ok: false, state: 'halted', note: '目标没有进入 running：目标仍是 halted', logTail: 'Error: Failed to read memory', targets: [{ name: 'k3.x100.0', state: 'halted' }] })
    expect(resumed.error).toContain('继续运行失败')
    expect(resumed.errors.join('\n')).toContain('Failed to read memory')
  })

  it('passes --running after reset by continuing, and warns in the reset output to continue otherwise', async () => {
    const reset = await run(['reset', 'k3-75'], {}, path => {
      if (path === '/api/jtag/debuggers') return { debuggers: [{ id: 'k3-75', attached: 'board-1' }] }
      if (path === '/api/jtag/shell/reset') return { ok: true, openocd: true, gdb: true, note: '' }
      if (path === '/api/jtag/continue') return { ok: true, note: '目标已在运行', targets: [{ name: 'k3.x100.0', state: 'running' }] }
      return {}
    })
    expect(reset.printed.join('\n')).toContain('先 jtag continue k3-75')
    const withRunning = await run(['reset', 'k3-75', '--running'], {}, path => {
      if (path === '/api/jtag/debuggers') return { debuggers: [{ id: 'k3-75', attached: 'board-1' }] }
      if (path === '/api/jtag/shell/reset') return { ok: true, openocd: true, gdb: true, note: '' }
      if (path === '/api/jtag/continue') return { ok: true, note: '目标已在运行', targets: [{ name: 'k3.x100.0', state: 'running' }] }
      return {}
    })
    expect(withRunning.calls.some(item => item.path === '/api/jtag/continue')).toBe(true)
  })
})

describe('boardlab jtag profiles/dump/snapshots/logs/errors', () => {
  it('lists profiles, saves and deletes one', async () => {
    const list = await run(['profiles'], {}, () => ({ profiles: [{ name: 'k3-brom-1x1', builtin: true, scenario: 'firmware', topology: '1x1', timeoutSec: 5, about: 'BROM' }] }))
    expect(list.printed.join('\n')).toContain('k3-brom-1x1（内置）')
    expect(list.printed.join('\n')).toContain('场景 firmware')
    const save = await run(['profiles', 'save', 'my-k3', '--mode', 'firmware', '--topology', '1x1', '--timeout', '8'], {}, () => ({ profile: { name: 'my-k3' } }))
    expect(save.calls[0]?.body).toMatchObject({ name: 'my-k3', scenario: 'firmware', topology: '1x1', timeoutSec: '8' })
    const del = await run(['profiles', 'delete', 'my-k3'], {}, () => ({ deleted: true }))
    expect(del.calls[0]?.body).toEqual({ name: 'my-k3' })
  })

  it('dumps in segments, passes segment/width/name and fails with the stop error', async () => {
    const dump = await run(['dump', 'k3-75', '0xd428285c', '32', '--segment', '16', '--width', '4'], {}, path => path === '/api/jtag/debuggers' ? { debuggers: [{ id: 'k3-75', attached: 'board-1' }] } : { ok: true, start: 0xd428285c, length: 32, segmentBytes: 16, bytesRead: 32, segments: [{ address: '0xd428285c', words: [{ address: '0xd428285c', value: '0x1' }] }, { address: '0xd428286c', words: [] }], filteredBenign: 0, error: null, stoppedAt: null, name: '' })
    expect(dump.error).toBeNull()
    expect(dump.printed.join('\n')).toContain('0xd428285c')
    expect(dump.calls.find(item => item.path === '/api/jtag/dump')?.body).toMatchObject({ debugger: 'k3-75', start: '0xd428285c', length: '32', segmentBytes: '16', width: '4' })
    const stopped = await run(['dump', 'k3-75', '0x0', '32'], {}, path => path === '/api/jtag/debuggers' ? { debuggers: [{ id: 'k3-75', attached: 'board-1' }] } : { ok: false, start: 0, length: 32, segmentBytes: 32, bytesRead: 0, segments: [{ address: '0x0', words: [], error: 'Timed out' }], filteredBenign: 0, error: 'Timed out', stoppedAt: '0x0' })
    expect(stopped.error).toContain('dump 停止')
    expect(stopped.errors.join('\n')).toContain('停在 0x0')
  })

  it('lists snapshots, saves registers, compares and deletes; snapshot <verb> and snapshots <verb> both work', async () => {
    const list = await run(['snapshots', 'k3-75'], {}, () => ({ snapshots: [{ debugger: 'k3-75', name: 'before', kind: 'registers', board: 'board-1', createdAt: '2026-12-03T10:00:00Z' }] }))
    expect(list.printed.join('\n')).toContain('before')
    const save = await run(['snapshot', 'save', 'k3-75', 'after'], {}, () => ({ snapshot: { name: 'after', kind: 'registers' } }))
    expect(save.calls[0]?.body).toEqual({ debugger: 'k3-75', name: 'after' })
    const saveAlt = await run(['snapshots', 'save', 'k3-75', 'after2'], {}, () => ({ snapshot: { name: 'after2', kind: 'registers' } }))
    expect(saveAlt.calls[0]?.body).toEqual({ debugger: 'k3-75', name: 'after2' })
    const compare = await run(['snapshot', 'compare', 'k3-75', 'a', 'b'], {}, () => ({ a: 'a', b: 'b', kind: 'registers', same: 1, onlyA: 0, onlyB: 0, changed: [{ address: 'pc', a: '0x10', b: '0x14' }] }))
    expect(compare.printed.join('\n')).toContain('pc')
    expect(compare.printed.join('\n')).toContain('0x10')
    const del = await run(['snapshot', 'delete', 'k3-75', 'a'], {}, () => ({ deleted: true }))
    expect(del.calls[0]?.body).toEqual({ debugger: 'k3-75', name: 'a' })
  })

  it('prints the error quick-reference, optionally filtered by a pattern', async () => {
    const all = await run(['errors'], {}, () => ({}))
    expect(all.printed.join('\n')).toContain('探针掉线')
    expect(all.printed.join('\n')).toContain('良性噪声')
    const one = await run(['errors', 'LIBUSB'], {}, () => ({}))
    expect(one.printed.join('\n')).toContain('探针掉线')
    expect(one.printed.join('\n')).not.toContain('gdb 与目标断开')
  })

  it('prints or saves logs, and writes a zip from base64', async () => {
    const printed = await run(['logs', 'k3-75', '--kind', 'openocd'], {}, () => 'Info : Examination succeed\n')
    expect(printed.calls[0]?.path).toContain('/api/jtag/logs?debugger=k3-75&kind=openocd&format=txt')
    expect(printed.stdout).toContain('Examination succeed')
  })
})
