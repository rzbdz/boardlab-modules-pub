/**
 * The boardctrl site's endpoints, `/api/boardctrl/site/...`: what the site is (its source, revision, SDKs, build servers, SoC
 * facts, what each host has), changing it (its source, pulling and pushing, SDKs and build servers, any catalog
 * document as YAML, taking one out), and syncing it to every boardctrl host, streamed like an install.
 */
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventStream, BoardError, type Endpoint, type BoardLab, type Hosts } from 'boardlab'
import { forgetBootMarks } from './logs.ts'
import { SiteSyncError, hostOf, root, syncHost } from './provision.ts'
import { ensureHostTools, hostArch, hostToolsStatus } from './host-tools.ts'
import type { Site } from './site.ts'

/** The labs that are boardctrl board hosts. */
const boardctrlLabs = (lab: BoardLab) => lab.backends.labSettings().filter(item => item.addedAs === 'boardctrl')

export function siteEndpoints(lab: BoardLab, site: Site, hosts: Hosts | null, hostTools: string | null = null): Endpoint[] {
  const done = <T>(holder: string, what: string, run: () => Promise<T>, say: (out: T) => string = out => String(out)) => run().then(
    out => { lab.kernel.record(holder, null, 'boardctrl-site', what, true, say(out).slice(0, 200)); return out },
    error => { lab.kernel.record(holder, null, 'boardctrl-site', what, false, (error as Error).message.slice(0, 200)); throw error })
  const text = (value: unknown) => typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value)

  /** Bundle the site once, then ship it to each lab in turn; every host is tried, each result kept. */
  const sync = async (holder: string, only: string | null, out: (line: string) => void, signal?: AbortSignal) => {
    if (!hosts) throw new BoardError('invalid', '这个 boardd 不能连主机')
    const labs = boardctrlLabs(lab).filter(item => !only || item.id === only)
    if (only && !labs.length) throw new BoardError('not-found', `没有 boardctrl 主机 ${only}`)
    if (!labs.length) throw new BoardError('invalid', '还没有 boardctrl 主机：先添加一台')
    const problems = site.problems()
    if (problems.length) throw new BoardError('invalid', `站点有问题，主机读不进：${problems.join('；')}`)
    if (site.syncing) throw new BoardError('conflict', '已经在同步了，等它完成')
    site.syncing = true
    const dir = mkdtempSync(join(tmpdir(), 'boardlab-site-'))
    try {
      // What is shipped is the site as it is now, its images fetched first (one that is not there does not stop the
      // sync: it is said); edits while it goes out wait for the next sync.
      const bundle = join(dir, 'site.tgz')
      const { revision, images } = await site.ship(bundle, out)
      out(`站点 ${revision}，同步到 ${labs.map(item => item.id).join('、')}`)
      const results: Array<{ lab: string, ok: boolean, message: string, unknown?: boolean }> = []
      for (const item of labs) {
        out(`— ${item.id}`)
        try {
          const message = await lab.kernel.doing([`lab:${item.id}`], 'site-sync', '同步站点中', holder, line =>
            syncHost(hosts, item.url, bundle, text => { out(`  ${text}`); line(text) }, undefined, signal, hostTools), { cancellable: true })
          out(`  ${message}`)
          results.push({ lab: item.id, ok: true, message })
        } catch (error) {
          out(`  失败：${(error as Error).message}`)
          results.push({ lab: item.id, ok: false, message: (error as Error).message, ...(error instanceof SiteSyncError && error.left === 'unknown' ? { unknown: true } : {}) })
        }
        const last = results.at(-1)!
        // A host that failed has the revision it had put back: say what it has (not known when putting it back
        // failed too), and that the last try did not take.
        const had = site.hostSync(item.id)
        site.recordHost(item.id, { revision: last.ok ? revision : last.unknown ? '?' : had?.revision ?? '', at: new Date().toISOString(), ok: last.ok, message: last.message })
        lab.kernel.record(holder, null, 'boardctrl-site', `sync ${item.id} ${revision}`, last.ok, last.message.slice(0, 200))
      }
      // A sync may have changed the SoCs' boot marks: read them from the hosts again rather than keep the old ones.
      if (results.some(result => result.ok)) forgetBootMarks()
      return { revision, results, images }
    } finally {
      site.syncing = false
      rmSync(dir, { recursive: true, force: true })
    }
  }

  /** The labs whose host tools are asked about, or why none can be: a tools directory must be configured for the module. */
  const toolLabs = (only: string | null) => {
    const labs = boardctrlLabs(lab).filter(item => !only || item.id === only)
    if (only && !labs.length) throw new BoardError('not-found', `没有 boardctrl 主机 ${only}`)
    if (!labs.length) throw new BoardError('invalid', '还没有 boardctrl 主机：先添加一台')
    if (!hosts) throw new BoardError('invalid', '这个 boardd 不能连主机')
    if (!hostTools) throw new BoardError('invalid', '没有配置主机工具：给 boardctrl 模块设置 hostTools（厂商市场里 host-tools/ 目录的路径），它才把主机工具（如 goflash）带到主机')
    return labs
  }
  /** Each host's host tools for its architecture: whether they are there (and right), or with `fix`, install them. */
  const hostToolsFor = async (holder: string, only: string | null, fix: boolean) => {
    const labs = toolLabs(only)
    const results: Array<Record<string, unknown>> = []
    for (const item of labs) {
      const where = hostOf(item.url)
      if (!where) { results.push({ lab: item.id, ok: false, error: '这台主机还没装好（不知道怎么连它）' }); continue }
      try {
        const result = await lab.kernel.doing([`lab:${item.id}`], 'host-tools', fix ? '装主机工具中' : '检查主机工具中', holder, async () => {
          const exec = await hosts!.reach(where.access, () => {})
          const sudo = await root(exec)
          const machine = (await exec.run('uname -m')).stdout.split('\n')[0] ?? ''
          if (!fix) {
            const status = await hostToolsStatus(exec, sudo, hostTools ?? undefined, machine)
            return { lab: item.id, ...status }
          }
          const staging = `/tmp/boardlab-tools-${randomBytes(4).toString('hex')}`
          try {
            const got = await ensureHostTools(exec, sudo, hostTools ?? undefined, machine, staging, () => {})
            return { lab: item.id, ok: true, arch: hostArch(machine), tools: got.tools.map(tool => tool.name), dirs: got.dirs, installed: got.installed, problem: null }
          } finally { await exec.run(`${sudo}rm -rf ${staging}`).catch(() => {}) }
        })
        const last = result as { ok?: boolean, installed?: string[], problem?: string | null, error?: string }
        if (fix) lab.kernel.record(holder, null, 'boardctrl-host-tools', item.id, last.ok !== false, last.installed?.join(',') ?? '')
        results.push(result as Record<string, unknown>)
      } catch (error) { results.push({ lab: item.id, ok: false, error: (error as Error).message }) }
    }
    return { results }
  }

  return [{
    method: 'GET', path: '/api/boardctrl/site/guidance', about: '分层知识：通用提示、一颗 SoC 的笔记（socs/<soc>/*.md）、若干 SDK 的 skill（skills/<id>.md，sdk 可给多次）；给了哪层就给哪层，不给给通用提示；同时列出可问的层级',
    handle: ({ query }) => {
      const got = site.guidance({ soc: text(query.get('soc')), sdk: text(query.get('sdk')), sdks: query.getAll('sdk') })
      return {
        blocks: got.blocks,
        text: got.blocks.map(block => `## ${block.name} (${block.layer})\n${block.text}`).join('\n\n') || '这一层还没有内容',
        socs: got.socs, skills: got.skills, hints: got.hints,
      }
    },
  }, {
    method: 'GET', path: '/api/boardctrl/site', about: 'boardctrl 站点：来源、版本、SDK、编译服务器、编译方式、源码树、SoC 资料、问题，和每台主机上的站点版本',
    handle: () => site.status(boardctrlLabs(lab).map(item => item.id)),
  }, {
    method: 'POST', path: '/api/boardctrl/site/source', about: '换站点的来源（source：managed 在这里管，或 git 加 url、branch：现在就取下来；这里的站点有它没有的改动时拒绝，discard=true 才丢掉）',
    handle: async ({ body, caller }) => ({ message: await done(caller.holder, `source ${text(body.source)} ${text(body.url)}`, () => site.setSource(caller.holder, { source: text(body.source), url: text(body.url), branch: text(body.branch), discard: body.discard === true })) }),
  }, {
    method: 'POST', path: '/api/boardctrl/site/pull', about: '从 git 来源拉取站点（这里的提交排在拉下来的之后；冲突时什么都不变）',
    handle: ({ caller }) => done(caller.holder, 'pull', () => site.pull(caller.holder), out => out.message),
  }, {
    method: 'POST', path: '/api/boardctrl/site/push', about: '把这里对站点的提交推送到 git 来源',
    handle: async ({ caller }) => ({ message: await done(caller.holder, 'push', () => site.push()) }),
  }, {
    method: 'POST', path: '/api/boardctrl/site/sdk', about: '添加或修改一个 SDK（id、family、server+path 或 workspace、soc、description、boot 的 YAML；改名或修改时给 original）',
    handle: ({ body, caller }) => done(caller.holder, `sdk ${text(body.id)}`, () => site.putSdk(caller.holder, {
      id: text(body.id), family: text(body.family), server: text(body.server), path: text(body.path), workspace: text(body.workspace),
      soc: text(body.soc), description: text(body.description), boot: text(body.boot), original: text(body.original),
    }), out => out.file),
  }, {
    method: 'POST', path: '/api/boardctrl/site/server', about: '添加或修改一台编译服务器（id、host、user、description；修改时给 original）',
    handle: ({ body, caller }) => done(caller.holder, `server ${text(body.id)}`, () => site.putServer(caller.holder, {
      id: text(body.id), host: text(body.host), user: text(body.user), description: text(body.description), original: text(body.original),
    }), out => out.file),
  }, {
    method: 'POST', path: '/api/boardctrl/site/doc', about: '用 YAML 写一个 SDK 目录文档（kind：instances|servers|workspaces|families，id，text；修改时给 original）',
    handle: ({ body, caller }) => done(caller.holder, `${text(body.kind)} ${text(body.id)}`, () => site.putDoc(caller.holder, text(body.kind), text(body.id), text(body.text), text(body.original) || undefined), out => out.file),
  }, {
    method: 'POST', path: '/api/boardctrl/site/remove', about: '从站点删掉一个文档（kind、id）；还有别的在用它时不删',
    handle: async ({ body, caller }) => ({ message: await done(caller.holder, `remove ${text(body.kind)} ${text(body.id)}`, () => site.remove(caller.holder, text(body.kind), text(body.id))) }),
  }, {
    method: 'GET', path: '/api/boardctrl/site/skills', about: '站点和它读的平台的 SDK skill（skills/<id>.md，站点的同名盖住平台的）：id、layer、file、title',
    handle: () => ({ skills: site.skills() }),
  }, {
    method: 'GET', path: '/api/boardctrl/site/skill', about: '一个 SDK skill 的 Markdown 原文（query 的 id）',
    handle: ({ query }) => site.skill(text(query.get('id'))),
  }, {
    method: 'POST', path: '/api/boardctrl/site/skill', about: '写入一个 SDK skill（id、text；改名时给 original）：skills/<id>.md，以改的人的名义提交',
    handle: ({ body, caller }) => done(caller.holder, `skill ${text(body.id)}`, () => site.putSkill(caller.holder, text(body.id), text(body.text), text(body.original) || undefined), out => out.file),
  }, {
    method: 'POST', path: '/api/boardctrl/site/skill/remove', about: '从站点删掉一个 SDK skill（id）；平台里有同名的就用回平台的',
    handle: async ({ body, caller }) => ({ message: await done(caller.holder, `remove skill ${text(body.id)}`, () => site.removeSkill(caller.holder, text(body.id))) }),
  }, {
    method: 'POST', path: '/api/boardctrl/site/sync', about: '先取站点的镜像，再把站点（socs、sdk、hooks、.blobs）同步到每台 boardctrl 主机（或 lab 指定的一台）并让 boardctrld 重新读它，输出边做边推送',
    handle: ({ body, caller, signal }) => new EventStream(async (emit, end) => {
      try {
        const { revision, results, images } = await sync(caller.holder, text(body.lab) || null, line => emit('out', { text: line }), signal)
        const failed = results.filter(result => !result.ok)
        const message = failed.length ? `${failed.length} 台没同步上：${failed.map(result => `${result.lab}（${result.message}）`).join('；')}` : `${results.length} 台主机都是站点 ${revision} 了`
        emit('exit', { ok: !failed.length, revision, results, images, message: images && !images.ok ? `${message}；${images.message}` : message })
      } catch (error) { emit('exit', { ok: false, message: (error as Error).message }) }
      end()
    }),
  }, {
    method: 'GET', path: '/api/boardctrl/host-tools', about: '每台 boardctrl 主机的工具（boardctrl 模块 hostTools 里的 host-tools/<arch>/<name>，如 goflash）齐不齐、sha256 对不对、放在哪些目录（lab 指定一台）；不改主机',
    handle: ({ query, caller }) => hostToolsFor(caller.holder, query.get('lab') ? String(query.get('lab')) : null, false),
  }, {
    method: 'POST', path: '/api/boardctrl/host-tools', about: '把主机工具（host-tools/ 里这台主机架构的，如 goflash）装到每台 boardctrl 主机（或 lab 指定的一台）：已齐的不动，缺的或不对的补上，校验 sha256',
    handle: ({ body, caller }) => hostToolsFor(caller.holder, typeof body.lab === 'string' && body.lab ? body.lab : null, true),
  }]
}
