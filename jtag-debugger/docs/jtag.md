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

在任意一块板子的详情页（Modern 前端）上，调试器是一个窗口：有调试器时它就在，平时折叠成一条标题栏，点标题栏上的按钮（或双击标题栏）展开。展开后「管理」里标记接上/拔下，接上后多一个「Shell」标签，就是一个完整的 gdb；「管理」里还有一个折叠着的 **OpenOCD 日志**。窗口可以拖动、拉大，位置和开合状态记在这个浏览器里；折叠只是藏起内容，Shell 的连接和输出不会断。离开板子详情页，窗口一起收起。重开调试时窗口会被一层进度遮罩盖住，期间不能往里打字。

## 锁与安全

- attach/detach 只是记下物理接线，**不拿锁**。当你点 attach 的时候，探针在物理上已经接好了，这是个事实。
- **人**在页面上操作调试器直接生效，不检查板子锁：探针是夹具，接上一块板本来就要把这块板停下来看（attach 时通常会打断当前系统），站在台子前的人就是要做这件事。
- **agent** 用 `boardlab jtag send/interrupt` 驱动时会停核、改 PC、下断点、继续跑，动到板子的运行状态：先 `boardlab lock <板子>`，用完 `unlock`，别在别人用这块板子时动它。boardd 检查这把锁，不是持有人就拒绝并说是谁在用。只看 Shell 输出不用锁。
- `jtag reset`（重开调试、重启 OpenOCD）**不需要锁**：那是重新插一次探针，不是驱动板子。
- `detach` 会结束那个 gdb：人可以直接拔；agent 只有在自己标的、或拿着这块板子的锁时才能拔别人的。
- 测试只用假硬件；别在真板子上跑会复位所有槽位的扫描。

## OpenOCD 日志

调试窗口「管理」标签下有一个折叠着的 OpenOCD 日志，展开后就是 OpenOCD 自己的输出：`JTAG scan chain interrogation failed`、`tap-disabled` 这类只有它才说得清的错误都在这里。它读的是板卡主机上 OpenOCD 输出重定向到的文件（`openocdLog`，默认 `/tmp/boardlab-openocd.log`），**只读**——不占用 gdb，也不用 tmux；OpenOCD 重开（文件被重写）时会从头再读一遍并标出来。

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
  "openocd": "/opt/openocd/bin/openocd -f /path/to/board.cfg",           // 可选：重开时也重启 OpenOCD
  "openocdLog": "/tmp/boardlab-openocd.log"                              // 可选
}
```

- 不写 `shellOn`：gdb 就在板卡主机上，`target remote 127.0.0.1:3340`。
- 写了 `shellOn`：gdb 在构建服务器上，用 remote pipe 经 ssh 的 `-W`（`ssh -W 127.0.0.1:3340 <板卡主机>`）拿探针的 RSP。`relay` 里 `{port}` 会替换成 gdb 端口。
- 进了 gdb 以后照常用 `file <vmlinux>`、`directory <源码>`；`boardlab jtag send` 发的就是同一会话里的命令。

## 重开调试

板子复位之后有两层麻烦：旧的 gdb 已经和目标断开，而 OpenOCD 自己也不再把目标认成可调试状态（它会一直停在 `not examined`）。「重开调试」把两层都处理——先停掉监听调试端口的 OpenOCD 进程、按配置的命令重新起一个，再开一个新的 gdb 连上。只配了 gdb 没配 `openocd` 时，它只重开 gdb，并明确告诉你 OpenOCD 没动。

页面上 gdb 一旦和目标断开，调试器会标成「已断开」，那个按钮就变成显眼的主操作。
