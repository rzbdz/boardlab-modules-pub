/**
 * `boardlab jtag`: drive a debugger the way an agent needs — status, attach with scenario options, send a gdb command,
 * continue, reset, segmented dump, named snapshots and logs.
 *
 *   boardlab jtag list                       调试器、接线与开关
 *   boardlab jtag status <debugger>          当前场景/拓扑/实际 OpenOCD 与 gdb 设置、目标、gdb、日志诊断摘要
 *   boardlab jtag attach <debugger> <board>  标记接上（可带 --mode/--topology/--cores/--virt2phys/--mem-access/--timeout/--cfg/--log/--profile）
 *   boardlab jtag detach <debugger>          拔下
 *   boardlab jtag regs <debugger>            目标与寄存器
 *   boardlab jtag send <debugger> <命令…>     直接发一句 gdb 命令，返回它的输出
 *   boardlab jtag continue <debugger>        释放 halt 并验证目标真的在跑（alias: resume）
 *   boardlab jtag reset <debugger>           重开 OpenOCD + gdb（验证 examination 和 gdb 连上）
 *   boardlab jtag settings <debugger> …      切换场景/拓扑/模式/超时/cfg/log 或加载 profile（切换后探针验证）
 *   boardlab jtag profiles [save|delete]     列出/保存/删除场景 profile
 *   boardlab jtag dump <debugger> <start> <length>  分段内存 dump（stop-on-error、过滤良性噪声）
 *   boardlab jtag snapshots <debugger>       命名快照（寄存器/dump）：列表/保存/导出 txt|zip/对比/删除
 *   boardlab jtag logs <debugger> [--kind openocd|gdb] [--out 文件] [--format txt|zip]
 *
 * `send` is the same path a person types into: the command goes into the one gdb on the host (its tmux session), and the
 * reply is read back. No second gdb, so it never fights OpenOCD's single client with the page.
 */
import { writeFileSync } from 'node:fs'
import type { RemoteCommand, RemoteCommandGroup } from 'boardlab'
import { ERROR_SHEET } from './diagnose.ts'
import { extractOverrideFields } from './profiles.ts'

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
interface Status { id: string, state: string, board: string | null, gdb: string, hint: string | null, targetState: string, lines: string[], diagnosis: { healthy: boolean } }
interface ContinueAnswer { ok: boolean, state: string, targets: Array<{ name: string, state: string }>, note: string, logTail?: string, advice?: string }
interface DumpResult { ok: boolean, start: number, length: number, segmentBytes: number, bytesRead: number, segments: Array<{ address: string, words: Array<{ address: string, value: string }>, error?: string }>, filteredBenign: number, error: string | null, stoppedAt: string | null, saved?: string, name?: string }
interface Profile { name: string, about?: string, builtin?: boolean, scenario?: string, topology?: string, timeoutSec?: number, cfg?: string, log?: string, virt2phys?: string, memAccess?: string, cores?: string }

const shortTargets = (targets: Array<{ name: string, state: string }>) => {
  const counts = new Map<string, number>()
  for (const target of targets) counts.set(target.state, (counts.get(target.state) ?? 0) + 1)
  return targets.length ? `${targets.length} 个（${[...counts].map(([state, n]) => `${state} ${n}`).join(' · ')}）` : '无'
}

const jtag: RemoteCommand = {
  name: 'jtag', noBoard: true,
  usage: [
    'jtag list\t调试器、接在哪块板、有没有在跑的 gdb',
    'jtag status <debugger>\t当前场景/拓扑/实际 OpenOCD 与 gdb 设置、目标、gdb 是否 live、日志诊断摘要',
    'jtag attach <debugger> <board> [--mode physical|linux-virtual|firmware] [--topology 1x1|2x2|4x4|custom] [--cores NxM] [--clusters "0 1"] [--coreids "0 1;0 1 2 3"] [--virt2phys off|on|sw|hw|none] [--mem-access sysbus|abstract|progbuf|none] [--timeout 秒] [--cfg 配置文件] [--log 日志路径] [--profile 名字] [--running]\t标记接上并按选项切换设置（已接上时重开并验证）',
    'jtag detach <debugger>\t拔下：结束 gdb/tmux，停掉它的 OpenOCD 并等端口释放，报告清理结果',
    'jtag regs <debugger>\t目标与寄存器',
    'jtag send <debugger> <gdb 命令…>\t发一句 gdb 命令，返回输出（先 boardlab lock 这块板子）',
    'jtag continue <debugger> (alias: resume)\t继续运行：释放 attach/reset 留下的 halted，验证 hart 真的 running；串口/boardlab boot 前先执行',
    'jtag interrupt <debugger>\t按 Ctrl-C（打断正卡住的 continue）',
    'jtag reset <debugger>\t重开调试：板子复位后旧 gdb/OpenOCD 都连不上，这里一起重开（探针是夹具，不用拿锁）；完成后目标停住，要跑串口/启动先 jtag continue',
    'jtag settings <debugger> [--mode …] [--topology …] [--cores …] [--clusters …] [--coreids …] [--virt2phys …] [--mem-access …] [--timeout 秒] [--cfg 文件] [--log 路径] [--profile 名字] [--clear] [--no-verify]\t切换场景/模式/拓扑/超时/cfg/log；已接上时重开 OpenOCD+gdb 并探针验证',
    'jtag verify <debugger>\t探针验证：读已知寄存器（PC）并检查 OpenOCD 日志无错误（过滤良性噪声）',
    'jtag profiles [list]\t列出场景 profile（内置 + 保存的）',
    'jtag profiles save <name> [--mode …] [--topology …] [--virt2phys …] [--mem-access …] [--timeout 秒] [--cfg …] [--log …] [--about 说明]\t保存一个场景 profile',
    'jtag profiles delete <name>\t删除保存的 profile',
    'jtag dump <debugger> <start> <length> [--segment 字节] [--width 4] [--name 快照名] [--out 文件]\t分段内存 dump（stop-on-error、过滤 benign access-size 噪声）；--name 同时存为命名快照',
    'jtag snapshots <debugger>\t列出命名快照（寄存器/dump）',
    'jtag snapshot save <debugger> <name>\t把当前寄存器存成命名快照',
    'jtag snapshot export <debugger> <name> --out 文件 [--format txt|zip]\t导出命名快照（txt 或 zip）',
    'jtag snapshot compare <debugger> <a> <b>\t对比两个命名快照（寄存器或 dump 的差异）',
    'jtag snapshot delete <debugger> <name>\t删除命名快照',
    'jtag logs <debugger> [--kind openocd|gdb] [--format txt|zip] [--out 文件]\t导出 OpenOCD 或 gdb 日志（默认打印，--out 写文件）',
    'jtag errors\t错误速查表（OpenOCD/gdb 日志模式 → 含义与建议）',
    '说明：出现 DM busy / dmstatus=0x0 / dtcmcs 异常 / LIBUSB_ERROR_NO_DEVICE / examination failed 时不要反复重试；',
    '      按提示「断电重上电」（先上电、串口到目标阶段后再启动 OpenOCD），再 boardlab jtag reset。',
    '      外设寄存器读写默认已设 monitor riscv virt2phys_mode off 与 monitor riscv set_mem_access sysbus（physical/firmware 场景）。',
    '      掉线/异常时：gdb 屏幕自动重连最多 3 次（退避，共享预算），之后标 lost 并停止、不再刷屏；',
    '      DM busy / E0E / dmstatus / dtmcs / LIBUSB / 目标 disconnected 等致命错误立即停止不重试。',
    '      恢复：修好探针/电源后 boardlab jtag reset <debugger>（或页面「重开调试」）。',
    '      注意：attach/reset 后目标停在 halted，串口输出会停、boardlab boot 的 faststage 会报 Write to device failed；先 boardlab jtag continue <debugger>。',
  ],
  async run({ args, flags, flag, client, out, token }) {
    const [what] = args
    const call = <T>(method: 'GET' | 'POST', path: string, body?: unknown, headers?: Record<string, string>) => client.call<T>(method, path, body, undefined, headers)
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
    const writeOut = (file: string, data: string | Uint8Array) => {
      writeFileSync(file, typeof data === 'string' ? data : Buffer.from(data))
      console.log(`已写入 ${file}`)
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

    if (what === 'errors') {
      const pattern = args[1] ? new RegExp(args[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') : null
      const needle = String(args[1] ?? '')
      // A keyword like `LIBUSB` / `tap-disabled` matches the row whose log pattern contains it; plain words match title/meaning.
      const rows = pattern ? ERROR_SHEET.filter(entry => pattern.test(entry.id) || pattern.test(entry.title) || pattern.test(entry.meaning) || pattern.test(entry.advice) || entry.pattern.source.toLowerCase().includes(needle.toLowerCase()) || needle.toLowerCase().split(/[^a-z0-9_]+/).some(part => part.length >= 3 && new RegExp(entry.pattern.source, 'i').test(part))) : ERROR_SHEET
      out(rows.map(entry => ({ id: entry.id, title: entry.title, meaning: entry.meaning, advice: entry.advice, benign: !!entry.benign })), () => {
        if (!rows.length) return console.log(`没有匹配 "${args[1]}" 的错误条目（boardlab jtag errors 看全部）`)
        for (const entry of rows) {
          console.log(`${entry.benign ? '[良性] ' : ''}${entry.title}`)
          console.log(`  含义：${entry.meaning}`)
          console.log(`  建议：${entry.advice}`)
        }
      })
      return
    }

    if (what === 'status') {
      const [, id] = args
      if (!id) throw new Error('用法：boardlab jtag status <debugger>')
      const status = await call<Status>('GET', `/api/jtag/status?debugger=${encodeURIComponent(id)}`)
      out(status, () => { for (const line of status.lines) console.log(line) })
      return
    }

    if (what === 'verify') {
      const [, id] = args
      if (!id) throw new Error('用法：boardlab jtag verify <debugger>')
      const done = await call<{ verify?: { ok: boolean, note: string, pc?: string | null, logTail?: string }, ok?: boolean, note?: string }>('POST', '/api/jtag/attach/verify', { debugger: id, verify: true })
      const verify = done.verify ?? { ok: !!done.ok, note: done.note ?? '' }
      out(verify, () => {
        console.log(verify.note)
        if (!verify.ok && verify.logTail) console.error(verify.logTail.split('\n').slice(-8).join('\n'))
      })
      if (!verify.ok) throw new Error(`探针验证失败：${verify.note}`)
      return
    }

    if (what === 'attach') {
      const [, id, board] = args
      if (!id || !board) throw new Error('用法：boardlab jtag attach <debugger> <board> [--mode …] [--topology …] [--cores …] [--virt2phys …] [--mem-access …] [--timeout …] [--cfg …] [--log …] [--profile …]')
      const fields = extractOverrideFields(flags)
      await call('POST', '/api/jtag/attach', { debugger: id, board, purpose: flag('purpose') ?? 'boardlab jtag attach' })
      if (Object.keys(fields).length) {
        const switched = await call<{ verify?: { ok: boolean, note: string, logTail?: string }, reset?: { ok?: boolean, note?: string } }>('POST', '/api/jtag/settings', { debugger: id, ...fields, token: await lockOf(id), verify: fields.running ? false : undefined })
        console.log(`${id} 已标记接在 ${board}，设置已切换${switched.verify ? `：${switched.verify.note}` : ''}`)
        if (switched.verify && !switched.verify.ok) console.log(`警告：${switched.verify.note}${switched.verify.logTail ? `\n${switched.verify.logTail.split('\n').slice(-8).join('\n')}` : ''}`)
      } else {
        console.log(`${id} 已标记接在 ${board}`)
      }
      if (fields.running) {
        const running = await call<ContinueAnswer>('POST', '/api/jtag/continue', { debugger: id, token: await lockOf(id) })
        console.log(`继续运行：${running.note}`)
        if (!running.ok) {
          if (running.logTail) console.error(running.logTail.split('\n').slice(-8).join('\n'))
          throw new Error(`继续运行失败：${running.note}`)
        }
      }
      return
    }

    if (what === 'settings') {
      const [, id] = args
      if (!id) throw new Error('用法：boardlab jtag settings <debugger> [--mode …] [--topology …] [--cores …] [--virt2phys …] [--mem-access …] [--timeout …] [--cfg …] [--log …] [--profile …] [--clear] [--no-verify]')
      const fields = extractOverrideFields(flags)
      const clear = flags.has('clear')
      if (!Object.keys(fields).length && !clear) throw new Error('没有要改的设置：给 --mode/--topology/--cores/--clusters/--coreids/--virt2phys/--mem-access/--timeout/--cfg/--log/--profile，或 --clear 清除覆盖')
      const done = await call<{ verify?: { ok: boolean, note: string, logTail?: string }, reset?: { ok?: boolean, note?: string }, status?: Status, settings?: { gdb: { monitors: string[] }, topology: { about: string }, openocd: { argv: string[], logPath: string } } }>('POST', '/api/jtag/settings', { debugger: id, ...fields, ...(clear ? { clear: true } : {}), verify: flags.has('no-verify') ? false : undefined, token: await lockOf(id) })
      if (done.status?.lines) for (const line of done.status.lines) console.log(line)
      if (done.reset && done.reset.ok === false) {
        console.error(`重开失败：${done.reset.note ?? ''}`)
        throw new Error(`切换后重开失败：${done.reset.note ?? '未通过验证'}`)
      }
      if (done.verify) {
        if (done.verify.ok) console.log(done.verify.note)
        else {
          console.error(done.verify.note)
          if (done.verify.logTail) console.error(done.verify.logTail.split('\n').slice(-8).join('\n'))
          throw new Error(`探针验证失败：${done.verify.note}`)
        }
      }
      return
    }

    if (what === 'profiles') {
      const [, sub, name] = args
      if (!sub || sub === 'list') {
        const { profiles } = await call<{ profiles: Profile[] }>('GET', '/api/jtag/profiles')
        out(profiles, () => {
          for (const item of profiles) {
            const bits = [item.scenario && `场景 ${item.scenario}`, item.topology && `拓扑 ${item.topology}`, item.virt2phys && `virt2phys ${item.virt2phys}`, item.memAccess && `mem_access ${item.memAccess}`, item.timeoutSec !== undefined && `超时 ${item.timeoutSec}s`, item.cfg && `cfg ${item.cfg}`, item.log && `log ${item.log}`].filter(Boolean).join('，')
            console.log(`${item.name}${item.builtin ? '（内置）' : ''}  ${bits || '无设置'}${item.about ? `  — ${item.about}` : ''}`)
          }
        })
        return
      }
      if (sub === 'save') {
        if (!name) throw new Error('用法：boardlab jtag profiles save <name> [--mode …] [--topology …] [--virt2phys …] [--mem-access …] [--timeout …] [--cfg …] [--log …]')
        const fields = extractOverrideFields(flags)
        const { profile } = await call<{ profile: Profile }>('POST', '/api/jtag/profiles', { name, about: flag('about'), ...fields })
        console.log(`已保存 profile ${profile.name}`)
        return
      }
      if (sub === 'delete') {
        if (!name) throw new Error('用法：boardlab jtag profiles delete <name>')
        await call('POST', '/api/jtag/profiles/delete', { name })
        console.log(`已删除 profile ${name}`)
        return
      }
      throw new Error('用法：boardlab jtag profiles [list|save <name> …|delete <name>]')
    }

    if (what === 'continue' || what === 'resume') {
      const [, id] = args
      if (!id) throw new Error(`用法：boardlab jtag ${what} <debugger>`)
      const done = await call<ContinueAnswer>('POST', '/api/jtag/continue', { debugger: id, token: await lockOf(id) })
      out(done, () => {
        console.log(`${id}：${done.note}`)
        console.log(`目标：${shortTargets(done.targets)}`)
        if (!done.ok) {
          if (done.advice) console.error(`处理建议：${done.advice}`)
          if (done.logTail) console.error(done.logTail.split('\n').slice(-8).join('\n'))
        }
      })
      if (!done.ok) throw new Error(`继续运行失败：${done.note}`)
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
      if (!id) throw new Error('用法：boardlab jtag reset <debugger> [--running]')
      const done = await call<{ ok: boolean, openocd: boolean, gdb?: boolean, stage?: string, note?: string, logTail?: string, needsPowerCycle?: boolean, advice?: string, diagnosis?: string }>('POST', '/api/jtag/shell/reset', { debugger: id })
      if (!done.ok) {
        console.error(`${id}：${done.note || '重开失败'}`)
        if (done.advice) console.error(`处理建议：${done.advice}`)
        if (done.logTail) console.error(done.logTail.split('\n').slice(-8).join('\n'))
        if (done.needsPowerCycle) console.error('（这是通信/DM/探针状态异常，不是配置问题：不要再重试或 halt/resume；请断电重上电后再 reset）')
        else if (!done.gdb && done.openocd === false) console.error('（可以稍后再试一次 boardlab jtag reset）')
        throw new Error(`重开调试失败：${done.note || '未通过验证'}`)
      }
      console.log(done.openocd ? `${id}：OpenOCD 与 gdb 都已重开（目标已通过 examination，gdb 已连上）；目标停在 halted，要跑串口/boardlab boot 先 jtag continue ${id}` : `${id}：gdb 已重开并连上；${done.note || 'OpenOCD 没动'}`)
      if (flags.has('running')) {
        const running = await call<ContinueAnswer>('POST', '/api/jtag/continue', { debugger: id, token: await lockOf(id) })
        console.log(`继续运行：${running.note}`)
        if (!running.ok) throw new Error(`继续运行失败：${running.note}`)
      }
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

    if (what === 'dump') {
      const [, id, start, length] = args
      if (!id || !start || !length) throw new Error('用法：boardlab jtag dump <debugger> <start> <length> [--segment 字节] [--width 4] [--name 快照名] [--out 文件]')
      const body = {
        debugger: id, start, length, token: await lockOf(id),
        ...(flag('segment') ? { segmentBytes: flag('segment') } : {}),
        ...(flag('width') ? { width: flag('width') } : {}),
        ...(flag('name') ? { name: flag('name') } : {}),
      }
      const result = await call<DumpResult>('POST', '/api/jtag/dump', body)
      out(result, () => {
        if (result.name && flag('name')) {
          console.log(`${id}：${result.segments.length} 段，${result.bytesRead}/${result.length} 字节${result.filteredBenign ? `（过滤 ${result.filteredBenign} 行良性噪声）` : ''}${result.ok ? '' : `；停在 ${result.stoppedAt ?? '?'}：${result.error ?? ''}`}${result.saved ? `；已保存快照 ${result.saved}` : ''}`)
        } else {
          for (const segment of result.segments) {
            for (const word of segment.words) console.log(`${word.address.padEnd(18)} ${word.value}`)
            if (segment.error) console.error(`# ${segment.address}: ${segment.error}`)
          }
          console.error(`# ${result.segments.length} 段，${result.bytesRead}/${result.length} 字节${result.filteredBenign ? `，过滤 ${result.filteredBenign} 行良性噪声` : ''}${result.ok ? '' : `；停在 ${result.stoppedAt ?? '?'}：${result.error ?? ''}`}`)
        }
      })
      if (flag('out')) {
        const lines = result.segments.flatMap(segment => segment.words.map(word => `${word.address.padEnd(18)} ${word.value}`))
        writeOut(flag('out')!, `# boardlab jtag dump ${id} start ${start} length ${length}\n# ${lines.length} words${result.error ? `; stopped: ${result.error}` : ''}\n${lines.join('\n')}\n`)
      }
      if (!result.ok) throw new Error(`dump 停止：${result.error ?? '读失败'}`)
      return
    }

    if (what === 'snapshots' || what === 'snapshot') {
      const [, sub, ...rest] = args
      if (!sub) throw new Error('用法：boardlab jtag snapshots <debugger> | snapshot save|export|compare|delete <debugger> …')
      // `snapshots <debugger>` lists; `snapshots save …` / `snapshot save …` both reach the subcommands below, so a
      // snapshot named like a verb still resolves: the sub-verb only counts when the shape is `<verb> <debugger> …`.
      const verb = ['save', 'export', 'compare', 'delete'].includes(sub) && rest.length >= 2 ? sub : null
      if (!verb) {
        const id = sub
        if (!id) throw new Error('用法：boardlab jtag snapshots <debugger>')
        const { snapshots } = await call<{ snapshots: Array<{ debugger: string, name: string, kind: string, board: string | null, createdAt: string }> }>('GET', `/api/jtag/snapshots?debugger=${encodeURIComponent(id)}`)
        out(snapshots, () => {
          if (!snapshots.length) return console.log(`${id} 还没有命名快照（jtag snapshot save ${id} <name> 或 jtag dump … --name <name>）`)
          for (const item of snapshots) console.log(`${item.name}  ${item.kind}  ${item.createdAt}${item.board ? `  @ ${item.board}` : ''}`)
        })
        return
      }
      const [id, name, third] = rest
      const sub2 = verb
      if (!id || !name) throw new Error(`用法：boardlab jtag snapshot ${sub2} <debugger> <name>${sub2 === 'compare' ? ' <b>' : ''}`)
      if (sub2 === 'save') {
        const { snapshot } = await call<{ snapshot: { name: string, kind: string } }>('POST', '/api/jtag/snapshots', { debugger: id, name })
        console.log(`${id}：寄存器快照已保存为 ${snapshot.name}`)
        return
      }
      if (sub2 === 'delete') {
        await call('POST', '/api/jtag/snapshots/delete', { debugger: id, name })
        console.log(`已删除快照 ${id}/${name}`)
        return
      }
      if (sub2 === 'export') {
        const format = flag('format') === 'zip' ? 'zip' : 'txt'
        const target = flag('out')
        if (!target) throw new Error(`用法：boardlab jtag snapshot export <debugger> <name> --out 文件 [--format txt|zip]`)
        const text = await call<string>('GET', `/api/jtag/snapshots/export?debugger=${encodeURIComponent(id)}&name=${encodeURIComponent(name)}&format=${format}`)
        if (format === 'zip') {
          const bytes = Buffer.from(text, 'base64')
          writeFileSync(target, bytes)
          console.log(`已写入 ${target}（zip，${bytes.length} 字节）`)
        } else writeOut(target, text)
        return
      }
      if (sub2 === 'compare') {
        if (!third) throw new Error('用法：boardlab jtag snapshot compare <debugger> <a> <b>')
        const diff = await call<{ a: string, b: string, kind: string, changed: Array<{ address: string, a: string | null, b: string | null }>, same: number, onlyA: number, onlyB: number }>('GET', `/api/jtag/snapshots/compare?debugger=${encodeURIComponent(id)}&a=${encodeURIComponent(name)}&b=${encodeURIComponent(third)}`)
        out(diff, () => {
          console.log(`${id}：${diff.a} vs ${diff.b}（${diff.kind}）：相同 ${diff.same}，只在 A ${diff.onlyA}，只在 B ${diff.onlyB}`)
          for (const row of diff.changed) console.log(`  ${row.address.padEnd(18)} ${row.a ?? '—'} → ${row.b ?? '—'}`)
          if (!diff.changed.length) console.log('  没有差异')
        })
        return
      }
      throw new Error('用法：boardlab jtag snapshots <debugger> | snapshot save|export|compare|delete <debugger> …')
    }

    if (what === 'logs') {
      const [, id] = args
      if (!id) throw new Error('用法：boardlab jtag logs <debugger> [--kind openocd|gdb] [--format txt|zip] [--out 文件]')
      const kind = flag('kind') === 'gdb' ? 'gdb' : 'openocd'
      const format = flag('format') === 'zip' ? 'zip' : 'txt'
      const text = await call<string>('GET', `/api/jtag/logs?debugger=${encodeURIComponent(id)}&kind=${kind}&format=${format}`)
      const target = flag('out')
      if (format === 'zip') {
        const bytes = Buffer.from(text, 'base64')
        if (target) { writeFileSync(target, bytes); console.log(`已写入 ${target}（zip，${bytes.length} 字节）`) }
        else console.log(`（zip ${bytes.length} 字节；用 --out 文件.zip 保存）`)
        return
      }
      if (target) writeOut(target, text)
      else process.stdout.write(text.endsWith('\n') ? text : `${text}\n`)
      return
    }

    throw new Error('用法：boardlab jtag list|status|attach|detach|regs|send|continue|interrupt|reset|settings|verify|profiles|dump|snapshots|snapshot|logs|errors（boardlab jtag errors 看错误速查；boardlab help jtag）')
  },
}

export const commands: RemoteCommandGroup = { id: 'jtag', summary: 'JTAG 调试器：状态/场景切换、标记接上、看目标与寄存器、继续运行、发 gdb 命令、分段 dump 与快照', title: '调试', commands: [jtag] }
