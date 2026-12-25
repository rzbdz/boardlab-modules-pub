/**
 * `jtag reset` (重开调试): a verified bring-up — stop the old gdb/tmux, restart OpenOCD when configured, wait for a real
 * examination, start a fresh gdb and wait until it really reached `target remote`. Concurrent resets of one debugger
 * share one run. A fatal communication error leaves the debugger stopped (lost) with its advice; a config error leaves
 * it retryable. Nothing here retries in a loop: `bringupOpenocd` fails fast, and a done reset clears any earlier stop.
 */
import { killLeftoverGdb, waitForGdb, type BringupResult, type BringupTimings } from './openocd.ts'
import { diagnoseGdbOutput } from './openocd.ts'
import { POWER_CYCLE_ADVICE } from './diagnose.ts'
import type { LostState } from './reconnect.ts'
import type { CleanupReport } from './cleanup.ts'
import { SESSION, TMUX_DIR, type Shell, type Snapshot } from './shell.ts'
import { shellHost, shellRun } from './shell.ts'
import type { HostSetting } from './settings.ts'

export interface ResetDeps {
  host: HostSetting
  board: string
  timings: BringupTimings
  paused: Set<string>
  restarts: Map<string, Promise<unknown>>
  shells: Map<string, Shell>
  reconnects: Map<string, number>
  /** Invalidate the cached snapshot of this host (a reset changed the target state). */
  invalidate: () => void
  readSnapshot: () => Promise<Snapshot | undefined>
  stopLost: (state: LostState) => void
  /** Clear the stop and the reconnect budget, and wake any stream waiting on the stopped debugger. */
  resume: () => void
  /** After the verified gdb connect: release the halt and verify the target is running (only when `wantRunning`). */
  waitRunning?: (host: HostSetting) => Promise<{ ok: boolean, note: string, logTail?: string, state?: string, targets?: unknown }>
  /** The caller asked for the target to be running after the reset (the wizard, `--running`, `jtag continue`'s attach). */
  wantRunning?: boolean
  killSessions: (host: HostSetting) => Promise<void>
  /** Release the debugger's gdb/tmux/relay/OpenOCD chain before the fresh bring-up (same cleanup as detach). */
  cleanup: (host: HostSetting, timings: BringupTimings) => Promise<CleanupReport>
  startShell: (host: HostSetting) => Promise<void>
  bringup: (host: HostSetting, timings: BringupTimings) => Promise<BringupResult>
  record: (line: string, ok: boolean) => void
}

/** Start a fresh gdb session and wait until it has really connected (`Remote debugging using` and a prompt). */
export async function startConnectedWith(
  host: HostSetting,
  timings: Pick<BringupTimings, 'gdbTimeoutMs' | 'gdbPollMs'>,
  startShell: (host: HostSetting) => Promise<void>,
  alive: () => Promise<boolean>,
): Promise<{ ok: true, session: true, note: string } | { ok: false, session: boolean, note: string }> {
  await killLeftoverGdb(host)
  await startShell(host)
  const waited = await waitForGdb(host, timings)
  if (waited.ok) return { ok: true as const, session: true, note: '' }
  // A screen that is up but failed to attach is still a session a page can look at (and see the reason in).
  const up = await alive().catch(() => false)
  return { ok: false as const, session: up, note: waited.note }
}

export function resetOf(deps: ResetDeps): Promise<unknown> {
  const { host, timings, paused, restarts, shells, reconnects, invalidate, readSnapshot, stopLost, resume, killSessions, cleanup, startShell, bringup, record, wantRunning, waitRunning } = deps
  // Concurrent resets of one debugger share one run: the page's click, a CLI `jtag reset` and a second click all wait
  // for the same bring-up and get the same verified result.
  const known = restarts.get(host.id)
  if (known) return known
  const run = (async () => {
    // 0. Pause TCL polling of this host for the whole bring-up: TCL `targets`/`reg` traffic while OpenOCD starts or
    // the target is unexamined disturbs examination and can trip OpenOCD's riscv_reg_get assertion (feedback #126 §3).
    // Snapshots answer `tclPaused` from the last known state meanwhile.
    paused.add(host.id)
    try {
      // Yield once so `restarts` is registered before anything below (notably `resume` waking waiting streams, which
      // immediately await the restart) can observe the reset as in flight.
      await Promise.resolve()
      // 0. Clear any stop from an earlier drop/fatal error: a reset is the person's explicit way back, so the new gdb
      // may be created and its screen taken (the fresh connect below decides whether it stays live). Streams waiting
      // on the stopped debugger are woken here and take the new screen once the bring-up below is done.
      resume()
      // 1. The old gdb goes first, completely: its tmux server/sessions on the shell host, any leftover gdb/relay
      //    process holding this debugger's RSP port, and the screen boardd was attached to. Its pages hear it ended
      //    and are taken to the new screen (they wait for this restart) instead of keeping a dead gdb.
      const before = shells.get(host.id)
      shells.delete(host.id)
      if (before) { before.restarting = true; before.child.kill() }
      await killSessions(host)
      // The same full release detach does, minus a manual OpenOCD on a different config (left alone and reported):
      // a leftover OpenOCD on our ports would keep the board's JTAG held, and a straggling gdb/relay the RSP port.
      const cleaned = await cleanup(host, timings).catch((): CleanupReport => ({ killed: [], stopped: [], occupied: [], clients: 0, failures: [], openocd: false, ok: true }))
      const foreign = cleaned.failures.find(line => line.includes('配置不符'))
      if (foreign) {
        invalidate()
        record(`${host.id} 重开失败：${foreign}`, false)
        return { ok: false, openocd: false, gdb: false, stage: 'stop' as const, note: foreign }
      }
      // An OpenOCD that would not die on our ports: do not start a second one beside it (bringup would report it too,
      // but say the cleanup leftovers plainly here).
      if (cleaned.occupied.some(entry => entry.pids.length && cleaned.failures.length)) {
        const why = `端口未释放：${cleaned.occupied.map(entry => `${entry.port}（${entry.name ?? '?'} pid ${entry.pids.join(',')}）`).join('、')}；${cleaned.failures.join('；')}`
        invalidate()
        record(`${host.id} 重开失败：${why}`, false)
        return { ok: false, openocd: false, gdb: false, stage: 'stop' as const, note: why }
      }
      await killLeftoverGdb(host)
      // 2–3. OpenOCD: config checked, old process stopped by the PID owning its ports, new one started detached from
      // this ssh into a persistent log, then examination verified (fast-fail on communication errors).
      const openocd = await bringup(host, timings)
        .catch((error: Error): BringupResult => ({ ok: false, restarted: false, note: `OpenOCD 重启失败：${error.message}`, logTail: '' }))
      if (!openocd.ok) {
        // OpenOCD did not come up examined: no fresh gdb can reach it. Say why, with OpenOCD's log tail, and read the
        // snapshot as it is now, so the page shows the unexamined/lost state (not an old cached `running`).
        invalidate()
        const snap = await readSnapshot().catch(() => undefined)
        record(`${host.id} 重开失败：${openocd.note}`, false)
        // A fatal communication error (DM busy / E0E / LIBUSB / not examined) or a config error: keep the debugger
        // stopped as lost with the advice, so the page shows it and no stream page automates a retry. A non-fatal
        // failure (e.g. slow start) stays retryable: nothing is marked.
        if (openocd.needsPowerCycle || openocd.diagnosis === 'config') {
          stopLost({ reason: openocd.note, advice: openocd.advice })
        }
        return {
          ok: false, openocd: false, gdb: false, stage: openocd.stage ?? 'examine', note: openocd.note,
          logTail: openocd.logTail ?? '', ...(snap ? { snapshot: snap } : {}),
          ...(openocd.needsPowerCycle ? { needsPowerCycle: true } : {}),
          ...(openocd.advice ? { advice: openocd.advice } : {}),
          ...(openocd.diagnosis ? { diagnosis: openocd.diagnosis } : {}),
        }
      }
      // 4–5. A fresh gdb, and only `live` once `target remote` really connected; if OpenOCD was not configured
      // (restarted: false) the old gdb is still replaced, as before — `重开 gdb`.
      const started = await startConnectedWith(host, timings, startShell, async () => {
        try { await shellRun(host, `tmux -L ${TMUX_DIR} has-session -t ${SESSION(host)} 2>/dev/null`); return true } catch { return false }
      }).catch((error: Error) => ({ ok: false as const, session: false, note: `gdb 没有起来：${error.message}` }))
      const gdb = started.ok
      if (!gdb) {
        // gdb did not reach `target remote`: if its screen shows a fatal communication error (E0E / DM busy / no more
        // connections allowed / lost), remember the advice on the stopped debugger as well so the page says what to
        // do; it is not retried automatically.
        const diag = diagnoseGdbOutput(started.note)
        if (diag.fatal && diag.kind !== 'gdb-lost') stopLost({ reason: started.note, advice: diag.advice ?? POWER_CYCLE_ADVICE })
      }
      // 6. Snapshots of this host are cleared (not left to a TTL) and read afresh; only the real state is returned.
      invalidate()
      const snap = await readSnapshot().catch(() => undefined)
      const targetsOk = snap ? snap.examined !== false : false
      // A wizard / `--running` attach (feedback #132/#134): gdb attach leaves the target halted; release it and verify
      // the harts really run before reporting success (otherwise serial and `boardlab boot` stall with a protocol error).
      const running = gdb && targetsOk && wantRunning && waitRunning ? await waitRunning(host).catch((error: Error) => ({ ok: false, note: `继续运行失败：${error.message}`, logTail: undefined })) : undefined
      const ok = gdb && targetsOk && (!running || running.ok)
      const note = !gdb
        ? started.note
        : !targetsOk
          ? `OpenOCD 已重开、gdb 已起来，但目标仍未识别：${snap?.lostReason ?? 'examination 未通过'}`
          : running && !running.ok
            ? running.note
            : ''
      record(`${host.id} 重开（${openocd.restarted ? '含 OpenOCD' : '只 gdb'}）：${ok ? '已连上' : note}`, ok)
      if (ok) reconnects.delete(host.id)
      return {
        ok, openocd: openocd.restarted, gdb,
        note,
        ...(running?.ok ? { running: true } : {}),
        ...(running && !running.ok ? { runningError: running.note, logTail: running.logTail ?? openocd.logTail ?? '' } : {}),
        ...(snap ? { snapshot: snap } : {}),
      }
    } finally { paused.delete(host.id) }
  })()
  restarts.set(host.id, run)
  run.finally(() => { if (restarts.get(host.id) === run) restarts.delete(host.id) }).catch(() => {})
  return run
}
