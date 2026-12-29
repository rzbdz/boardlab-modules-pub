/**
 * The `boardctrl` module, boardlab's wrapper of boardctrl: boardctrl board hosts become a backend (boards, leases, relay, download,
 * consoles, builds, discovery, free ports, news), and boardctrl's SDK work and its registry's catalog are offered to boardlab's
 * clients (`boardlab sdk`, `boardlab registry`, `boardlab boardctrl`), all through the boardctrl CLI on boardd's machine. The site
 * every host reads (SoC facts, the SDK catalog, hooks) is kept here and synced to the hosts (site.ts, site-api.ts).
 */
import { createReadStream, existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { basename, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { EventStream, BoardError, instances, sha256File, hostsFor, text, type BoardLab as Lab, type Module, type PluginContext } from 'boardlab'
import { boardctrlLab, cliAt, cliOnPath, FDL_STRATEGIES, type BoardctrlBackend, type BoardctrlBoardChange } from './driver.ts'
import { boardctrlTree, cachedTree, ensureTreeCli, treeCli, type VendorOptions } from './vendor.ts'
import { hostUrl, statePath } from './address.ts'
import { hostOf, installHost, root, uninstallHost } from './provision.ts'
import { ensureHostTools } from './host-tools.ts'
import { forgetBootMarks } from './logs.ts'
import { panelEndpoints } from './panel.ts'
import { Site } from './site.ts'
import { readMarkets } from './markets.ts'
import { siteEndpoints } from './site-api.ts'
import { sdkRunner, CATALOG_ACTIONS, RAW_REFUSED, SDK_ACTIONS, type SdkGroup, type SdkReach, type SdkRunner, type SdkStream } from './sdk.ts'

export interface BoardctrlApi {
  /**
   * `boardlab sdk <args>`: run `boardctrl sdk <args>` for the caller. Arguments `@sha256:<hex>` stand for a file the CLI sent
   * (for `put`); `-o @download` has the output saved here and handed back as a sent file (for `get`), whose sha256 the
   * result carries.
   */
  sdk(holder: string, args: string[], options: { json: boolean, group?: SdkGroup, onOutput: (stream: SdkStream, text: string) => void, signal?: AbortSignal }): Promise<{ code: number, download: string | null }>
}

/** The boardctrl tree a host is set up from: see vendor.ts (a checkout, or the pinned one fetched on first use). */
export interface BoardctrlOptions {
  /** The CLI, when one is named; absent, the tree's (vendor.ts) or one on PATH, read at every call. */
  bin?: string
  stateDir?: string
  sdk?: SdkRunner
  instances?: string[]
  /** A boardctrl checkout used as it is; absent, the pinned tree is fetched (vendor.ts). */
  tree?: string | null
  /** Where a fetched tree is kept; absent, no fetch (a checkout must be given). */
  vendor?: VendorOptions
  /** Host tools to put beside boardctrld (`host-tools.json` and `<arch>/<name>`): a vendor market's own, when this one
   *  carries none. */
  hostTools?: string | null
}
export function boardctrl(options: BoardctrlOptions = {}): Module<BoardctrlApi> {
  return {
    id: 'boardctrl',
    title: 'boardctrl 板卡主机',
    setup(lab, ctx) {
      const hosts = options.stateDir ? hostsFor(options.stateDir) : null
      const sshKey = hosts?.keyFile
      // The CLI every boardctrl call runs, read at the call: the tree a host was set up from arrives with the first
      // install, and a boardd started before it picks it up then (vendor.ts, treeCli). A machine with no CLI at all — a
      // boardd updated to a release that no longer carries the tree, its labs installed from it already — fetches the
      // tree on the first call that needs it, so the next sync (a minute later) answers.
      let fetching: Promise<string | null> | null = null
      const treePart = (): string | null => {
        const vendor = options.vendor, tree = treeCli(vendor ?? {})
        if (tree || !vendor || options.bin || process.env.BOARDS_BOARDCTRL || cliOnPath()) return tree
        fetching ??= ensureTreeCli(vendor, line => ctx.log(line))?.then(got => { fetching = null; return got }) ?? null
        void fetching
        return null
      }
      const cli = () => cliAt(options.bin, treePart)
      // The tools a vendor market ships (a vendor flasher, say) are made sure of on every host when the module comes up:
      // a boardd upgraded to a module that ships them, a module enabled later or a host added before them gets them
      // installed (or updated) without reinstalling the host. The host's sync does the same before swapping the site.
      if (hosts && options.hostTools) {
        ctx.effect(() => {
          const timer = setTimeout(() => {
            void reconcileHostTools(lab, hosts, options.hostTools!, line => ctx.log(line)).catch(error => ctx.log(`host-tools: ${(error as Error).message}`))
          }, 0)
          timer.unref?.()
          return () => clearTimeout(timer)
        })
      }
      for (const id of options.instances ?? ['boardctrl']) lab.backends.register(id, boardctrlLab({ bin: options.bin, treeCli: treePart, sshKey, stateDir: options.stateDir }))
      // Boot records: the backend this board sits on, added through the core's extension point.
      ctx.bootInfo(() => ({ backend: 'boardctrl' }))
      // A boardctrl lab is one board host: added on the page, set up there by installing boardctrld on the host over ssh.
      lab.backends.offer({ kind: 'boardctrl', title: 'boardctrl 板卡主机', about: '一台接着板子的 Linux 机器（复位线、串口、下载口）：boardd 用 ssh 给它装上 boardctrld 并接入', create: () => boardctrlLab({ bin: options.bin, treeCli: treePart, sshKey, stateDir: options.stateDir }) })
      const access = (body: Record<string, unknown>) => {
        const address = String(body.address ?? '').trim()
        if (!address) throw new BoardError('invalid', '要填主机地址：IP、域名或 ssh 配置里的名字')
        return { address, user: String(body.user ?? '').trim() || undefined, port: body.sshPort ? Number(body.sshPort) : undefined, password: typeof body.password === 'string' && body.password ? body.password : undefined, jump: String(body.jump ?? '').trim() || undefined }
      }
      // The site every host gets (SoC facts, the SDK catalog, hooks, images), kept here: see site.ts.
      // Its images are fetched with the same boardctrl CLI as everything else.
      const site = options.stateDir ? new Site(statePath(options.stateDir, 'boardctrl/site'), lab.kernel.settings('boardctrl.site', ['bsp.site']), {
        tree: cachedTree(options.vendor ?? {}), sshCommands: hosts ? () => hosts.sshCommands() : undefined, bin: cli,
      }) : null
      // The image markets the site sets up (markets/<id>.yaml): read now and again after every change to the site's files.
      // A file that is not a market, or a market its driver refuses, is listed with what is wrong; the rest still load.
      if (site) {
        const readSiteMarkets = () => {
          const { markets } = readMarkets(site.dir)
          const kept: string[] = []
          for (const { id, setup } of markets) {
            // A market id core refuses is still a file of the site: it is listed under a name core takes, with why.
            try { lab.markets.configure(id, setup); kept.push(id) }
            catch (error) {
              const safe = `site-${id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 58)}`
              lab.markets.configure(safe, { kind: '', title: id, config: {}, source: 'site', problem: `markets/${id}.yaml：${(error as Error).message}` })
              kept.push(safe)
            }
          }
          lab.markets.retain('site', kept)
        }
        site.changed = readSiteMarkets
        readSiteMarkets()
      }
      /** The site for a host being installed (its images fetched first), and the revision it is; nothing when there is none. */
      const siteFor = (say: (line: string) => void) => {
        let revision: string | null = null
        const bundle = site ? async (dir: string) => {
          if (!site.shippable()) return null
          const out = join(dir, 'site.tgz')
          revision = (await site.ship(out, say)).revision
          return out
        } : undefined
        return { bundle, revision: () => revision }
      }
      const runner = options.sdk ?? (options.stateDir ? sdkRunner({ bin: options.bin, treeCli: treePart, stateDir: options.stateDir }) : null)
      const api: BoardctrlApi = {
        async sdk(holder, args, run) {
          if (!runner) throw new BoardError('invalid', '这个 boardd 没有 boardctrl 命令行，不能做 SDK 操作')
          const group = run.group ?? 'sdk'
          if (group === 'raw') {
            const words = args.filter(arg => !arg.startsWith('-'))
            if (!words.length) throw new BoardError('invalid', '要给 boardctrl 命令，例如 boardlab boardctrl hosts')
            if (RAW_REFUSED.has(words[0]!) || (words[0] === 'catalog' && words[1] === 'export')) throw new BoardError('forbidden', `boardctrl ${words[0]} 会改 boardd 所在机器自己的配置，不能经 boardlab 跑`)
          } else {
            const allowed = group === 'catalog' ? CATALOG_ACTIONS : SDK_ACTIONS
            if (!allowed.has(args[0] ?? '')) throw new BoardError('invalid', `不支持的 ${group === 'catalog' ? 'registry sdk' : 'sdk'} 操作：${args[0] ?? '（空）'}（可用：${[...allowed].join('、')}）`)
          }
          let download: string | null = null
          const mapped = args.map((arg, index) => {
            const sent = arg.match(/^@sha256:([0-9a-f]{64})$/)
            if (sent) return lab.files.resolve(sent[1]!).path
            if (arg === '@download' && ['-o', '--output'].includes(args[index - 1] ?? '')) return (download = lab.files.scratch())
            return arg
          })
          const code = await runner.run(mapped, { holder, ...run, group, reach: group === 'raw' ? reachOf(lab, args) : null })
          lab.kernel.record(holder, null, group === 'catalog' ? 'catalog' : group === 'raw' ? 'boardctrl' : 'sdk', args.filter(arg => !arg.startsWith('@')).join(' ').slice(0, 200), code === 0, code ? `退出码 ${code}` : null)
          let sha: string | null = null
          if (download) {
            const saved: string = download
            try {
              if (code === 0 && existsSync(saved)) {
                const stored = await lab.files.put(holder, await sha256File(saved), basename(String(args[2] ?? 'file')), createReadStream(saved))
                sha = stored.sha256
              }
            } finally { rmSync(saved, { force: true }) }
          }
          return { code, download: sha }
        },
      }
      lab.api.add('boardctrl', [{
        method: 'POST', path: '/api/boardctrl/install', about: '给一个 boardctrl 实验室装好它的主机（id、address、user、password、jump、board；noToken 时主机不要 token；主机上有任务在跑时安装等它跑完，等不到就不装，force=true 时不等、直接重启，那些任务会中断）：ssh 过去装 boardctrld，接入实验室，输出边装边推送',
        handle: ({ body, caller, signal }) => {
          if (!hosts || !(options.tree || options.vendor?.stateDir)) throw new BoardError('invalid', '这个 boardd 没有 boardctrl 的安装树，也没有地方存一份（stateDir），不能装主机')
          const id = String(body.id ?? '')
          const lab_ = lab.backends.get(id)
          if (lab_.kind !== 'boardctrl') throw new BoardError('invalid', `${id} 不是 boardctrl 实验室`)
          const how = access(body)
          return new EventStream(async (emit, end) => {
            try {
              // Installing starts this host's boardctrld again, which drops whatever runs on its boards: a board in use (a
              // lease, a console, a boot) is the board's holder's, and the holder lets go of it, not an install. Told
              // through the stream, as every other reason an install cannot start is.
              const inUse = lab.boards.list().find(item => item.lab?.id === id && lab.locks.held(item.name))
              if (inUse) throw new BoardError('locked', `${inUse.name} 正被 ${lab.locks.held(inUse.name)!.holder} 使用，重装会重启那台主机的 boardctrld；放锁以后再装`)
              // The lab shows it is being installed, with the latest line, to every page until it is done.
              // Stoppable between its steps: what runs inside (ssh, scp, the installer) follows the run's signal.
              const { done, tested } = await lab.kernel.doing([`lab:${id}`], 'install', '安装中', caller.holder, async (line, stop) => {
                const say = (text: string) => { emit('out', { text }); line(text) }
                const shipped = siteFor(say)
                // The site may carry this host's config with its providers' own sections (the EC's pins, say): installed
                // with the machine, they reach it as part of the same repository as the provider.
                const hostFile = site && existsSync(join(site.dir, 'hosts', `${id}.yaml`)) ? join(site.dir, 'hosts', `${id}.yaml`) : null
                // The tree a host is set up from: a checkout when one is configured, else the pinned one fetched (once:
                // kept under the state directory). Fetched inside the run, so the page's progress says what it is doing.
                const tree = await boardctrlTree({ ...(options.vendor ?? {}), tree: options.tree, progress: say })
                if (!tree) throw new BoardError('invalid', '这个 boardd 没有 boardctrl 的安装树：给 tree 设置，或让 boardd 有状态目录放下载的一份')
                const done = await installHost(hosts, tree, { id, access: how, board: boardChoice(body.board), ca: lab.kernel.setting('ca.cert'), noToken: body.noToken === true, force: body.force === true }, null, say, shipped.bundle, options.hostTools ?? undefined, hostFile ? { id, file: hostFile } : null, stop)
                // The site that went with the install may have changed the boards' boot marks: they are read again.
                if (shipped.bundle) forgetBootMarks()
                const revision = shipped.revision()
                if (site && revision) site.recordHost(id, { revision, at: new Date().toISOString(), ok: true, message: '安装时放的' })
                say(`boardctrld ${done.version} 在 ${done.target} 上跑起来了，接入实验室 ${id}…`)
                // A host installed without a token takes none: the old one is forgotten, so the lab (and the next
                // reinstall's form) says so, rather than keeping a token the host no longer asks for.
                await lab.backends.configure(caller.holder, id, { enabled: true, url: done.url, username: '', password: done.token || null, clearPassword: !done.token, devices: '' })
                const tested = await lab.backends.test(caller.holder, id).catch(error => ({ verifyMessage: (error as Error).message, verifyOk: false }))
                return { done, tested }
              }, { cancellable: true })
              lab.kernel.record(caller.holder, null, 'lab-install', `${id} ${done.target}`, true, done.version)
              emit('exit', { ok: true, message: `装好了：${(tested as { verifyMessage?: string | null }).verifyMessage ?? ''}`, target: done.target, version: done.version })
            } catch (error) {
              lab.kernel.record(caller.holder, null, 'lab-install', `${id} ${how.address}`, false, (error as Error).message)
              emit('exit', { ok: false, message: (error as Error).message })
            }
            end()
          })
        },
      }, {
        method: 'POST', path: '/api/boardctrl/uninstall', about: '从主机上卸掉 boardctrld（id；purge=true 连它的数据一起删），并删掉实验室',
        handle: async ({ body, caller }) => {
          if (!hosts) throw new BoardError('invalid', '这个 boardd 不能连主机')
          const id = String(body.id ?? '')
          const settings = lab.backends.labSettings().find(item => item.id === id)
          if (!settings) throw new BoardError('not-found', `没有实验室 ${id}`)
          // What could make removing the lab fail is checked first: uninstalling the host and then refusing to
          // forget the lab would leave a lab whose machine no longer answers.
          const lab_ = lab.backends.get(id)
          if (!lab_.kind) throw new BoardError('invalid', `实验室 ${id} 是在 boardd 的配置里写的，不能在这里删`)
          const board = lab.boards.list().find(item => item.lab?.id === id && lab.locks.held(item.name))
          if (board) throw new BoardError('locked', `${board.name} 正被 ${lab.locks.held(board.name)!.holder} 使用，放锁以后才能卸掉实验室`)
          const url = settings.url ? hostUrl(settings.url) : ''
          await lab.kernel.doing([`lab:${id}`], 'remove', '删除中', caller.holder, async line => {
            if (url.startsWith('ssh://')) {
              const parsed = new URL(url)
              await uninstallHost(hosts, { address: parsed.hostname, user: decodeURIComponent(parsed.username) || undefined }, body.purge === true, line)
            } else if (url.startsWith('http://127.0.0.1')) await uninstallHost(hosts, { address: 'localhost' }, body.purge === true, line)
            await lab.backends.removeLab(caller.holder, id, { within: true })
          })
          site?.recordHost(id, null)
          return { ok: true }
        },
      }, {
        method: 'POST', path: '/api/boardctrl/board', about: '改一块 boardctrl 板子的登记（要拿锁）：型号、SoC、下载口、SDK、复位线、怎么进下载模式（fdl：strapped 复位就进，button 按 FDL 线，unset 还不知道）、FDL 线',
        handle: async ({ body, caller }) => {
          const name = lab.boards.resolve(String(body.board ?? ''))
          const route = lab.backends.route(name)
          if (!route.isBoard || !('change' in route.backend)) throw new BoardError('invalid', `${name} 不是 boardctrl 板子`)
          if (lab.boards.get(name).lab?.empty) throw new BoardError('invalid', `${name} 是空槽位，还没有板子可改`)
          const held = lab.locks.authorize(name, { holder: caller.holder, token: typeof body.token === 'string' ? body.token : null })
          // The dialog submits the whole form; only what changed is validated and sent. An untouched field that is
          // merely unavailable right now (the download port is enumerated in download mode only) must not fail a
          // save that does not touch it.
          const current = await (route.backend as BoardctrlBackend).boardConfig(route.config, route.target.device, true)
          const text = (key: string) => typeof body[key] === 'string' && body[key].trim() ? body[key].trim() as string : undefined
          const fdl = text('fdl')
          if (fdl && !(FDL_STRATEGIES as readonly string[]).includes(fdl)) throw new BoardError('invalid', `fdl 只能是 ${FDL_STRATEGIES.join('、')}`)
          const different = <T>(value: T | undefined, before: T | null | undefined) => value !== undefined && value !== (before ?? undefined)
          const resetPin = text('resetPin'), fdlPin = text('fdlPin'), usb = text('usb'), soc = text('soc')
          const resetChanged = different(resetPin, current.control?.reset?.pin)
          const fdlPinChanged = different(fdlPin, current.control?.fdl?.pin)
          const usbChanged = different(usb, current.usb)
          const socChanged = different(soc, current.soc)
          for (const [field, pin, changed] of [['resetPin', resetPin, resetChanged], ['fdlPin', fdlPin, fdlPinChanged]] as const)
            if (changed && pin && !current.gpios.some(item => item.value === pin))
              throw new BoardError('invalid', `${field} 不是这块板所在主机的 GPIO：${pin}`)
          // A download port is only enumerated in download mode: the registered one stays allowed while it is away.
          if (usbChanged && usb && !current.ports.some(item => item.value === usb) && usb !== current.usb)
            throw new BoardError('invalid', `这个下载口不在主机当前检测到的列表里：${usb}`)
          if (socChanged && soc && !current.socs.some(item => item.value === soc))
            throw new BoardError('invalid', `boardctrl 的 SDK 目录里没有这个 SoC：${soc}`)
          // `sdks`: an array, or the comma list the CLI passes; empty means every SDK of the SoC's board.
          const sdks = Array.isArray(body.sdks) ? body.sdks.map(String).filter(Boolean)
            : typeof body.sdks === 'string' ? String(body.sdks).split(',').map((item: string) => item.trim()).filter(Boolean) : undefined
          const sdksChanged = sdks !== undefined && sdks.join(',') !== (current.sdks ?? []).join(',')
          const unknown = (sdksChanged ? sdks ?? [] : []).filter((id: string) => !current.sdkOptions.some(item => item.value === id))
          if (unknown.length) throw new BoardError('invalid', `boardctrl 的 SDK 目录里没有这些 SDK：${unknown.join('、')}`)
          const change: BoardctrlBoardChange = {
            board: text('model'), soc: socChanged ? soc : undefined, description: text('description'),
            usb: usbChanged ? usb : undefined, resetPin: resetChanged ? resetPin : undefined,
            pulseMs: typeof body.pulseMs === 'number' && body.pulseMs > 0 ? body.pulseMs : undefined,
            fdl: fdl as BoardctrlBoardChange['fdl'], fdlPin: fdlPinChanged ? fdlPin : undefined,
            ...(sdksChanged ? { sdks } : {}),
          }
          const changed = await lab.kernel.doing([name], 'configure', '修改中', caller.holder, () =>
            (route.backend as BoardctrlBackend).change(route.config, route.target.device, route.target.lease, change), { lease: held.id })
          lab.kernel.record(caller.holder, name, 'boardctrl-board', changed.join(','), true)
          await lab.backends.sync(route.id, caller.holder).catch(() => {})
          return { message: `改了 ${changed.join('、')}` }
        },
      }, {
        method: 'GET', path: '/api/boardctrl/board', about: '这块 boardctrl 板子的登记和改登记可选项：SoC、SDK、所在主机实际的 GPIO 和下载口',
        handle: async ({ query }) => {
          const name = lab.boards.resolve(String(query.get('board') ?? ''))
          const route = lab.backends.route(name)
          if (!('boardConfig' in route.backend)) throw new BoardError('invalid', `${name} 不是 boardctrl 板子`)
          return (route.backend as BoardctrlBackend).boardConfig(route.config, route.target.device)
        },
      }, {
        method: 'GET', path: '/api/boardctrl/hosts/:id/cache', about: '一个 boardctrl 实验室每台主机的产物缓存：用了多少、上限、留多久、磁盘还剩多少（主机太旧时 cache 为 null）',
        handle: async ({ params }) => {
          const id = String(params.id ?? '')
          const backend = lab.backends.get(id)
          if (!('caches' in backend.backend)) throw new BoardError('invalid', `${id} 不是 boardctrl 实验室`)
          return (backend.backend as BoardctrlBackend).caches(lab.backends.config(id))
        },
      }, {
        method: 'GET', path: '/api/boardctrl/boards', about: 'boardctrl 认识的板卡主机型号（有 GPIO 排针图的）：装主机时选',
        handle: () => ({ boards: hostBoards(cachedTree(options.vendor ?? {})) }),
      }, {
        method: 'GET', path: '/api/boardctrl/key', about: 'boardd 登录主机用的公钥（放到主机的 authorized_keys 里，就不用密码）',
        handle: async () => ({ key: hosts ? await hosts.publicKey() : null }),
      }, {
        method: 'POST', path: '/api/sdk', about: '跑 boardctrl sdk|catalog|任意 boardctrl 命令（group），输出边跑边推送',
        handle: ({ body, caller, signal }) => {
          if (!Array.isArray(body.args) || body.args.some((arg: unknown) => typeof arg !== 'string')) throw new BoardError('invalid', 'args 要是字符串数组')
          const group: SdkGroup = body.group === 'catalog' || body.group === 'raw' ? body.group : 'sdk'
          return new EventStream(async (emit, end) => {
            try { emit('exit', await api.sdk(caller.holder, body.args, { json: body.json === true, group, signal, onOutput: (stream, text) => emit('out', { stream, text }) })) }
            catch (error) { emit('error', { message: (error as Error).message }) }
            end()
          })
        },
      }, ...(site ? siteEndpoints(lab, site, hosts, options.hostTools ?? null) : []), ...panelEndpoints(lab, { sshKey })])
      return api
    },
  }
}

/**
 * Make sure every boardctrl host has the host tools (`hostTools`, a host-tools/ directory) for its architecture: installs
 * or updates what is missing or not what host-tools.json says. One host that fails does not stop the others; what it
 * did (and what went wrong) is said through `say`.
 */
export async function reconcileHostTools(lab: Lab, hosts: ReturnType<typeof hostsFor>, hostTools: string, say: (line: string) => void): Promise<void> {
  for (const item of lab.backends.labSettings().filter(entry => entry.addedAs === 'boardctrl')) {
    const where = hostOf(item.url)
    if (!where) continue
    try {
      const exec = await hosts.reach(where.access, () => {})
      const sudo = await root(exec)
      const machine = (await exec.run('uname -m')).stdout.split('\n')[0] ?? ''
      const staging = `/tmp/boardlab-tools-${randomBytes(4).toString('hex')}`
      try {
        const got = await ensureHostTools(exec, sudo, hostTools, machine, staging, line => say(`host-tools ${item.id}: ${line}`))
        if (got.installed.length) say(`host-tools ${item.id}: 装了 ${got.installed.join('、')}（${machine}）→ ${got.dirs.join('、')}`)
      } finally { await exec.run(`${sudo}rm -rf ${staging}`).catch(() => {}) }
    } catch (error) { say(`host-tools ${item.id}: ${(error as Error).message}`) }
  }
}

/** `auto` (from the device tree), `none` (no GPIO: reset by a person), or a header map's id; nothing else. */
function boardChoice(value: unknown): string | undefined {
  const board = String(value ?? '').trim()
  if (!board || board === 'auto') return undefined
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(board)) throw new BoardError('invalid', `主机型号不合法：${board}`)
  return board
}

/** The host a raw boardctrl command names: `-r`/`--remote` (one name, or none for all of them), or `--url`. */
function namedHost(args: string[]): { host: string | null, url: string | null } {
  let host: string | null = null, url: string | null = null
  for (let at = 0; at < args.length; at++) {
    const arg = args[at]!
    if (arg === '-r' || arg === '--remote') host = args[at + 1] ?? null
    else if (arg.startsWith('--remote=')) host = arg.slice('--remote='.length)
    else if (arg.startsWith('-r') && arg.length > 2) host = arg.slice(2)
    else if (arg === '--url') url = args[at + 1] ?? null
    else if (arg.startsWith('--url=')) url = arg.slice('--url='.length)
  }
  return { host, url }
}

/**
 * How a raw boardctrl command reaches board hosts: every lab boardlab has, as the remotes boardctrl reads — narrowed to those the
 * command names (`-r`/`--url`), which then keeps its own argument. `null` when there is no lab: `sdk` and `catalog`
 * need none, and a name that is no lab is left to boardctrl's own remotes rather than refused here.
 */
function reachOf(lab: Lab, args: string[]): SdkReach | null {
  const { host, url } = namedHost(args)
  const labs = lab.backends.list().filter(instance => instance.kind === 'boardctrl' && instance.configurable)
  const named = url
    ? labs.filter(instance => { try { return lab.backends.config(instance.id).url.endsWith(url) } catch { return false } })
    : host && host.trim().toLowerCase() !== 'all'
      ? labs.filter(instance => [`lab-${instance.id}`, instance.id].includes(host) || (labs.filter(other => other.id.toLowerCase().startsWith(host.toLowerCase())).length === 1 && instance.id.toLowerCase().startsWith(host.toLowerCase())))
      : labs
  const hosts = named.flatMap(instance => {
    // Names must not collide with the backend's own: it matches them case-blind and an exact hit wins, so a lab
    // whose name differs only in case from a host it reaches would lose to that host. `lab-<id>` cannot collide,
    // and `rewritten` below maps the name a person types onto it.
    try { const config = lab.backends.config(instance.id); return [{ name: `lab-${instance.id}`, url: config.url, token: config.password }] }
    catch { return [] }
  })
  // What the command's `-r` may say for each lab: the id a person reads on the page, and the remote's own name.
  const names = Object.fromEntries(hosts.map(host => [host.name.replace(/^lab-/, ''), host.name]))
  return hosts.length ? { hosts, names } : null
}

/** The host models boardctrl has a header map for (each shipped platform's boards/<id>.yaml): its id and `name:`. */
export function hostBoards(tree: string | null): Array<{ id: string, name: string }> {
  if (!tree || !existsSync(join(tree, 'platforms'))) return []
  const found: Array<{ id: string, name: string }> = []
  for (const platform of readdirSync(join(tree, 'platforms'))) {
    const dir = join(tree, 'platforms', platform, 'boards')
    if (!existsSync(dir)) continue
    for (const file of readdirSync(dir).filter(name => name.endsWith('.yaml')).sort()) {
      const id = file.slice(0, -'.yaml'.length)
      const name = /^name:\s*(.+?)\s*$/m.exec(readFileSync(join(dir, file), 'utf8'))?.[1]?.replace(/^["']|["']$/g, '') ?? id
      found.push({ id, name })
    }
  }
  return found
}

const boardctrlModule: Module = {
  id: 'boardctrl',
  title: 'boardctrl 板卡主机',
  about: 'boardctrl 板卡主机和 SDK（instances；bin：boardctrl 命令行）',
  tags: ['lab', 'boards', 'boardctrl', 'sdk'],
  // The ids this module had before: a lab someone added as `bsp` keeps working.
  was: ['bsp'],
  setup(lab, ctx: PluginContext) {
    const settings = ctx.config
    // The tree a host is set up from: a distribution that still carries one (a vendor's, or one made before 1.0) wins
    // over a fetch; a checkout given as the setting wins over both. Its CLI is the one boardd talks to hosts with, so it
    // comes first on a machine that has no `boardctrl` installed of its own: a distribution no longer ships the tree, and
    // the pinned copy is fetched by the first host install, kept under the state directory (vendor.ts).
    const tree = text(settings, 'tree') ?? ctx.shipped('externals/boardctrl/deploy/install.sh')?.replace(/\/deploy\/install\.sh$/, '') ?? null
    const vendor: VendorOptions = { stateDir: ctx.stateDir, tree }
    // A distribution that still carries a CLI wins over a tree; a machine with its own `boardctrl` installed is found by
    // the fallback. The tree's CLI is read at each call, since the first host install fetches the tree.
    return boardctrl({
      bin: text(settings, 'bin') ?? process.env.BOARDS_BOARDCTRL
        ?? ctx.shipped('externals/boardctrl/bin/boardctrl') ?? ctx.shipped('externals/boardctrl/bin/bsp') ?? undefined,
      stateDir: ctx.stateDir, instances: settings.instances === undefined ? [] : instances(settings, 'boardctrl'),
      tree,
      vendor,
      // Host tools a vendor market ships (a vendor flasher), found in the market that gave this module its copy.
      hostTools: text(settings, 'hostTools') ?? hostToolsNear()
        ?? (ctx.shipped('host-tools/host-tools.json') ? ctx.shipped('host-tools') : null),
    }).setup(lab, ctx)
  },
}

/** A market's own host tools: `host-tools/` beside the module's directory (`<market>/host-tools`), found from this
 *  module's own file, which lives in that market's copy. Null when the market carries none. */
function hostToolsNear(): string | null {
  const dir = fileURLToPath(new URL('../host-tools', import.meta.url))
  return existsSync(join(dir, 'host-tools.json')) ? dir : null
}

/** The module boardd loads: `boardctrl`, with the CLI the release ships. */
export default boardctrlModule
