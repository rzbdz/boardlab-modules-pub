/**
 * `boardlab tunnel <board> "<command>"`: run a command where the board is — on its host, reached the way boardd
 * reaches that host — so a person or an agent can `ssh`, `scp`, `ping` or `tftp` into the board's network through the
 * host, instead of needing a route to them from wherever the CLI runs. `<addr>` is the board's address, `<host>` the
 * machine it is attached to, `<board>` its name (`$BOARD_IP`, `$BOARD_HOST`, `$BOARD` are the same three).
 *
 *   boardlab tunnel <board> "ssh root@<addr> uname -a"
 *   boardlab tunnel <board> "scp build.tar.gz root@<addr>:/root/"
 *   boardlab tunnel <board> "ping -c1 <addr>"
 *
 * `--via user@host` runs the command on a host instead of a board (when a person knows the machine but no board names
 * it); `--jump user@jumphost` is the way in to that host, when it needs one. It runs in the boardd that loaded this
 * module, where boardd's own keys and the host's lab are.
 */
import type { RemoteCommandGroup } from 'boardlab'

/** One line of a tunnel, printed as it comes: the host's own output, unchanged. */
const write = (text: string) => process.stdout.write(text)

export const commands: RemoteCommandGroup = {
  id: 'tunnel',
  title: '主机上的命令',
  summary: '经板子所在的主机跑 ssh/scp 等命令',
  commands: [
    {
      name: 'tunnel',
      usage: [
        'tunnel <board> "<命令>"\t在板子所在的主机上跑 ssh/scp/ping…；<addr> 是板子的地址（<host> 主机、<board> 名）',
        'tunnel --via <user@host> ["<命令>"]\t在一块主机上跑，不经过某块板子（没有板子时用）',
      ],
      // The board (or the host after `--via`) names the machine, not the lock target: a tunnel does not take a lock.
      noBoard: true,
      async run({ client, argv, json, flag }) {
        // The command is one argument (quoted on the command line); a few words given plainly are taken as one line too.
        const words: string[] = []
        for (let at = 0; at < argv.length; at++) {
          const arg = argv[at]!
          if (arg === '--via' || arg === '--jump') { at++; continue }
          if (arg.startsWith('--via=') || arg.startsWith('--jump=') || arg.startsWith('-')) continue
          words.push(arg)
        }
        const via = flag('via')
        const jump = flag('jump')
        const board = via ? undefined : words.shift()
        const command = words.join(' ')
        if (!command) throw new Error('用法：boardlab tunnel <board> "ssh root@<addr> …"（或者 boardlab tunnel --via user@host "…"）')
        if (!board && !via) throw new Error('要说明在哪块板子上跑：boardlab tunnel <board> "…"，或者用 --via user@host')
        const body = { command, ...(via ? { via, ...(jump ? { jump } : {}) } : { board }) }
        if (json) {
          // The answer is the command's own output and its exit code; --json gives the exit as data.
          let code = 0
          await client.streamCommand('/api/tunnel', body, (_stream, text) => write(text))
          process.exitCode = code
          return
        }
        const result = await client.streamCommand('/api/tunnel', body, (_stream, text) => write(text))
        process.exitCode = result.code
      },
    },
  ],
}
