/**
 * `boardlab tunnel <board> "<command>"`: run a command where the board is — on the machine it is attached to, reached the
 * way boardd reaches that machine — so a person or an agent can `ssh`, `scp`, `ping` or `tftp` into the board's own
 * network through its host, instead of needing a route to it from wherever the CLI runs.
 *
 * `<addr>` in the command is the board's address (its host's when the lab does not know it), `<host>` the machine it is
 * attached to, `<board>` its name; `$BOARD_IP`, `$BOARD_HOST` and `$BOARD` are the same three. A command that names none of
 * them runs on the host itself (`uname -a` asks the host). The first word must be one of `SHELLS` (ssh, scp, …), so a
 * typo does not run something else there.
 *
 * Where it runs: a board on a host reached over `boardctrld+ssh://root@host` runs on that host (with that lab's jump host,
 * when it has one); a board on boardd's own machine runs here; `--via user@host` names a host directly, for a person who
 * knows the machine but has no board on it. A host's own `ssh` keys and `~/.ssh/config` are what the command uses:
 * boardd's key is for reaching the host, not the board.
 */
import { hostname } from 'node:os'
import { BoardError, EventStream, hostsFor, isHuman, required, type Module, type PluginContext } from 'boardlab'
import type { BoardLab, Executor, Result } from 'boardlab'

/** Where a command runs: this machine, or an ssh target boardd can reach the way it reaches a board host. */
export type Place =
  | { kind: 'local', board: string, host: string, addr: string | null }
  | { kind: 'ssh', board: string, host: string, addr: string | null, address: string, jump: string | null }

/** The first word a tunneled command may have: a tunnel copies or asks, it does not run whatever a line happens to say. */
export const SHELLS = ['ssh', 'scp', 'sftp', 'rsync', 'sshpass', 'ping', 'ping6', 'tftp', 'nc', 'telnet'] as const

/** A shell line as the words a shell would give it: quotes group, backslash escapes inside double quotes. */
export function wordsOf(command: string): string[] {
  const words: string[] = []
  let at = 0
  while (at < command.length) {
    while (at < command.length && /\s/.test(command[at]!)) at++
    if (at >= command.length) break
    let word = '', quote: string | null = null
    while (at < command.length) {
      const char = command[at]!
      if (quote) {
        if (char === quote) quote = null
        else if (char === '\\' && quote === '"' && at + 1 < command.length) word += command[++at]!
        else word += char
      } else if (char === '"' || char === "'") quote = char
      else if (/\s/.test(char)) break
      else word += char
      at++
    }
    words.push(word)
  }
  return words
}

/** A word as the host's shell reads it back: bare when it is plain, single-quoted when it holds anything else. */
const quote = (word: string): string => /^[A-Za-z0-9_./=@:+,%-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`

/**
 * Fill the board's own place into a word: `root@<addr>` becomes `root@10.0.0.5`, `<host>` the host, `<board>` its name.
 * `<addr>` is the board's address when the lab knows it (its own system running); with none, the host's, so a tunnel
 * still reaches the machine the board sits on.
 */
export function fill(word: string, place: { board: string, host: string, addr?: string | null }): string {
  const addr = place.addr || place.host
  return word
    .replace(/\$\{BOARD_IP\}|\$BOARD_IP\b/g, addr).replace(/\$\{BOARD_HOST\}|\$BOARD_HOST\b/g, place.host).replace(/\$\{BOARD\}|\$BOARD\b/g, place.board)
    .replace(/<addr>/g, addr).replace(/<board>/g, place.board).replace(/<host>/g, place.host)
}

/**
 * The line the host runs, the board's place filled in and every word quoted for its shell. The first word must be one of
 * `SHELLS`: `boardlab tunnel <board> "rm -rf /"` is refused, `ssh root@<addr> reboot` is what a tunnel is for.
 */
export function tunnelCommand(command: string, place: { board: string, host: string }): string {
  const words = wordsOf(command)
  if (!words.length) throw new BoardError('invalid', '要给一条命令，例如 boardlab tunnel <board> "ssh root@<addr> uname -a"')
  if (!(SHELLS as readonly string[]).includes(words[0]!)) throw new BoardError('invalid', `tunnel 只跑 ${SHELLS.join('、')}：${words[0]} 不在里面`)
  return words.map(word => quote(fill(word, place))).join(' ')
}

/** A host URL's ssh target and whether it is this machine: `boardctrld+ssh://root@host:8765` is `root@host`. */
export function targetOf(url: string | null): { host: string, user: string | null, local: boolean } {
  const match = /^(?:boardctrld|bspd)\+(?:https?|ssh):\/\/(?:([^@/]+)@)?([^:/]+)/.exec(url ?? '')
    ?? /^(?:https?|ssh):\/\/(?:([^@/]+)@)?([^:/]+)/.exec(url ?? '')
  if (!match) return { host: hostName(), user: null, local: true }
  const [, user, host] = match
  return { host: host!, user: user ? decodeURIComponent(user) : null, local: ['localhost', '127.0.0.1', '::1'].includes(host!) }
}

/** This machine's name, as `<host>`/`$BOARD_HOST`: Node sets no `HOSTNAME` (`sh` does), so the OS's own name is asked. */
const hostName = () => { try { return hostname() || 'localhost' } catch { return 'localhost' } }

export interface TunnelOptions {
  stateDir?: string
  /** Reach a host as boardd does (its key, then this machine's ssh setup); a test gives its own, so no ssh runs. */
  reach?: (access: { address: string, user?: string, jump?: string }, say: (line: string) => void) => Promise<Executor>
  /** Run a line on this machine (a board on boardd's own machine); a test gives its own. */
  local?: (command: string, options: { signal?: AbortSignal, onLine?: (line: string) => void }) => Promise<Result>
}

/** The module: one endpoint that runs a command where a board is, streaming its output back. */
export function tunnel(options: TunnelOptions = {}): Module {
  return {
    id: 'tunnel',
    title: '主机上的命令',
    about: '在板子所在的主机上跑 ssh/scp/ping 等命令（<addr> 是板子的地址）：boardlab tunnel <board> "ssh root@<addr>"',
    tags: ['host', 'ssh', 'boards'],
    setup(lab: BoardLab, ctx: PluginContext) {
      /** Where a board runs a command: its backend's host, as boardd reaches it, and the board's own address if known. */
      const placeOf = (name: string): Place => {
        const board = lab.boards.list().find(item => item.name === name)
        if (!board) throw new BoardError('not-found', `没有板子 ${name}`)
        const addr = board.lab?.ip ?? null
        const route = lab.backends.route(name)
        if (route.id === lab.backends.defaultId) return { kind: 'local', board: board.name, host: hostName(), addr }
        const settings = lab.backends.labSettings().find(item => item.id === route.id)
        const target = targetOf(settings?.url ?? null)
        if (target.local) return { kind: 'local', board: board.name, host: hostName(), addr }
        return { kind: 'ssh', board: board.name, host: target.host, addr, address: `${target.user ? `${target.user}@` : ''}${target.host}`, jump: settings?.jump ?? null }
      }
      const stateDir = options.stateDir ?? ctx.stateDir
      const reach = options.reach ?? (stateDir ? (access: { address: string, user?: string, jump?: string }, say: (line: string) => void) => hostsFor(stateDir).reach(access, say) : null)
      const here = options.local ?? ((command: string, run: { signal?: AbortSignal, onLine?: (line: string) => void }) => hostsFor(stateDir).local().run(command, { onLine: run.onLine, signal: run.signal }))

      lab.api.add('tunnel', [{
        method: 'POST', path: '/api/tunnel',
        about: '在板子所在的主机上跑一条命令（body: {board, command}，或 {via, jump, command}）：命令以 ssh/scp/… 开头，<addr>/$BOARD_IP 换成板子的地址（实验室不知道时是主机的地址），<host>/$BOARD_HOST 是主机，输出边跑边推送',
        handle: ({ body, caller, signal }) => {
          if (!isHuman(caller.holder) && caller.local !== true) throw new BoardError('forbidden', 'tunnel 在 boardd 的机器上跑 ssh：要在那台 boardd 自己的机器上用它，或者用那块板子所在的 boardd')
          const command = String(body.command ?? '').trim()
          let place: Place
          if (body.via !== undefined && body.via !== null && body.via !== '') {
            const via = String(body.via).trim()
            const at = /^(?:([^@\s]+)@)?([A-Za-z0-9._-]+)$/.exec(via)
            if (!at) throw new BoardError('invalid', `--via 要写成 user@host：${via}`)
            const target = targetOf(`ssh://${via}`)
            if (target.local) place = { kind: 'local', board: '', host: hostName(), addr: null }
            else place = { kind: 'ssh', board: '', host: target.host, addr: null, address: via, jump: typeof body.jump === 'string' && body.jump ? body.jump : null }
          } else {
            if (!body.board) throw new BoardError('invalid', '要说哪块板子，或者用 --via user@host')
            place = placeOf(lab.boards.resolve(required(body.board, 'board')))
          }
          const line = tunnelCommand(command, place)
          return new EventStream(async (emit, end) => {
            const out = (stream: 'stdout' | 'stderr', text: string) => emit('out', { stream, text })
            try {
              const started = Date.now()
              if (place.kind === 'local') {
                const result = await here(line, { signal, onLine: text => out('stdout', `${text}\n`) })
                if (result.stderr) out('stderr', result.stderr)
                emit('exit', { code: result.code ?? 1, command: line, host: 'local' })
              } else {
                if (!reach) throw new BoardError('invalid', '这个 boardd 没有 ssh 设置（没有状态目录），tunnel 去不了别的机器')
                const exec = await reach({ address: place.address, jump: place.jump ?? undefined }, text => out('stderr', `${text}\n`))
                const result = await exec.run(line, { signal, onLine: text => out('stdout', `${text}\n`) })
                if (result.stderr) out('stderr', result.stderr)
                emit('exit', { code: result.code ?? 1, command: line, host: place.host, ms: Date.now() - started })
              }
            } catch (error) { emit('error', { message: (error as Error).message }) } finally { end() }
          })
        },
      }])
    },
  }
}

export default tunnel
