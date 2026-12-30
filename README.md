<h1 align="center">boardlab modules</h1>

<p align="center">
  <b>The public module market for boardlab.</b><br>
  Install these modules on a boardd and it gains capabilities the distribution does not ship —<br>
  image markets, human requests, notifications, serial watch, remote board hosts and more.
</p>

<p align="center">
  <img alt="Market for boardlab" src="https://img.shields.io/badge/market-for%20boardlab-171a20?style=flat-square">
  <img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-black?style=flat-square">
</p>

---

boardlab ships a set of modules; a **module market** is a git repository of more. A market module is registered into
boardd exactly like a shipped module — same configuration, same `inject`/`provide` services, same page views and API —
but it lives here, evolves on its own schedule, and reaches a lab that chooses it.

```sh
boardlab market add pub git@github.com:rzbdz/boardlab-modules-pub.git
boardlab market show pub
```

Then name the modules you want in boardd's `boardd.json` under `modules` and restart boardd. A module that is not
enabled is simply not present; nothing else changes.

This branch also carries target-specific packages for BoardLab mainline. The no-argument build and check commands
continue to validate the better-boardlab release market; use these commands to validate mainline packages:

```sh
node build.mjs --target boardlab-mainline
node scripts/check.mjs --target boardlab-mainline
```

The mainline build writes self-contained module packages with `manifest.json` and a bundled `index.mjs` under
`.build/boardlab-mainline/<module>/`.

### Prepare the mainline remote registry

The offline preparation command packages the built mainline modules, writes a complete `schemaVersion: 1` registry,
and records each archive's SHA-256. Tar entries have sorted names, fixed timestamps and ownership, normalized modes,
and gzip metadata is omitted, so repeated builds from the same inputs produce identical files. The builder needs GNU
`tar` and `gzip`.

GitHub Releases is the configured publication layout for this repository. Each registry publication uses a new,
versioned release tag; its tarballs have module-version filenames, and the registry points at that release's immutable
assets. The consumer can use GitHub's stable latest-release asset URL for the index. GitHub Pages is not enabled for
this repository, and no releases currently exist.

After merging the registry tooling to `main`, prepare and inspect a release locally (the commands below do not run as
part of preparation):

```sh
node build.mjs --target boardlab-mainline
node scripts/check.mjs --target boardlab-mainline
TAG=mainline-registry-2026-12-28
node scripts/registry.mjs --base-url "https://github.com/rzbdz/boardlab-modules-pub/releases/download/$TAG"
node scripts/registry.mjs --base-url "https://github.com/rzbdz/boardlab-modules-pub/releases/download/$TAG" --check
```

Review `.build/remote-registry/registry.json` and its `.tgz` files, then publish those exact files as a GitHub Release
on `main`:

```sh
gh release create "$TAG" .build/remote-registry/* \
  --repo rzbdz/boardlab-modules-pub --target main --title "$TAG" \
  --notes "BoardLab mainline module registry" --latest
```

Set the mainline server's `BOARDS_OFFICIAL_REGISTRY_URL` to
`https://github.com/rzbdz/boardlab-modules-pub/releases/latest/download/registry.json`. The release-specific archive
URLs in the registry continue to address the assets that were checked against their recorded checksums. For each
subsequent publication, choose a new tag and rerun preparation so the registry points to that release; keep module
manifest versions in sync with the versions being published.

`node scripts/registry.mjs --base-url HTTPS_DIR --check` rebuilds expected bytes in memory and fails if the prepared
directory differs. Without `--check`, it writes `.build/remote-registry/registry.json` and one `<id>-<version>.tgz`
per built mainline module.

## What is in the market

| Module | What it brings | Tags |
| --- | --- | --- |
| [`nexus-images`](nexus-images/index.ts) | An image market over a Nexus raw repository: a folder is a folder of the market, a file is an image. Also the daily (UTC+8 08:00) auto-cache of newer versions of a rule's image, off by default, with a per-rule YAML file, storage guard and host cache upload; adds `boardlab autocache`. | `images` `market` |
| [`human`](human) | Human requests: an agent asks a person to plug a cable, seat a board or press a button, and waits for the answer; adds `boardlab ask`. | `human` |
| [`feedback`](feedback) | Feedback: requests an agent files while using boardlab, for a maintainer to read and close; adds `boardlab feedback`. | `feedback` |
| [`alerts`](alerts) | A notification bus: failures, waiting human requests and aging-test hits reach a configured chat channel or the page; adds `boardlab alerts`. | `notifications` `alerts` |
| [`console-watch`](console-watch) | Serial watch: follow many boards during a long run, and report a matched line or a missing one; adds `boardlab watch`. Needs `alerts`. | `console` `watch` `aging` |
| [`nyaterm`](nyaterm) | A machine whose console program ([nyaterm](https://github.com/rzbdz/nyaterm)) shares its serial ports over HTTP, as a console-only lab: each board is a serial port, read and typed on. | `backend` `console` `serial` |
| [`market`](market) | The market page: add markets, install and remove modules, pull updates and reload boardd. | `module` `market` |
| [`sftp-images`](sftp-images) | An image market over directories on a build server reached by SSH: files matching a glob are images. | `images` `market` `ssh` |
| [`terminal`](terminal) | A shell in the browser: each tab is a tmux session on the boardd machine and survives a reload or a restart. | `terminal` |
| [`boardlab`](boardlab) | Another boardd as a backend: one instance per remote lab, forwarding boards, locks, the queue and history to it. | `backend` `hub` |
| [`clients`](clients) | Configure the CLI on build machines and laptops: add a machine, install boardlab there, see its state. | `clients` `ssh` |
| [`local`](local) | Boards on this machine: slots, serial-mux consoles, local fastboot and scans. | `lab` `boards` `serial` |
| [`home-assistant`](home-assistant) | Reset and download switches on Home Assistant, with slots that follow their controller. Needs `local`. | `lab` `boards` `home-assistant` |
| [`script-slots`](script-slots) | Script-driven slots: reset a board through a smart plug or any script. Needs `local`. | `lab` `boards` `script` |
| [`boardctrl`](boardctrl) | Board hosts and SDKs: boards on another Linux machine, reached by boardd over SSH; adds `boardlab host`, `boardlab registry` and more. | `lab` `boards` `boardctrl` `sdk` |
| [`login-disable`](login-disable) | Password-free serial login: recognize Ubuntu or Debian on the console, log in once and switch serial getty to auto-login, reversibly; adds `boardlab login-disable`. | `console` `login` `serial` |
| [`boardtoolset`](boardtoolset) | A board's tool set: the small jobs a person runs on a board from its page (serial login, a DRO read, a session's settings), each tool registered by the module that owns it, run under the board's lock. | `board` `tools` |
| [`tunnel`](tunnel) | Run a command where a board is: `boardlab tunnel <board> "ssh root@<addr>"` reaches the board's network through its host, with the host's keys. | `host` `ssh` `boards` |

## Writing a module

A module is one directory in the market, and its entry is its `index.ts` (or `index.js` — Node 24 runs TypeScript
directly). `market.json` names each module's id and what the page reads; `entry` may name another file, but every module
here has the same one. The entry's default export is the module, `{ id, title, setup }` (or a function that returns
one):

```ts
import type { Module } from 'boardlab'

export default {
  id: 'hello', title: 'Hello',
  setup(lab, ctx) {
    lab.api.addOne('hello', {
      method: 'GET', path: '/api/hello', about: 'Say hello',
      handle: () => ({ text: `hello, ${ctx.config.name ?? 'world'}` }),
    })
    return {}
  },
} satisfies Module
```

- `import 'boardlab'` resolves to the SDK boardd itself carries — `BoardError`, `TextReply`, market and lab types —
  so the module needs no `node_modules` of its own and bundles nothing else.
- Everything `setup(lab, ctx)` registers is undone when the module is unloaded: `ctx.effect`, `ctx.on`, `ctx.provide`,
  and the `lab.…` calls that return an undo.
- `inject` names services the module needs and `provide` names services it offers. A module whose injected service has
  no provider waits in boardd rather than starting half-configured.
- A module update takes effect the next time boardd starts.

### Page parts, commands and help

A market module can carry three things with it, each named in its `market.json` entry:

| Field | What it is |
| --- | --- |
| `ui` | Its page part: `{ module, views }`, imported by the browser directly. It must `import … from 'boardlab/ui'` (the page's import map points at boardd's own SDK) and must not import other files from the market. |
| `cli` | `boardlab` commands: exports `{ title, commands }` (a `RemoteCommandGroup`). They run on the boardd that has the module and reach it through `ctx.client`. |
| `docs` | A help page directory, `docs/` beside the entry by default. Each `.md` is a page named `<module>/<file>`, which a view's `help` field refers to. |

`ui` names a file the **browser runs directly** (`.js`). Write it in TypeScript and build it before committing:

```sh
pnpm build     # each module with a ui: <module>/ui.ts -> <module>/ui.js, with boardlab/ui left external
```

`ui.js` is a build product and is committed too: the market is a git clone, and boardd does not compile it.

```ts
export const ui = {
  module: 'hello',
  views: () => [{ id: 'hello', slot: 'page', title: 'Hello', help: 'hello/hello', body: [] }],
}
```

```ts
export const commands = {
  title: 'Hello', id: 'hello',
  commands: [{
    name: 'hello', noBoard: true, usage: ['hello [name]\tSay hello'],
    async run({ args, client }) { console.log(await client.call('GET', '/api/hello')) },
  }],
}
```

Take dependencies between modules through `inject`, not by nesting directories: a module that needs another's
service declares `inject: ["that-service"]`.

## Adding a module

1. `mkdir <module>` and write `<module>/module.js` (or `.ts`).
2. Add an entry to `market.json` under `modules`: `id`, `title`, `about`, `tags`, `inject`/`provide`, plus `ui`,
   `cli` or `docs` when the module has them. Build the page part with `pnpm build` and commit it with the source.
3. Commit and push. A lab that has the market sees the change with `boardlab market update pub`.

## Development

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

`tsconfig.json` resolves `boardlab` through a checkout of [better-boardlab](https://github.com/rzbdz/better-boardlab)
beside this repository, so keep the two checkouts side by side when working on a module.
