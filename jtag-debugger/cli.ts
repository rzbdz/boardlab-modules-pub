/**
 * `boardlab jtag`: drive a debugger the way an agent needs — send a gdb command, get back what gdb printed.
 *
 *   boardlab jtag list                       调试器、接线与开关
 *   boardlab jtag attach <debugger> <board>  标记接上（像把探针插到板子上），不占锁
 *   boardlab jtag detach <debugger>          拔下
 *   boardlab jtag regs <debugger>            目标与寄存器
 *   boardlab jtag send <debugger> <命令…>     直接发一句 gdb 命令，返回它的输出
 *   boardlab jtag reset <debugger>           重开 gdb（板子复位后旧的 gdb 已经连不上了）
 *
 * `send` is the same path a person types into: the command goes into the one gdb on the host (its tmux session), and the
 * reply is read back. No second gdb, so it never fights OpenOCD's single client with the page.
 */
import type { RemoteCommand, RemoteCommandGroup } from 'boardlab'

interface Debugger { id: string, title: string, ssh: string, state: string, attached: string | null, holder: string | null, shell: boolean, gdb?: string, lostReason?: string, advice?: string }
interface DetachReport {
  killed: Array<{ pid: number, name: string, detail?: string }>
  stopped: string[]
  occupied: Array<{ port: string, pids: number[], name?: string }>
  clients: number
  failures: string[]
  ok: boolean
}
interface Snapshot { host: string, reachable: boolean, reason?: string | null, examined?: boolean, unavailable?: number, hint?: string | null, lostReason?: string | null, advice?: string | null, tclPaused?: boolean, targets: Array<{ name: string, state: string }>, halts: number, registers: Array<{ label: string, value: string }> }

const jtag: RemoteCommand = {
  name: 'jtag', noBoard: true,
  usage: [
    'jtag list\t调试器、接在哪块板、有没有在跑的 gdb',
    'jtag attach <debugger> <board>\t标记接上（不占板子的锁；board 可以是槽位）',
    'jtag detach <debugger>\t拔下：结束 gdb/tmux，停掉它的 OpenOCD 并等端口释放，报告清理结果',
    'jtag regs <debugger>\t目标与寄存器',
    'jtag send <debugger> <gdb 命令…>\t发一句 gdb 命令，返回输出（先 boardlab lock 这块板子）',
    'jtag interrupt <debugger>\t按 Ctrl-C（打断正卡住的 continue）',
    'jtag reset <debugger>\t重开调试：板子复位后旧 gdb/OpenOCD 都连不上，这里一起重开（探针是夹具，不用拿锁）',
    '说明：出现 DM busy / dmstatus=0x0 / dtcmcs 异常 / LIBUSB_ERROR_NO_DEVICE / examination failed 时不要反复重试；',
    '      按提示「断电重上电」（先上电、串口到目标阶段后再启动 OpenOCD），再 boardlab jtag reset。',
    '      外设寄存器读写默认已设 monitor riscv virt2phys_mode off 与 monitor riscv set_mem_access sysbus。',
    '      掉线/异常时：gdb 屏幕自动重连最多 3 次（退避，共享预算），之后标 lost 并停止、不再刷屏；',
    '      DM busy / E0E / dmstatus / dtmcs / LIBUSB / 目标 disconnected 等致命错误立即停止不重试。',
    '      恢复：修好探针/电源后 boardlab jtag reset <debugger>（或页面「重开调试」）。',
  ],
  async run({ args, client, out, token }) {
    const [what] = args
    const call = <T>(method: 'GET' | 'POST', path: string, body?: unknown) => client.call<T>(method, path, body)
    const list = async () => (await call<{ debuggers: Debugger[] }>('GET', '/api/jtag/debuggers')).debuggers
    const one = async (id: string) => {
      const found = (await list()).find(item => item.id === id)
      if (!found) throw new Error(`没有调试器 ${id}：boardlab jtag list 看看有哪些`)
      return found
    }
    // The board a debugger is wired to, as this CLI's lock store knows it: what a command or a restart proves with.
    const lockOf = async (id: string) => {
      const found = await one(id)
      return found.attached ? token(found.attached) : null
    }

    if (!what || what === 'list') {
      const debuggers = await list()
      out(debuggers, () => {
        if (!debuggers.length) return console.log('还没有调试器：在 boardd.json 里给 jtag-debugger 配 hosts')
        for (const item of debuggers) {
          const gdb = item.attached ? (item.gdb === 'lost' ? '  gdb 已断开（需重开）' : item.shell ? '  gdb 在跑' : '') : ''
          console.log(`${item.id}  ${item.attached ? `接在 ${item.attached}` : '未接'}${item.holder ? `（${item.holder} 标的）` : ''}${gdb}  ${item.title}`)
          if (item.lostReason) console.log(`  ${item.lostReason}${item.advice ? `；${item.advice}` : ''}`)
        }
      })
      return
    }

    if (what === 'attach') {
      const [, id, board] = args
      if (!id || !board) throw new Error('用法：boardlab jtag attach <debugger> <board>')
      await call('POST', '/api/jtag/attach', { debugger: id, board, purpose: 'boardlab jtag attach' })
      console.log(`${id} 已标记接在 ${board}`)
      return
    }

    if (what === 'detach') {
      const [, id] = args
      if (!id) throw new Error('用法：boardlab jtag detach <debugger>')
      const done = await call<{ detached: Debugger | null, cleanup?: DetachReport }>('POST', '/api/jtag/detach', { debugger: id })
      const cleanup = done.cleanup
      const head = done.detached ? `${id} 已拔下` : `${id} 本来就没接在板子上（已清理残留进程）`
      if (!cleanup) return console.log(head)
      const killed = cleanup.killed.length ? cleanup.killed.map(item => `${item.name} pid ${item.pid}`).join('、') : '无残留进程'
      console.log(`${head}；清理：${killed}${cleanup.stopped.length ? `；已停：${cleanup.stopped.join('、')}` : ''}`)
      if (!cleanup.ok) {
        for (const line of cleanup.failures) console.error(`  未清干净：${line}`)
        throw new Error(`拔下未清干净：${cleanup.failures[0] ?? '端口或进程仍被占用'}`)
      }
      return
    }

    if (what === 'regs') {
      const [, id] = args
      if (!id) throw new Error('用法：boardlab jtag regs <debugger>')
      const snap = await call<Snapshot>('GET', `/api/jtag/snapshot?debugger=${encodeURIComponent(id)}`)
      out(snap, () => {
        if (!snap.reachable) return console.log(`连不上：${snap.reason ?? ''}`)
        const counts = new Map<string, number>()
        for (const target of snap.targets) counts.set(target.state, (counts.get(target.state) ?? 0) + 1)
        console.log(`目标 ${snap.targets.length} 个：${[...counts].map(([state, n]) => `${state} ${n}`).join(' · ')}`)
        if (snap.hint) console.log(`  ${snap.hint}`)
        if (snap.advice) console.log(`  处理建议：${snap.advice}`)
        if (snap.tclPaused) console.log('  调试会话占用中：本次只读目标表，不读寄存器')
        // A board that was running when it was asked: the snapshot stopped it to read, and started it again.
        if (snap.halts) console.log('  目标在跑，读之前先停下，读完又跑起来了')
        for (const entry of snap.registers) console.log(`  ${entry.label} = ${entry.value}`)
      })
      return
    }

    if (what === 'interrupt') {
      const [, id] = args
      if (!id) throw new Error('用法：boardlab jtag interrupt <debugger>')
      // A lone Ctrl-C byte: the shell writes it to gdb as the key it is.
      await call('POST', '/api/jtag/shell/input', { id, data: '\u0003', token: await lockOf(id) })
      console.log(`${id}：已发 Ctrl-C`)
      return
    }

    if (what === 'reset') {
      const [, id] = args
      if (!id) throw new Error('用法：boardlab jtag reset <debugger>')
      const done = await call<{ ok: boolean, openocd: boolean, gdb?: boolean, stage?: string, note?: string, logTail?: string, needsPowerCycle?: boolean, advice?: string, diagnosis?: string }>('POST', '/api/jtag/shell/reset', { debugger: id })
      if (!done.ok) {
        console.error(`${id}：${done.note || '重开失败'}`)
        if (done.advice) console.error(`处理建议：${done.advice}`)
        if (done.logTail) console.error(done.logTail.split('\n').slice(-8).join('\n'))
        if (done.needsPowerCycle) console.error('（这是通信/DM/探针状态异常，不是配置问题：不要再重试或 halt/resume；请断电重上电后再 reset）')
        else if (!done.gdb && done.openocd === false) console.error('（可以稍后再试一次 boardlab jtag reset）')
        throw new Error(`重开调试失败：${done.note || '未通过验证'}`)
      }
      console.log(done.openocd ? `${id}：OpenOCD 与 gdb 都已重开（目标已通过 examination，gdb 已连上）` : `${id}：gdb 已重开并连上；${done.note || 'OpenOCD 没动'}`)
      return
    }

    if (what === 'send') {
      const [, id, ...words] = args
      const command = words.join(' ')
      if (!id || !command) throw new Error('用法：boardlab jtag send <debugger> <gdb 命令…>')
      const reply = await call<{ output: string }>('POST', '/api/jtag/shell/command', { debugger: id, command, token: await lockOf(id) })
      console.log(reply.output.trim() || '（没有输出）')
      return
    }

    throw new Error('用法：boardlab jtag list|attach|detach|regs|send|interrupt|reset（boardlab help jtag）')
  },
}

export const commands: RemoteCommandGroup = { id: 'jtag', summary: 'JTAG 调试器：标记接上、看目标与寄存器、发 gdb 命令', title: '调试', commands: [jtag] }
