/**
 * `boardlab autocache`: the module's own commands, run against a fake client answering like boardd's endpoints. The
 * interesting ones for scripts are `rule <id> get` (the URL alone unless `--json`) and `run` (which forwards the
 * streamed output and exit code).
 */
import { describe, expect, it } from 'vitest'
import type { RemoteContext } from 'boardlab'
import { commands } from './cli.ts'

const state = {
  configPath: '/var/lib/boardlab/nexus-images/autocache.yaml',
  configYaml: 'enabled: false\n',
  raw: null, problem: null, enabled: false,
  schedule: { time: '08:00', timezone: 'Asia/Shanghai' },
  nextCheckAt: null,
  limits: { maxBytes: 10 * 1024 ** 3, minFreeBytes: 2 * 1024 ** 3, keep: 2 },
  rules: [{ id: 'bianbu-version', title: 'Bianbu 4.0.x（K3）', market: 'nexus', root: 'k3/version/bianbu', match: '*/Bianbu-*.tar.gz', series: '4.0', baseline: '4.0.10', state: {} }],
  cache: { root: '/var/lib/boardlab/nexus-images/autocache/cache', used: 1024, maxBytes: 10 * 1024 ** 3, minFreeBytes: 2 * 1024 ** 3, keep: 2, entries: 1, free: 10 ** 12 },
  running: false, lastCheckDate: null, lastCheckAt: null, lastRun: null, configWarning: null,
}

/** Run the autocache command with arguments and a client that records calls and returns canned answers. */
async function run(args: string[], options: { json?: boolean, answer?: unknown, stream?: { code: number, output?: string } } = {}) {
  const calls: Array<{ method: string, path: string, body: unknown }> = []
  const printed: string[] = []
  const client = {
    call: async (method: string, path: string, body?: unknown) => {
      calls.push({ method, path, body })
      if (options.answer !== undefined) return options.answer
      if (path.endsWith('/url')) return { ruleId: 'bianbu-version', url: 'http://nexus.test/repository/raw/k3/version/bianbu/v4.0.11/Bianbu-LXQt-UEFI-K3-v4.0.11-20261220.tar.gz', path: 'k3/version/bianbu/v4.0.11/Bianbu-LXQt-UEFI-K3-v4.0.11-20261220.tar.gz', version: '4.0.11', sha256: 'a'.repeat(64), size: 1024, baseline: '4.0.10' }
      if (path.includes('/rules/')) return { ruleId: 'bianbu-version', update: true, reason: null, baseline: '4.0.10', candidate: { version: '4.0.11', path: 'p', url: 'http://nexus.test/u', sha256: 'a'.repeat(64), size: 1024, modified: null } }
      if (path.endsWith('/cache')) return { entries: [{ ruleId: 'bianbu-version', sha256: 'a'.repeat(64), name: 'Bianbu.tar.gz', size: 1024, version: '4.0.11', pathInMarket: 'p', cachedAt: 'x', usedAt: 'y' }], usage: state.cache }
      if (path.endsWith('/config')) return { ...state, configYaml: 'x', raw: 'x' }
      if (path.endsWith('/enabled')) return { ...state, enabled: (body as { enabled: boolean }).enabled }
      if (path.endsWith('/run')) return { code: 0 }
      return state
    },
    streamCommand: async (path: string, body: unknown, onOutput: (stream: 'stdout' | 'stderr', text: string) => void) => {
      calls.push({ method: 'POST', path, body })
      if (options.stream?.output) onOutput('stdout', options.stream.output)
      return { ok: (options.stream?.code ?? 0) === 0, message: options.stream?.output ?? '', code: options.stream?.code ?? 0 }
    },
  }
  const log = console.log
  const write = process.stdout.write.bind(process.stdout)
  console.log = (...parts: unknown[]) => { printed.push(parts.map(String).join(' ')) }
  const stdout: string[] = []
  process.stdout.write = ((chunk: string | Uint8Array) => { stdout.push(String(chunk)); return true }) as typeof process.stdout.write
  const previousExit = process.exitCode
  process.exitCode = undefined
  try {
    const out: unknown[] = []
    const ctx = {
      args, argv: ['autocache', ...args],
      // The CLI parses --flags into a map (and a value for --name=value); the command reads `flags.has` and `flag`.
      flags: new Map<string, string | true>(args.filter(arg => arg.startsWith('--')).map(arg => {
        const [name, ...rest] = arg.slice(2).split('=')
        return [name!, rest.length ? rest.join('=') : true] as [string, string | true]
      })),
      flag: (name: string) => {
        const value = args.find(arg => arg.startsWith(`--${name}=`))
        return value ? value.split('=').slice(1).join('=') : undefined
      },
      json: !!options.json, out: (value: unknown, text: () => void) => { out.push(value); if (options.json) printed.push(JSON.stringify(value)); else text() },
      stateDir: '/tmp', client, holder: 'user:dana', remote: false, cwd: '/tmp',
      target: () => ({ board: '', die: undefined }), token: () => null, keepToken: () => {},
    } as unknown as RemoteContext
    await commands.commands[0]!.run(ctx)
    return { calls, printed, stdout: stdout.join(''), out, exitCode: process.exitCode }
  } finally {
    console.log = log
    process.stdout.write = write
    process.exitCode = previousExit
  }
}

describe('boardlab autocache commands', () => {
  it('describes one command in its own group', () => {
    expect(commands.id).toBe('autocache')
    expect(commands.title).toBe('镜像自动缓存')
    expect(commands.commands.map(command => command.name)).toEqual(['autocache'])
    expect(commands.commands[0]!.usage.join('\n')).toContain('autocache rule <id> get')
  })

  it('prints status, and the rule URL alone for scripts (or JSON with --json)', async () => {
    const status = await run(['status'])
    expect(status.printed.join('\n')).toContain('关闭（默认）')
    expect(status.printed.join('\n')).toContain('bianbu-version')
    const url = await run(['rule', 'bianbu-version', 'get'])
    expect(url.printed.join('')).toContain('http://nexus.test/repository/raw/k3/version/bianbu/v4.0.11/Bianbu-LXQt-UEFI-K3-v4.0.11-20261220.tar.gz')
    expect(url.calls[0]).toMatchObject({ method: 'GET', path: '/api/nexus-images/autocache/rules/bianbu-version/url' })
    const json = await run(['rule', 'bianbu-version', 'get', '--json'], { json: true })
    expect(JSON.parse(json.printed.join(''))).toMatchObject({ ruleId: 'bianbu-version', version: '4.0.11', baseline: '4.0.10' })
    const refreshed = await run(['rule', 'bianbu-version', 'get', '--refresh'])
    expect(refreshed.calls[0]!.path).toContain('?refresh=1')
  })

  it('previews a rule, toggles the switch, prints the rule file and the cache', async () => {
    const preview = await run(['rule', 'bianbu-version', 'preview'])
    expect(preview.printed.join('\n')).toContain('4.0.11')
    expect(preview.printed.join('\n')).toContain('http://nexus.test/u')
    const enabled = await run(['enable'])
    expect(enabled.calls[0]).toMatchObject({ method: 'POST', path: '/api/nexus-images/autocache/enabled', body: { enabled: true } })
    expect(enabled.printed.join('\n')).toContain('已开启')
    const config = await run(['config'])
    expect(config.printed.join('\n')).toContain('/var/lib/boardlab/nexus-images/autocache.yaml')
    const cache = await run(['cache'])
    expect(cache.printed.join('\n')).toContain('Bianbu.tar.gz')
    const removed = await run(['cache', 'remove', 'bianbu-version', 'a'.repeat(64)], { answer: { removed: true } })
    expect(removed.calls[0]).toMatchObject({ method: 'POST', path: '/api/nexus-images/autocache/cache/remove', body: { rule: 'bianbu-version', sha256: 'a'.repeat(64) } })
    expect(removed.printed.join('\n')).toContain('删了')
  })

  it('runs a manual check through the stream and passes its exit code on', async () => {
    const ok = await run(['run', 'bianbu-version', '--dry-run'], { answer: { code: 0 }, stream: { code: 0, output: '[bianbu-version] 发现新版本 4.0.11\n' } })
    expect(ok.calls[0]).toMatchObject({ method: 'POST', path: '/api/nexus-images/autocache/run', body: { rule: 'bianbu-version', dryRun: true } })
    expect(ok.exitCode).toBeUndefined()
    const failed = await run(['run'], { answer: { code: 0 }, stream: { code: 1, output: '失败了\n' } })
    expect(failed.exitCode).toBe(1)
    await expect(run(['nope'])).rejects.toThrow(/不认识的用法/)
    await expect(run(['rule'])).rejects.toThrow(/用法/)
  })
})
