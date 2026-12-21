/**
 * The local backend: boards wired to this machine. Its relay is the board's control slot, its serial ports are
 * serial-mux daemons named after the boards (gated by the lock), and its download path is the fastboot here.
 */
import { CancelledError, BoardError, type Backend, type ConsoleSession, type SerialConfig, type SerialConfigResult, type LogQuery, type LogRange, type BootMark } from 'boardlab'
import { stageAndContinue, type FastbootRunner, type SerialAdapter, type UsbDevice } from './hardware.ts'
import { BAUD_PRESETS } from '../serial-mux/client.ts'
import type { Slots } from './slots.ts'

/** serial-mux on this machine. */
export interface Mux {
  /** `token` is the lock's gate token, so boardd's own input passes the port's serial-mux gate. */
  open(alias: string, token?: string | null): Promise<ConsoleSession>
  /** Turn the port's input gate on with this token, or off with null; fails on a serial-mux without the gate. */
  gate(alias: string, gate: { token: string, note: string } | null): Promise<void>
  /** Whether a daemon for this alias is running with a serial device bound. */
  online(alias: string): boolean
  stopAll(): Promise<string[]>
  /** Run the adapter's daemon under `alias`, replacing whatever held the port or the name. */
  start(adapter: SerialAdapter, alias: string, baud?: number): Promise<string>
  /** Stop and forget the daemon under `alias`; nothing happens if there is none. */
  stop(alias: string): Promise<void>
  /** Every saved daemon record, running or not: the port each alias holds, and its line speed. */
  records(): Array<{ alias: string, device: string | null, baud: number }>
  /** Read the daemon's current line speed and whether it can be changed. */
  config(alias: string): Promise<SerialConfig>
  /** Change the daemon's line speed once; the mux client verifies and rolls back. */
  setBaud(alias: string, baud: number, options?: { signal?: AbortSignal }): Promise<SerialConfigResult>
  /** The port's day logs as a log range, for a serial-mux that keeps them. */
  logs?(alias: string, query: LogQuery, signal?: AbortSignal): Promise<LogRange>
  /** The lines opening a boot on this SoC's console (its boot ROM), for a serial-mux that knows them. */
  bootMarks?(alias: string, soc: string | null): BootMark[]
}

/** USB and serial adapters on this machine, and its fastboot. */
export interface Hardware {
  usb(): UsbDevice[]
  serialAdapters(): SerialAdapter[]
  fastboot: FastbootRunner
}

export function localBackend(slots: Slots, mux: Mux, hardware: Hardware): Backend {
  const slotAction = (action: 'reset' | 'download') => action === 'reset' ? 'reset' as const : 'fastboot' as const
  /** A slot target (`slot:N`) has no board to tell the driver about. */
  const press = async (target: { board: string }, action: 'reset' | 'fastboot') => {
    const { slot, driver } = slots.of(target.board)
    return (await driver.press(slot, action, target.board.startsWith('slot:') ? null : target.board)) ?? undefined
  }
  /** The fastboot loads under way here, by board: `cancel` stops one boardd does not run through `doing` too. */
  const loading = new Map<string, Set<AbortController>>()
  return {
    kind: '本机',
    lockTarget: name => slots.lockTarget(name),
    relay: {
      describe: (target, action) => {
        const { slot, driver } = slots.of(target.board)
        const kind = slotAction(action)
        if (!driver.can(slot, kind)) throw new BoardError('invalid', driver.cannot(slot, kind))
        return driver.describe(slot, kind)
      },
      reset: (_config, target) => press(target, 'reset'),
      enterDownload: async (_config, target) => { await press(target, 'fastboot') },
    },
    serial: {
      gated: true,
      online: target => !!target.port && mux.online(target.port),
      ...(mux.logs ? { logs: async (_config, target, query, signal) => {
        if (!target.port) throw new BoardError('invalid', `${target.board}.${target.die} 没有登记串口`)
        return mux.logs!(target.port, query, signal)
      } } : {}),
      ...(mux.bootMarks ? { bootMarks: (_config, target) => mux.bootMarks!(target.port ?? target.board, target.soc ?? target.product ?? null) } : {}),
      open: async (_config, target) => {
        if (!target.port) throw new BoardError('invalid', `${target.board}.${target.die} 没有登记串口`)
        if (!mux.online(target.port)) throw new BoardError('invalid', `${target.board}.${target.die} 的串口 ${target.port} 没有绑定设备，无法使用`)
        return mux.open(target.port, target.gate)
      },
      async config(_config, target) {
        const baud = target.baud ?? 115200
        if (!target.port) return { supported: false, reason: `${target.board}.${target.die} 没有登记串口`, baud, presets: BAUD_PRESETS }
        if (!mux.online(target.port)) return { supported: false, reason: `${target.board}.${target.die} 的串口 ${target.port} 没有绑定设备`, baud, presets: BAUD_PRESETS }
        return mux.config(target.port)
      },
      async setBaud(_config, target, baud, options) {
        if (!target.port) throw new BoardError('invalid', `${target.board}.${target.die} 没有登记串口`)
        if (!mux.online(target.port)) throw new BoardError('invalid', `${target.board}.${target.die} 的串口 ${target.port} 没有绑定设备，无法切换波特率`)
        const result = await mux.setBaud(target.port, baud, options)
        return { ...result, board: target.board, die: target.die }
      },
    },
    // A load here is fastboot on this machine: a cancel stops it at once, and the next file is never sent. A slot's
    // reset is quick and is not stopped halfway.
    cancels: ['stage', 'boot'],
    async cancel(_config, target) {
      const stops = loading.get(target.board)
      if (!stops?.size) throw new BoardError('conflict', `${target.board} 没有在加载，不用取消`)
      for (const stop of stops) stop.abort(new CancelledError(`已取消：${target.board} 的加载`))
      return `让 ${target.board} 的 fastboot 停下`
    },
    download: {
      stage: async (_config, target, file, timeoutMs, signal) => {
        if (!target.usbPath) throw new BoardError('invalid', `${target.board} 没有登记下载口`)
        const stop = new AbortController()
        const stops = loading.get(target.board) ?? new Set<AbortController>()
        stops.add(stop); loading.set(target.board, stops)
        try { return await stageAndContinue(hardware.fastboot, target.usbPath, file.path, timeoutMs, signal ? AbortSignal.any([signal, stop.signal]) : stop.signal) }
        finally { stops.delete(stop); if (!stops.size) loading.delete(target.board) }
      },
      present: async (_config, target) => hardware.usb().some(device => device.path === target.usbPath),
    },
    rename: {
      // Each chip's console is a serial-mux daemon named after the board (or `<board>-<die>` with several chips): the
      // daemon moves to the new name and keeps its port.
      perChip: true,
      async rename(_config, target, to) {
        const old = target.port
        if (!old) return { alias: to }
        const alias = old === target.board ? to
          : old.startsWith(`${target.board}-`) ? `${to}${old.slice(target.board.length)}` : to
        const record = mux.records().find(item => item.alias === old)
        const adapter = record?.device ? hardware.serialAdapters().find(item => item.link === record.device || item.device === record.device) : undefined
        // The adapter is unplugged: the new name is recorded, and the console starts under it on the next scan.
        if (!adapter) return { alias }
        await mux.stop(old).catch(() => {})
        await mux.start(adapter, alias, record?.baud ?? 115200)
        if (target.gate) await mux.gate(alias, { token: target.gate, note: '' }).catch(() => {})
        return { alias }
      },
    },
  }
}
