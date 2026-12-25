/**
 * The module's second group of API endpoints (#128/#129 + #132/#134): status / settings / profiles / attach verify /
 * continue / logs / dump / named snapshots. Kept beside `index.ts` so the entry stays within the market's file limit;
 * each endpoint is a thin wrapper over `ops.ts`.
 */
import { BoardError, RawReply, TextReply } from 'boardlab'
import type { Endpoint } from 'boardlab'
import { isHuman } from 'boardlab'
import {
  BUILTIN_PROFILES, MEM_ACCESS_MODES, SCENARIOS, TOPOLOGY_CHOICES, VIRT2PHYS_MODES, describeSettings,
} from './profiles.ts'
import { readOverride, readProfiles } from './store.ts'
import * as opsModule from './ops.ts'
import type { OpsDeps, StatusAnswer } from './ops.ts'
import type { HostSetting } from './settings.ts'

export interface ExtraDeps {
  ops: OpsDeps
  /** The effective host for a debugger id. */
  find: (id: string) => HostSetting
  rawFind: (id: string) => HostSetting
  attachmentOf: (id: string) => { board: string; holder: string } | null
  attachedTo: (host: HostSetting) => unknown
  acting: (host: HostSetting, caller: { holder: string }, token?: unknown) => unknown
  /** Invalidate the cached snapshot after a setting switch. */
  invalidate: (host: HostSetting) => void
  /** Restart OpenOCD + gdb (verified bring-up) and verify the probe; used by switch and attach verify. */
  switchAndVerify: (host: HostSetting, verifyAfter: boolean, options?: { running?: boolean }) => Promise<Record<string, unknown>>
  /** The debugger as `/api/jtag/debuggers` sees it (gdb state, attachment). */
  debuggerView: (host: HostSetting) => Promise<{ gdb: string, state: 'attached' | 'idle', board: string | null, holder: string | null }>
  /** Authorize an agent's switch when the debugger is attached (needs the board's lock). */
  authorizeSwitch: (attachment: { board: string }, caller: { holder: string }, token: unknown) => void
}

/** A binary download as a real byte body (`RawReply`), not base64 text. */
function rawBytes(bytes: Uint8Array, filename: string, type: string): RawReply {
  const safe = filename.replace(/[^A-Za-z0-9._-]/g, '_')
  const body = (async function* (): AsyncIterable<Buffer> { yield Buffer.from(bytes) })()
  return new RawReply(200, { 'Content-Type': type, 'Content-Disposition': `attachment; filename="${safe}"`, 'Content-Length': String(bytes.length) }, body)
}

export function extraEndpoints(deps: ExtraDeps): Endpoint[] {
  const { ops, find, rawFind, attachmentOf, attachedTo, acting, invalidate, switchAndVerify, debuggerView, authorizeSwitch } = deps
  return [
    {
      method: 'GET', path: '/api/jtag/status',
      about: '一台调试器的状态（?debugger=）：场景/拓扑/实际 OpenOCD 与 gdb 设置、目标、gdb 是否 live、日志诊断摘要、profile 列表',
      handle: async ({ query }) => {
        const host = find(String(query.get('debugger') ?? ''))
        const view = await debuggerView(host)
        const answer: StatusAnswer = await opsModule.statusOf(ops, host.id, view)
        return { ...answer, lines: opsModule.statusLines(answer) }
      },
    },
    {
      method: 'GET', path: '/api/jtag/settings',
      about: '调试器当前生效的设置与切换项（?debugger=）：场景、拓扑、virt2phys、mem_access、命令超时、cfg、log、profile 覆盖',
      handle: async ({ query }) => {
        const id = String(query.get('debugger') ?? '')
        const host = find(id)
        const raw = rawFind(id)
        const override = readOverride(ops.db, id)
        return {
          id, raw: describeSettings(raw, undefined), effective: describeSettings(host, override),
          override: override ?? null, profiles: readProfiles(ops.db, BUILTIN_PROFILES),
          scenarios: SCENARIOS, topologies: TOPOLOGY_CHOICES, virt2physModes: VIRT2PHYS_MODES, memAccessModes: MEM_ACCESS_MODES,
        }
      },
    },
    {
      method: 'POST', path: '/api/jtag/settings',
      about: '切换场景/拓扑/模式/超时/cfg/log 或加载/清除 profile（body: {debugger, scenario, topology, clusters, coreIds, cores, virt2phys, memAccess, timeout, cfg, log, profile, clear?, verify?}）：存为覆盖项，已接上时重开并做探针验证',
      handle: async ({ body, caller }) => {
        const host = find(String(body.debugger ?? ''))
        const attachment = attachmentOf(host.id)
        if (attachment) authorizeSwitch(attachment, caller as unknown as { holder: string }, body.token)
        if (body.clear === true || body.clear === 'true') opsModule.clearOverrideFor(ops.db, host.id)
        else opsModule.storeOverride(ops.db, host.id, body as Record<string, unknown>)
        const next = find(host.id)
        invalidate(next)
        const verifyAfter = body.verify !== false && body.verify !== 'false' && host.openocd !== undefined
        const wantRunning = next.id ? readOverride(ops.db, next.id)?.running === true : false
        const done = await switchAndVerify(next, verifyAfter, wantRunning ? { running: true } : {})
        const view = await debuggerView(next)
        const status = await opsModule.statusOf(ops, next.id, view)
        return { ...done, settings: status.settings, status, profile: readOverride(ops.db, host.id)?.profile ?? null }
      },
    },
    {
      method: 'GET', path: '/api/jtag/profiles',
      about: '可用的场景 profile（内置 + 保存的：k3-brom-1x1、k3-linux-virtual 等）',
      handle: async () => ({ profiles: readProfiles(ops.db, BUILTIN_PROFILES) }),
    },
    {
      method: 'POST', path: '/api/jtag/profiles',
      about: '保存一个 profile（body: {name, about?, scenario?, topology?, clusters?, coreIds?, virt2phys?, memAccess?, timeout?, cfg?, log?}）',
      handle: async ({ body }) => ({ profile: opsModule.saveProfileFrom(ops.db, body as Record<string, unknown>) }),
    },
    {
      method: 'POST', path: '/api/jtag/profiles/delete',
      about: '删除一个保存的 profile（body: {name}）',
      handle: async ({ body }) => ({ deleted: opsModule.deleteProfileFrom(ops.db, String(body.name ?? '')) }),
    },
    {
      method: 'POST', path: '/api/jtag/attach/verify',
      about: 'attach 状态机的一步（body: {debugger, running?, verify?}）：注册接线后重开 OpenOCD + gdb 并验证 examination、gdb 连上（以及可选地 continue 让目标 running）',
      handle: async ({ body, caller }) => {
        const host = find(String(body.debugger ?? ''))
        const attachment = attachedTo(host)
        const wantRunning = body.running === true || body.running === 'true'
        const done = await switchAndVerify(host, body.verify !== false && body.verify !== 'false', wantRunning ? { running: true } : {})
        let running: unknown
        // A reset asked to leave the target running already verified it; only continue separately when it did not.
        if (wantRunning && !(done.reset as { ok?: boolean, running?: boolean } | undefined)?.running) running = await opsModule.continueRun(ops, host, caller as unknown as { holder: string })
        return { attachment, ...done, ...(running ? { running } : {}) }
      },
    },
    {
      method: 'POST', path: '/api/jtag/continue',
      about: '让目标继续运行（body: {debugger, token?}）：释放 gdb attach 留下的 halted，验证 hart 真的 running，失败带 OpenOCD 日志尾部',
      handle: async ({ body, caller }) => await opsModule.continueRun(ops, find(String(body.debugger ?? '')), caller as unknown as { holder: string }, body.token, (host, who, token) => acting(host, who, token)),
    },
    {
      method: 'GET', path: '/api/jtag/logs',
      about: '导出日志（?debugger=，kind=openocd|gdb，format=txt|zip）：文本或 zip 下载',
      handle: async ({ query, headers }) => {
        const id = String(query.get('debugger') ?? '')
        const kind = query.get('kind') === 'gdb' ? 'gdb' : 'openocd'
        const format = query.get('format') === 'zip' ? 'zip' : 'txt'
        const out = await opsModule.exportLog(ops, find(id).id, kind, format)
        const accept = String(headers?.accept ?? '')
        if (out.bytes) {
          // JSON callers (the CLI, tests) get base64 in an envelope; browsers download the real archive.
          if (accept.includes('application/json')) return { filename: out.filename, format: 'zip', base64: Buffer.from(out.bytes).toString('base64'), contentType: 'application/zip' }
          return rawBytes(out.bytes, out.filename, 'application/zip')
        }
        return new TextReply(out.text ?? '', out.contentType, out.filename)
      },
    },
    {
      method: 'POST', path: '/api/jtag/dump',
      about: '分段内存 dump（body: {debugger, start, length, segmentBytes?, width?, name?, token?}）：stop-on-error、过滤良性噪声，可命名保存',
      handle: async ({ body, caller }) => {
        const host = find(String(body.debugger ?? ''))
        acting(host, caller as unknown as { holder: string }, body.token)
        return await opsModule.dumpMemory(ops, host, body as Record<string, unknown>)
      },
    },
    {
      method: 'GET', path: '/api/jtag/snapshots',
      about: '已保存的命名快照（?debugger=）：寄存器快照与内存 dump 的列表',
      handle: async ({ query }) => ({ snapshots: opsModule.snapshotsOf(ops.db, query.get('debugger') ? String(query.get('debugger')) : undefined) }),
    },
    {
      method: 'POST', path: '/api/jtag/snapshots',
      about: '把当前寄存器存成命名快照（body: {debugger, name}）',
      handle: async ({ body }) => {
        const host = find(String(body.debugger ?? ''))
        return { snapshot: await opsModule.saveRegisterSnapshot(ops, host, String(body.name ?? '')) }
      },
    },
    {
      method: 'GET', path: '/api/jtag/snapshots/export',
      about: '导出一个命名快照（?debugger=, name=, format=txt|zip）：text/plain 或 application/zip（JSON 里带 base64）',
      handle: async ({ query, headers }) => {
        const out = opsModule.exportSnapshot(ops.db, String(query.get('debugger') ?? ''), String(query.get('name') ?? ''), String(query.get('format') ?? 'txt'))
        const accept = String(headers?.accept ?? '')
        if (out.bytes) {
          // JSON callers (the CLI, tests) get base64 in an envelope; browsers download the real archive.
          if (accept.includes('application/json')) return { filename: out.filename, format: 'zip', base64: Buffer.from(out.bytes).toString('base64'), contentType: 'application/zip' }
          return rawBytes(out.bytes, out.filename, 'application/zip')
        }
        return new TextReply(out.text ?? '', out.contentType, out.filename)
      },
    },
    {
      method: 'GET', path: '/api/jtag/snapshots/compare',
      about: '对比两个命名快照（?debugger=, a=, b=）：变化的寄存器/地址及两边值',
      handle: async ({ query }) => opsModule.compareNamed(ops.db, String(query.get('debugger') ?? ''), String(query.get('a') ?? ''), String(query.get('b') ?? '')),
    },
    {
      method: 'POST', path: '/api/jtag/snapshots/delete',
      about: '删除一个命名快照（body: {debugger, name}）',
      handle: async ({ body }) => ({ deleted: opsModule.removeSnapshot(ops.db, String(body.debugger ?? ''), String(body.name ?? '')) }),
    },
  ]
}

export { BoardError, isHuman }
