# JTAG 调试器

有的板子上面插着一根 JTAG 探针（例如 J-Link），板卡主机上跑着 OpenOCD。这块模块把它当成一个**可移动的调试资源**，而不是某块板子的固定部件：探针接在哪台主机、此刻绑在哪块板子上是两件事，所以它可以从一块板「拔下」再「接上」另一块。

人和 agent 用的是**同一个 gdb 会话**——OpenOCD 只给一个 gdb 客户端连，第二个会被拒。页面上的 Shell 和 `boardlab jtag send` 发的命令进的是同一条会话，所以你能看着 agent 在 gdb 里做什么，也能随时接一句。

## 快速上手

```sh
boardlab jtag list                        # 有哪些调试器、接在哪块板、谁标的、gdb 在不在跑
boardlab jtag attach k3-75 Desktop-C-MID  # 标记接上：探针此刻在这个板上（不占板子的锁）
boardlab jtag send k3-75 'p/x $pc'        # 发一句 gdb 命令，返回它打印的内容
boardlab jtag interrupt k3-75             # 等于在 gdb 里按 Ctrl-C，打断卡住的 continue
boardlab jtag regs k3-75                  # 目标和寄存器（走 OpenOCD 的 TCL，不占用 gdb）
boardlab jtag reset k3-75                 # 重开调试：板子复位后旧的 gdb/OpenOCD 都连不上，这里一起重开（不用拿锁）
boardlab jtag detach k3-75                # 拔下，结束它的 gdb 会话
```

在任意一块板子的详情页（Modern 前端）上，串口的左下角有一个插头的悬浮按钮，点开就是这个调试器的管理窗口：「管理」里标记接上/拔下，接上后多一个「Shell」标签，就是一个完整的 gdb；「管理」里还有一个折叠着的 **OpenOCD 日志**。窗口可以拖动、拉大；标题栏上只有一个 ×，关掉它窗口就消失（Shell 的连接不断，点插头再开就回来了），位置记在这个浏览器里。离开板子详情页，插头和窗口一起收起。重开调试时窗口会被一层进度遮罩盖住，期间不能往里打字。

## 锁与安全

- attach/detach 只是记下物理接线，**不拿锁**。当你点 attach 的时候，探针在物理上已经接好了，这是个事实。
- **人**在页面上操作调试器直接生效，不检查板子锁：探针是夹具，接上一块板本来就要把这块板停下来看（attach 时通常会打断当前系统），站在台子前的人就是要做这件事。
- **agent** 用 `boardlab jtag send/interrupt` 驱动时会停核、改 PC、下断点、继续跑，动到板子的运行状态：先 `boardlab lock <板子>`，用完 `unlock`，别在别人用这块板子时动它。boardd 检查这把锁，不是持有人就拒绝并说是谁在用。只看 Shell 输出不用锁。
- `jtag reset`（重开调试、重启 OpenOCD）**不需要锁**：那是重新插一次探针，不是驱动板子。
- `detach` 会结束那个 gdb：人可以直接拔；agent 只有在自己标的、或拿着这块板子的锁时才能拔别人的。
- 测试只用假硬件；别在真板子上跑会复位所有槽位的扫描。

## OpenOCD 日志

调试窗口「管理」标签下有一个折叠着的 OpenOCD 日志，展开后就是 OpenOCD 自己的输出：`JTAG scan chain interrogation failed`、`tap-disabled` 这类只有它才说得清的错误都在这里。它读的是板卡主机上 OpenOCD 输出重定向到的文件（`openocdLog`，默认 `~/.local/state/boardlab/openocd.log`，持久目录而不是 `/tmp`），**只读**——不占用 gdb，也不用 tmux；OpenOCD 重开（文件被重写）时会从头再读一遍并标出来。

## 符号表和源码放在哪

gdb 加载符号表、看源码读的是**它自己所在机器**上的文件。所以可以让 gdb 跑在有源码的构建服务器上，而探针仍在板卡主机上，用 ssh 的 remote pipe 把两边接起来（不开额外端口）：

```jsonc
// boardd.json 里 modules.jtag-debugger.hosts 的一项
{
  "id": "k3-75",
  "ssh": "root@<板卡主机>",          // 探针 / OpenOCD 在这里
  "tcl": "127.0.0.1:16663",
  "gdb": "127.0.0.1:3340",
  "shellOn": "user@<构建服务器>",     // 可选：gdb 在这里跑，符号/源码就在这
  "gdbBin": "/opt/riscv/bin/riscv64-unknown-linux-gnu-gdb",  // 可选：那台机器上的 gdb
  "relay": "ssh -o BatchMode=yes -W 127.0.0.1:{port} root@<板卡主机>",  // 可选，默认就是这个形状
  "openocd": "/opt/openocd/bin/openocd -f /opt/jtag/run/k3.cfg",         // 可选：重开时也重启 OpenOCD
  "openocdLog": "/var/log/openocd-k3.log",                               // 可选：默认 ~/.local/state/boardlab/openocd.log
  "cores": "1x1",                                                        // 可选：单核板，见下
  "openocdSets": { "CLUSTERS": "{0}", "CLUSTER0_COREIDS": "{0}" }        // 可选：直接给 OpenOCD 配置设 TCL 变量
}
```

### 持久路径和配置检查

OpenOCD 的 `-f` 配置和 `openocdLog` **不要放在 `/tmp`**：主机清理 `/tmp` 后 OpenOCD 会立刻退出（日志里只有 `Can't find …cfg`）。建议把配置放 `/opt/jtag/run/`、日志放 `/var/log/` 或 state 目录；模块在加载设置时会对 `/tmp` 下的配置/日志给出警告（不会擅自改你的文件）。

重开 OpenOCD 前，模块会先在板卡主机上检查 `openocd` 命令里每个 `-f` 指向的文件是否存在、可读；缺失时直接报「配置缺失：<路径>」，并把 OpenOCD 日志尾部的原因（例如 `Can't find …cfg`）带回页面/CLI，而不是等超时。

### 1x1 / 单核 K3 板

`spacemit-k3.cfg` 默认 `CLUSTERS {0 1 2 3}`、每 cluster 4 核共 16 个 target。只 online 一个核的板子（其余 hart 全部 `unavailable` / `Examination failed`）可以给 hosts 项加上：

```jsonc
{
  "id": "k3-75",
  "ssh": "root@<板卡主机>",
  "openocd": "/opt/jtag/openocd -f /opt/jtag/run/k3.cfg",
  "openocdLog": "/var/log/openocd-k3.log",
  "cores": "1x1"          // 生成 CLUSTERS {0} / CLUSTER0_COREIDS {0}，作为 -c 'set …' 注入在第一个 -f 之前
}
```

- `cores` 取 `NxM`（`1x1`、`2x4`、`4x4`…），生成 `CLUSTERS {0 …}` 和 `CLUSTER0_COREIDS …` 等 TCL 变量，在命令行里变成 `-c 'set CLUSTERS {0}' -c 'set CLUSTER0_COREIDS {0}'`（放在第一个 `-f` 之前），不需要手工改 cfg。
- 想精确控制变量用 `openocdSets`（同名变量覆盖 `cores` 生成的）。
- 页面/快照检测到多数目标未识别（`unavailable` / `unknown`）时会提示改用 `cores: "1x1"`。
- 不写 `cores` 时命令行和以前完全一样（向后兼容）。

- 不写 `shellOn`：gdb 就在板卡主机上，`target remote 127.0.0.1:3340`。
- 写了 `shellOn`：gdb 在构建服务器上，用 remote pipe 经 ssh 的 `-W`（`ssh -W 127.0.0.1:3340 <板卡主机>`）拿探针的 RSP。`relay` 里 `{port}` 会替换成 gdb 端口。
- 进了 gdb 以后照常用 `file <vmlinux>`、`directory <源码>`；`boardlab jtag send` 发的就是同一会话里的命令。

## 重开调试（验证过的端到端 bringup）

板子复位之后有两层麻烦：旧的 gdb 已经和目标断开，而 OpenOCD 自己也不再把目标认成可调试状态（它会一直停在 `not examined`）。「重开调试」（`boardlab jtag reset <debugger>`）不是“把进程重启一下”就报成功，而是**每一步都验证**：

1. **停旧 gdb**：结束那个 debugger 的 tmux 会话，并清理残留的 gdb 进程（按 PID/`/proc` 的 argv[0]，不用会匹配调用者的 `pkill -f`），避免旧的 RSP 客户端占着 GDB 端口。
2. **停旧 OpenOCD**：从 TCL/GDB 端口找 owner PID（`ss -ltnp`，外加上次启动记下的 `.pid`），先 TERM，停不掉再 KILL；**确认端口确实释放**才算停掉；停不掉会明确报错而不是硬起新的。
3. **启动 OpenOCD**：先检查 `-f` 配置存在；`nohup setsid` 脱离 ssh 会话后台启动，日志重定向到持久日志文件，并把自身 PID 写进 `<log>.pid`。
4. **验证 examination**：轮询 TCL 的 `targets`，直到至少有一个目标处于 `halted`/`running`/`debug`（不是 `unknown` / `examination failed`）。仍是未识别时，按退避节奏发 `riscv examine` 重试；持续失败（日志出现 `not examined` / `Examination failed` / `dtmcontrol`）则在超时内重启 OpenOCD（默认最多 3 次、总超时 60s）。超时返回**失败原因 + OpenOCD 日志尾部**，状态保持可重试。如果 OpenOCD 启动后立刻退出（配置错、探针不在），也会立刻报出日志里的原因。
5. **启动新 gdb 并验证连接**：等待 tmux 里的 gdb 输出 `Remote debugging using` 且回到 `(gdb)` prompt（期间没有 `Target disconnected`），才算连上；超时会说明屏幕最后几行。只配了 `openocd` 以外没配 `openocd` 时，只做 gdb 这一步并明确说明 OpenOCD 没动。
6. **刷新状态**：清掉该主机的 snapshot 缓存并重新读真实状态；只有 OpenOCD 通过 examination **且** gdb 连上才返回 `ok: true` 并报告「OpenOCD 与 gdb 都已重开」。任一步失败返回 `ok: false` 与原因（`stage` 指明卡在哪步），页面/CLI 显示错误和日志尾部。
7. **串行化**：同一个 debugger 同时在跑的 reset 共享一次执行，页面点两次或页面 + CLI 同时 reset 等的是同一个结果。

## 状态检测：什么时候算「已断开」

- gdb 屏幕出现 `Remote communication error` / `Remote connection closed` / `Target disconnected` → 该 debugger 标 `lost`，直到看到新的 `Remote debugging using`。
- OpenOCD 日志出现 `Examination failed` / `not examined` / `Could not read dtmcontrol` / `Polling failed, trying to reexamine`，或 TCL 的 `targets` 全部是 `unknown` 等不可用状态 → 快照 `examined: false`，`/api/jtag/debuggers` 也把 gdb 标 `lost` 并附上 OpenOCD 的原因（`lostReason`）；之后日志出现 `Examination succeed` 会清除。
- 快照接口（`/api/jtag/snapshot`）和状态 watch 每次都走 TCL，不返回旧缓存；`/api/jtag/debuggers` 在异常时也会重读而不是拿缓存里的 `running`。
- 页面上：`lost` / 未通过 examination 时标题栏和调试器卡片的主按钮变为「已断开 · 重开」/「目标未识别 · 重开」，并显示原因；gdb 卡在 lost 时「重开调试」会把旧 gdb 彻底 kill 后重建（不会复用卡死的会话）。

OpenOCD 重开或 GDB 端口重连后，**已有的原地 tmux gdb 会话不会自动重新 `target remote`**：reset 会重建一个新 gdb；如果你自己在 tmux 里连上了旧会话，可以手敲一次 `target remote …`，或者点「重开调试」让模块杀掉旧 gdb 重建。
