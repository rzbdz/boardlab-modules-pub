/**
 * Serial line-speed configuration for a boardctrl host console. `boardctrl dut pipe` carries serial-mux's own
 * protocol for a serial-mux console; a console served by another provider (a trace channel over a debug adapter) has
 * no line speed boardlab can change, so it says so with a reason. A pipe that could not start prints boardctrl's error
 * envelope instead of protocol frames; that envelope (or its stderr) becomes the message a person sees.
 */
import type { Duplex } from 'node:stream'
import { BoardError, type SerialConfig, type SerialConfigResult } from 'boardlab'
import { BAUD_PRESETS, muxConfig, muxSetBaud } from '../serial-mux/client.ts'

export interface SerialPipeChild { stream: Duplex, stderr: () => string }

export interface BoardctrlSerialOptions {
  /** Start a fresh `boardctrl … dut pipe <device>`; each protocol step gets its own pipe and closes it after. */
  open: () => SerialPipeChild
  /** The board's console provider as boardctrl recorded it (`serial-mux` or another provider). */
  provider: string | null | undefined
  /** The board and chip this answer is for; the pipe's name is the boardctrl device. */
  device: string
  board: string
  die: string
  /** The saved line speed, shown when the host cannot be read yet. */
  fallbackBaud?: number | null
}

const UNSUPPORTED = (provider: string) => `这台主机的串口由 ${provider} 提供，不能切换波特率`
const PIPE_TIMEOUT_MS = 20_000

function envelopeFailure(text: string): string | null {
  const trimmed = text.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    const envelope = JSON.parse(trimmed) as { ok?: boolean, error?: { message?: string, hint?: string } }
    if (envelope?.ok !== false || !envelope.error) return null
    const { message, hint } = envelope.error
    return `${message ?? 'boardctrl 的命令失败了'}${hint ? `（${hint}）` : ''}`
  } catch { return null }
}

/** A pipe opened for one protocol step: its early bytes checked for boardctrl's failure envelope before the
 *  protocol client takes over, and the failure message available afterwards if the step failed. */
function pipeStream(options: BoardctrlSerialOptions): { stream: Duplex, failure: () => string | null } {
  const child = options.open()
  let early = ''
  const onData = (chunk: Buffer) => { early += chunk.toString('utf8'); if (early.length > 4096) child.stream.off('data', onData) }
  child.stream.on('data', onData)
  const failure = () => {
    child.stream.off('data', onData)
    const envelope = envelopeFailure(early)
    if (envelope) return `打不开 ${options.device} 的串口：${envelope}`
    const stderr = child.stderr().trim()
    return stderr && !early ? `打不开 ${options.device} 的串口：${stderr.split('\n').slice(-3).join(' ')}` : null
  }
  return { stream: child.stream, failure }
}

/** One serial-mux protocol call over a fresh `dut pipe`; the pipe is closed by the mux client when the step ends. */
async function withPipe<T>(options: BoardctrlSerialOptions, run: (open: () => Duplex) => Promise<T>): Promise<T> {
  const { stream, failure } = pipeStream(options)
  try { return await run(() => stream) }
  catch (error) {
    const said = failure()
    if (said) throw new BoardError('hardware', said)
    throw error instanceof BoardError ? error : new BoardError('hardware', (error as Error).message)
  }
}

export async function boardctrlSerialConfig(options: BoardctrlSerialOptions): Promise<SerialConfig> {
  const fallback = Number(options.fallbackBaud) > 0 ? Number(options.fallbackBaud) : 115200
  if (options.provider && options.provider !== 'serial-mux') {
    return { supported: false, reason: UNSUPPORTED(options.provider), baud: fallback, presets: BAUD_PRESETS }
  }
  try {
    const config = await withPipe(options, open => muxConfig(open, options.device, { timeoutMs: PIPE_TIMEOUT_MS }))
    return { ...config, baud: config.baud || fallback, presets: config.presets?.length ? config.presets : BAUD_PRESETS }
  } catch (error) {
    return { supported: false, reason: (error as Error).message, baud: fallback, presets: BAUD_PRESETS }
  }
}

export async function boardctrlSerialSetBaud(options: BoardctrlSerialOptions, baud: number, signal?: AbortSignal): Promise<SerialConfigResult> {
  if (options.provider && options.provider !== 'serial-mux') throw new BoardError('invalid', UNSUPPORTED(options.provider))
  // Each serial-mux step opens its own pipe: a fresh daemon connection can never reuse a half-read response or a
  // previous command's leftover frames, and an abandoned pipe is closed with its child.
  const result = await muxSetBaud(
    // Every protocol step (`hello`, `set_baud`, readback, rollback) gets a fresh `dut pipe`, so a half-read response
    // or an old pipe can never leak into the next step; the mux client closes each stream when that step ends.
    () => {
      const { stream } = pipeStream(options)
      return stream
    },
    options.device, baud, { signal, timeoutMs: PIPE_TIMEOUT_MS, attempts: 2, closeMs: 1500 },
  ).catch(error => {
    const message = (error as Error).message
    throw error instanceof BoardError ? error : new BoardError('hardware', `切换 ${options.board}.${options.die} 的串口波特率失败：${message}`)
  })
  return { ...result, board: options.board, die: options.die }
}
