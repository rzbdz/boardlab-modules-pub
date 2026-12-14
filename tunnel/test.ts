/**
 * The tunnel against a real BoardLab and a fake host: a board on a board host runs its command on that host, reached the
 * way boardd reaches the host (the lab's ssh URL, its jump host when it has one), with the board's address filled in; a
 * board on this machine runs here. Nothing here runs a real ssh or scp: the host and this machine are given as functions.
 */
import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from 'boardlab-core/core/db.ts'
import { BoardLab } from 'boardlab-core/core/lab.ts'
import { fill, SHELLS, targetOf, tunnel, tunnelCommand, wordsOf } from './index.ts'

const dirs: string[] = []
const dir = () => { const made = mkdtempSync(join(tmpdir(), 'boardlab-tunnel-')); dirs.push(made); return made }
process.on('exit', () => { for (const made of dirs) rmSync(made, { recursive: true, force: true }) })

/** One lab: a local board (this machine) and a lab board reached over `boardctrld+ssh://`. */
function bench() {
  const lab = new BoardLab({ db: openDatabase(join(dir(), 'tunnel.sqlite')), now: () => Date.parse('2026-12-07T10:00:00Z') })
  // A backend this test registers: `local` is boardd's default one, and a lab needs an instance of its own.
  lab.backends.register('local', {
    kind: 'local',
    relay: { reset: async () => {}, enterDownload: async () => {} },
    serial: { open: async () => { throw new Error('none') } },
    download: { stage: async () => '', present: async () => false },
  }, { configurable: false, isDefault: true })
  lab.boards.add('user:dana', { name: 'local-1' })
  return lab
}

/** The endpoint's stream, collected: the lines and the exit. */
async function run(lab: BoardLab, body: Record<string, unknown>, holder = 'user:dana'): Promise<{ out: string, exit: any, error: string | null }> {
  const found = lab.api.match('POST', '/api/tunnel')
  if (!found) throw new Error('no POST /api/tunnel')
  const reply = await found.endpoint.handle({ query: new URLSearchParams(), params: found.params, body, caller: { holder, local: true } } as never) as {
    start: (emit: (event: string, data: unknown) => void, end: () => void, signal: AbortSignal) => Promise<void>
  }
  let out = '', exit: any = null, error: string | null = null
  await reply.start((event, data) => {
    const value = data as { text?: string, message?: string }
    if (event === 'out') out += value.text ?? ''
    else if (event === 'exit') exit = value
    else if (event === 'error') error = value.message ?? ''
  }, () => {}, new AbortController().signal)
  return { out, exit, error }
}

describe('tunnel: where a command runs', () => {
  it('reads a command as a shell does, keeps quotes and fills the board\'s place', () => {
    expect(wordsOf(`ssh root@<addr> "uname -a" && echo done`)).toEqual(['ssh', 'root@<addr>', 'uname -a', '&&', 'echo', 'done'])
    expect(wordsOf(`scp "my file.tar" root@<addr>:/root/`)).toEqual(['scp', 'my file.tar', 'root@<addr>:/root/'])
    expect(fill('root@<addr>', { board: 'k3-pico-itx', host: 'lab.example.com' })).toBe('root@lab.example.com')
    // The board's own address when the lab reports it; the host's when it does not.
    expect(fill('root@<addr>', { board: 'k3-pico-itx', host: 'lab.example.com', addr: 'board.example.com' })).toBe('root@board.example.com')
    expect(fill('ping $BOARD_IP', { board: 'b', host: 'h', addr: '10.0.0.5' })).toBe('ping 10.0.0.5')
    expect(fill('<host>:<board>', { board: 'b', host: 'h', addr: '10.0.0.5' })).toBe('h:b')
    expect(fill('$BOARD_HOST/$BOARD', { board: 'k3-pico-itx', host: 'lab.example.com' })).toBe('lab.example.com/k3-pico-itx')
  })

  it('refuses a line that is not one of the commands a tunnel offers', () => {
    expect(SHELLS).toContain('ssh')
    expect(() => tunnelCommand('rm -rf /', { board: 'b', host: 'h' })).toThrow(/tunnel 只跑/)
    expect(() => tunnelCommand('', { board: 'b', host: 'h' })).toThrow()
    expect(tunnelCommand('ssh root@<addr> reboot', { board: 'b', host: 'h' })).toBe('ssh root@h reboot')
    // A word with a space or a quote is quoted for the host's shell, not split by it.
    expect(tunnelCommand(`scp "my file" root@<addr>:/x`, { board: 'b', host: 'h' })).toBe(`scp 'my file' root@h:/x`)
  })

  it('reads a lab\'s url as the host it is, and its loopback as this machine', () => {
    expect(targetOf('boardctrld+ssh://root@lab.example.com:8765')).toEqual({ host: 'lab.example.com', user: 'root', local: false })
    expect(targetOf('bspd+ssh://root@board-host.example.com:8765')).toMatchObject({ host: 'board-host.example.com', user: 'root', local: false })
    expect(targetOf('boardctrld+http://127.0.0.1:8765')).toMatchObject({ host: '127.0.0.1', local: true })
  })

  it('runs a local board\'s command here, unchanged', async () => {
    const lab = bench()
    const lines: string[] = []
    lab.use(tunnel({ local: async (command, options) => { lines.push(command); options.onLine?.('Linux boardlab'); return { code: 0, stdout: 'Linux boardlab\n', stderr: '' } } }))
    const result = await run(lab, { board: 'local-1', command: 'ping -c1 <addr>' })
    expect(result.exit).toMatchObject({ code: 0, host: 'local' })
    // A local board's `<addr>` is this machine's name, not the literal 'localhost' (Node sets no HOSTNAME).
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/^ping -c1 (?!localhost$)\S+$/)
    expect(result.out).toContain('Linux boardlab')
  })

  it('runs a board on a lab\'s host through that host, with the lab\'s jump host, and fills in the board\'s address', async () => {
    const lab = bench()
    // The lab a board sits on: reached over ssh, with a jump host.
    lab.kernel.settings('lab.rack').set('url', 'boardctrld+ssh://root@lab.example.com:8765')
    lab.kernel.settings('lab.rack').set('jump', 'user@jumphost')
    lab.kernel.settings('lab.rack').set('enabled', '1')
    lab.backends.register('rack', {
      kind: 'rack',
      relay: { reset: async () => {}, enterDownload: async () => {} },
      serial: { open: async () => { throw new Error('none') } },
      download: { stage: async () => '', present: async () => false },
    }, { configurable: true })
    lab.kernel.db.prepare("INSERT OR REPLACE INTO boards(name, source, lab, lab_device) VALUES(?,?,?,?)").run('rack-b1', 'manual', 'rack', 'dut-1')
    // The lab sees the board's own system running, at its own address.
    lab.boards.addView(board => {
      if (board.name === 'rack-b1') board.lab = {
        id: 'rack', device: 'dut-1', online: true, ip: 'board.example.com', heldBy: null, leaseError: null, leaseLapsedAt: null,
        attention: null, attentionRequest: null, canConfirm: false, empty: false, slotGone: false, canRefresh: false,
        stale: null, mediaBoot: null, sdks: [], progress: null, canFlashPackage: false, packages: null,
      }
    })
    const seen: Array<{ address: string, jump?: string, command: string }> = []
    lab.use(tunnel({
      reach: async (access) => ({
        target: access.address, local: false,
        run: async (command) => { seen.push({ address: access.address, jump: access.jump, command }); return { code: 0, stdout: '', stderr: '' } },
        put: async () => {},
      }),
    }))
    const result = await run(lab, { board: 'rack-b1', command: 'ssh root@<addr> uname -a' })
    // The command runs on the lab's host; `<addr>` is the board's own address the lab reported, not the host's.
    expect(seen).toEqual([{ address: 'root@lab.example.com', jump: 'user@jumphost', command: 'ssh root@board.example.com uname -a' }])
    expect(result.exit).toMatchObject({ code: 0, host: 'lab.example.com' })
  })

  it('runs on a host named directly, with no board', async () => {
    const lab = bench()
    const seen: string[] = []
    lab.use(tunnel({ reach: async (access) => ({
      target: access.address, local: false,
      run: async (command) => { seen.push(`${access.address} ${command}`); return { code: 0, stdout: '', stderr: '' } },
      put: async () => {},
    }) }))
    const result = await run(lab, { via: 'root@lab.example.com', jump: 'user@jumphost', command: 'ping -c1 10.0.0.5' })
    expect(seen).toEqual(['root@lab.example.com ping -c1 10.0.0.5'])
    expect(result.exit).toMatchObject({ code: 0, host: 'lab.example.com' })
  })

  it('refuses a command that is not a tunnel command, and says which board is missing', async () => {
    const lab = bench()
    lab.use(tunnel({ local: async () => ({ code: 0, stdout: '', stderr: '' }) }))
    // A command that is not one of the tunnel's is refused before anything runs on the host: the API answers 400.
    await expect(run(lab, { board: 'local-1', command: 'rm -rf /' })).rejects.toThrow(/tunnel 只跑/)
    await expect(run(lab, { command: 'ssh root@<addr>' })).rejects.toThrow(/哪块板子|--via/)
  })
})
