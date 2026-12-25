# JTAG 调试器

有的板子上面插着一根 JTAG 探针（例如 J-Link），板卡主机上跑着 OpenOCD。这块模块把它当成一个**可移动的调试资源**，而不是某块板子的固定部件：探针接在哪台主机、此刻绑在哪块板子上是两件事，所以它可以从一块板「拔下」再「接上」另一块。

人和 agent 用的是**同一个 gdb 会话**——OpenOCD 只给一个 gdb 客户端连，第二个会被拒。页面上的 Shell 和 `boardlab jtag send` 发的命令进的是同一条会话，所以你能看着 agent 在 gdb 里做什么，也能随时接一句。

## robust 流程（feedback #126 现场验证）

JTAG 的可靠不靠自动重试更多次，而在这几条：

1. **先上电、后接 JTAG**：先给板子上电、等串口进入目标阶段（BROM 的 `ROM: usb download handler` 或 Linux shell），再启动/重启 OpenOCD。反过来（板子电源不稳或复位中）会出现 `abstractcs=0x2001002` busy、`dmstatus=0x0`、`dtmcs.version changed`、`LIBUSB_ERROR_NO_DEVICE`。
2. **配置和日志放持久目录**：不要用 `/tmp`（会被清掉）；用 `openocdConfig` 由模块生成到 `~/.local/state/boardlab/jtag/<id>.cfg` 就更不依赖人工拷贝。
3. **单核板用 `cores: "1x1"`**：只建 `k3.x100.0` 一个 target，避免 15 个 `unavailable` 刷屏。
4. **出现通信异常立即停**（examination failed、DM busy、E0E、dmstatus/dtcmcs 异常、`LIBUSB_ERROR_NO_DEVICE`、sbbusy/5s 超时）：**不要**再 retry / halt / resume / interrupt；模块会快速失败并返回「请断电重上电」的建议。操作者断电重上电（必要时重插 JTAG），从第 1 步重来。配置错误（`Can't find …cfg`）是例外：改配置即可，不需要断电。
5. **gdb 默认走 sysbus + 物理地址**：启动参数自动加 `monitor riscv virt2phys_mode off` 和 `monitor riscv set_mem_access sysbus`，外设寄存器（如 `0xd428285c`）/BROM 的读写不经 program buffer，不会把 DM 卡 busy。
6. **严格单次操作**：大范围 dump 按区间分段、读前可调 `riscv set_command_timeout_sec`；一旦 OpenOCD 日志出现 `Timed out` / `Failed` / `Error` 就停，kill OpenOCD 并请求断电重来。gdb 连接时读 `0x0–0x62` 附近的半字会报 `unsupported access size`，这是良性噪声，不影响 32 位读写。
7. **不要用 systemd 自启 OpenOCD**：由 boardlab 自己负责 bringup（`jtag reset`）。

本模块已按这套流程调整：`jtag reset` 先清掉旧 gdb/tmux（`tmux -L boardlab-jtag kill-server` + `/proc` 按 PID 清理残留 gdb，确认 GDB 端口无 client），再按端口 owner PID 停 OpenOCD，启动新的 OpenOCD 并等 `targets` 有 halted/running；日志里出现上面的通信异常就**立刻**失败并给出「请断电重上电」，不再循环重启。页面和 `boardlab jtag list/regs/reset` 都会显示 `lostReason` 与处理建议（`advice`）。

## 快速上手

```sh
boardlab jtag list                        # 有哪些调试器、接在哪块板、谁标的、gdb 在不在跑
boardlab jtag attach k3-75 Desktop-C-MID  # 标记接上：探针此刻在这个板上（不占板子的锁）
boardlab jtag send k3-75 'p/x $pc'        # 发一句 gdb 命令，返回它打印的内容
boardlab jtag interrupt k3-75             # 等于在 gdb 里按 Ctrl-C，打断卡住的 continue
boardlab jtag regs k3-75                  # 目标和寄存器（走 OpenOCD 的 TCL，不占用 gdb）
boardlab jtag reset k3-75                 # 重开调试：板子复位后旧的 gdb/OpenOCD 都连不上，这里一起重开（不用拿锁）
boardlab jtag detach k3-75                # 拔下：结束 gdb/tmux，停掉它端口上的 OpenOCD，等端口释放并报告清理结果
```

在任意一块板子的详情页（Modern 前端）上，串口的左下角有一个插头的悬浮按钮，点开就是这个调试器的管理窗口：「管理」里标记接上/拔下，接上后多一个「Shell」标签，就是一个完整的 gdb；「管理」里还有一个折叠着的 **OpenOCD 日志**。窗口可以拖动、拉大；标题栏上只有一个 ×，关掉它窗口就消失（Shell 的连接不断，点插头再开就回来了），位置记在这个浏览器里。离开板子详情页，插头和窗口一起收起。重开调试时窗口会被一层进度遮罩盖住，期间不能往里打字。

## 状态、场景与验证（feedback #128/#129）

`boardlab jtag status <debugger>` 一次给出：当前场景/模式、实际生效的 gdb 与 OpenOCD 设置（`gdbVirt2Phys`、`gdbMemAccess`、OpenOCD 实际 argv 里的 `-c set VAR VALUE` / `riscv set_command_timeout_sec`、`CLUSTERS`/`CLUSTERx_COREIDS`、`-f` 配置文件、日志路径）、目标状态、gdb 是否在线，以及从 OpenOCD 日志尾部和快照得出的诊断摘要；窗口里「当前模式与 OpenOCD 实际设置」用同样的数据。

```sh
boardlab jtag status k3-75                   # 模式、实际 OpenOCD 设置、目标、gdb、诊断摘要（--json 给结构化答案）
boardlab jtag settings k3-75                 # 同上（页面/脚本用）
boardlab jtag attach k3-75 board-1 --mode linux-virtual --topology 4x4 --virt2phys sw --mem-access none --timeout 10 --cfg /opt/jtag/run/k3.cfg --log /var/log/openocd-k3.log
boardlab jtag attach k3-75 board-1 --profile k3-brom-1x1 --running   # 套内置 profile，连上后让目标继续运行
boardlab jtag verify k3-75                   # 验证探针：TCL 读 targets/PC + OpenOCD 日志无错误
```

选项含义（`attach` / `reset` 都接受，默认与之前行为一致）：

| 选项 | 作用 |
| --- | --- |
| `--mode <scenario>` | `physical`（物理/MMIO）、`linux-virtual`、`firmware`；决定 `virt2phys` 与 `set_mem_access` 的默认值 |
| `--topology <NxM\|custom>`、`--clusters`、`--coreids` | 显式注入 `CLUSTERS` / `CLUSTERx_COREIDS`；`--cores` 是 `--topology` 的别名 |
| `--virt2phys <off\|on\|sw\|hw\|none>` | gdb 启动时的 `monitor riscv virt2phys_mode <值>` |
| `--mem-access <sysbus\|progbuf\|abstract\|none>` | gdb 启动时的 `monitor riscv set_mem_access <值>` |
| `--timeout <秒>` | `riscv set_command_timeout_sec`（gdb monitor 与 OpenOCD 启动参数都带上），默认 5 |
| `--cfg <path>` / `--log <path>` | 覆盖该调试器的 `-f` 配置与 OpenOCD 日志路径 |

三种场景（`jtag-debugger/profiles.ts` 的 `SCENARIOS`）：

| 场景 | virt2phys | mem_access | 适用 |
| --- | --- | --- | --- |
| `physical` | `off` | `sysbus` | 外设寄存器 / MMIO / BROM 物理地址读写 |
| `linux-virtual` | `sw`（可显式改 `hw`） | 不强制（OpenOCD 默认，`none`） | Linux 内核虚拟地址调试（页表遍历） |
| `firmware` | `off` | `sysbus` | BROM / U-Boot / 固件启动阶段 |

切换场景/设置（页面上的「切换设置并验证」、`POST /api/jtag/settings`、或 `attach --mode …`）后会**探针验证**（`verifyProbe`）：TCL 读一次 `targets` 与 `reg pc`，并检查 OpenOCD 日志没有记错误（良性 `unsupported access size` 噪声会被过滤）。失败时返回日志尾部、诊断分类与处理建议，而不是只说保存成功。

`riscv set_command_timeout_sec` 的自动放宽（`jtag-debugger/openocd.ts`）：宿主可配置默认值；bringup 时日志出现 DMI 超时（`Timed out after Ns` / `DMI`）或等待 examination 超时且没有致命错误时，模块把超时自动放宽到 `relaxToSec`（默认 30s，或配置值的两倍取大）并**重试一次**，结果里报告 `relaxedTimeoutSec`。DM busy / LIBUSB / dmstatus 这类致命错误不会重试。页面/CLI 用 `--timeout N` 可显式指定。

### 页面里的 attach 向导与当前模式

「管理」窗口对未接上的调试器给出**向导**（一个分步表单）：选板子 → 拓扑（1x1/2x2/4x4/自定义）→ 场景 → 确认 `-f` 配置与日志路径 → 确认上电状态（已上电到目标阶段 / 需要先断电重上电）→ 接上并重开 OpenOCD+gdb，验证 examination 与 gdb 连接；默认勾选"连上后让目标继续运行"。失败时窗口显示日志片段，并给出恢复按钮（见下）。已接上的调试器展开「当前模式与 OpenOCD 实际设置」可看当前场景/实际 OpenOCD argv，并可在此切换（切换后同样跑 verified 探针）。

### profile 保存/加载

内置 profile：`k3-brom-1x1`（1x1 + firmware，timeout 5）、`k3-linux-virtual`（4x4 + linux-virtual，timeout 10）、`physical-mmio`（physical，拓扑沿用主机）。页面的「场景 profile（保存 / 加载）」把当前设置存成命名 profile，或一键加载（触发重开 + 验证；`--verify`）。CLI：

```sh
boardlab jtag profiles list
boardlab jtag profiles save my-k3 --mode firmware --topology 1x1 --timeout 8 --cfg /opt/jtag/run/k3.cfg
boardlab jtag profiles delete my-k3
```

### 恢复按钮

失败/掉线时窗口提供三个恢复入口（`GET /api/jtag/status` 的 `recovery` 与页面的折叠区）：**重开 OpenOCD + gdb**（`POST /api/jtag/attach/verify` 带 `verify: true`）、**我已断电重上电**（先人工断电重上电、确认串口到目标阶段后再重开并验证）、**detach 清理**（结束 gdb/tmux、停 OpenOCD、等端口释放并报告清理结果）。都在返回前验证，不靠"进程起来了"就报成功。

### 日志打开 / 下载

页面「日志下载」和 `boardlab jtag logs` 可以打开/下载 OpenOCD 与 gdb 的日志（`GET /api/jtag/logs?debugger=<id>&kind=openocd|gdb&format=txt|zip`）：txt 为纯文本尾部/全文，zip 为最小 store-only 压缩包（无新依赖）。

### 分段 dump 与命名快照

```sh
boardlab jtag dump k3-75 0xd428285c 256 --segment 256 --width 4 --name gpio-before
boardlab jtag snapshots k3-75
boardlab jtag snapshots save k3-75 before-reset
boardlab jtag snapshots export k3-75 gpio-before --format zip --out gpio.zip
boardlab jtag snapshots compare k3-75 gpio-before gpio-after
boardlab jtag snapshots delete k3-75 gpio-before
```

- **分段读取**：`dump` 按 `--segment` 字节一段（默认 256，最大 64 KiB 总量）执行 `x/<n>wx`；遇到真实错误立即停止并保留已读段（`stoppedAt`/`error`），不会继续读坏后面的区间。良性噪声（`unsupported access size`）在解析时被过滤并计数（`filteredBenign`）。目标在运行时先 halt，读完在 `finally` 里恢复运行。
- **命名快照**：`dump --name` 或 `snapshots save` 把结果存进 boardd 数据库的 `jtag_snapshots`（`Registers`/`dump`），按名字列出、导出（txt / zip）、对比（地址+值差异）和删除。
- **快照/导出/对比** 的接口：`GET/POST /api/jtag/snapshots`、`GET /api/jtag/snapshots/export`、`GET /api/jtag/snapshots/compare`、`POST /api/jtag/snapshots/delete`。

## 目标被 halt：先 `continue` 再串口/启动（feedback #132/#134）

attach / reset（以及 gdb 的 `target remote`）之后目标停在 **halted**，这是预期行为；但此后如果直接刷机、走 fastboot 或看串口，板子不跑，常表现为 `Write to device failed (Protocol error)` / 启动没有输出。这时先让目标真正跑起来：

```sh
boardlab jtag continue k3-75      # 别名：boardlab jtag resume k3-75
```

`continue` 会把 `continue` 发进同一个 tmux gdb 会话，然后用 TCL 读 `targets` 验证所有可用目标确实处于 `running`；没跑起来就返回 `ok: false`、当前目标状态、OpenOCD 日志尾部和处理建议。`reset --running` 或页面 attach 向导默认的"连上后让目标继续运行"会在重开后自动做这一步。页面在目标处于 halted 时会在调试器卡片显示提示和「继续运行」按钮。模块侧的提示（`HALTED_HINT` / `status.advice`）会提示这一点；核心的 pre-boot 检查目前没有专门的 jtag 钩子，这一提示仅在 jtag-debugger 的页面/CLI 输出里（若需要接入核心 pre-boot 流程需要 boardlab 核心配合）。

## 错误速查（feedback #129）

OpenOCD / gdb 日志里的常见模式 → 含义 → 现场怎么办（`jtag-debugger/diagnose.ts` 的 `ERROR_SHEET`；`boardlab jtag errors` 打印同一张表，页面诊断也按它分类）：

| 日志模式 | 含义 | 建议 |
| --- | --- | --- |
| `Can't find …cfg` / `invalid command name` / `syntax error` | 配置缺失或语法错 | 修正 `-f` 配置（放持久目录或 `openocdConfig`）后重开；不需要断电 |
| `LIBUSB_ERROR_NO_DEVICE` / `Failed to send data to device` / `tap-disabled` | 探针掉线或复位中 | 重新插紧探针并给板子上电，等串口到目标阶段后重开；必要时断电重上电 |
| `Unexpected read/write of s1` / `progbuf=failed` | 内存访问走了 program buffer | 改用物理地址 + sysbus（`physical`/`firmware` 场景默认）；卡住时断电重上电 |
| `abstractcs=0x…` / `waiting for busy to go low` / `riscv_reg_get` / `E0E` | Debug Module 卡在 busy | 停止重试/halt/resume/大范围 dump；断电重上电；之后用 sysbus+virt2phys off |
| `no more connections allowed` | gdb 端口被残留 gdb 占用 | `jtag reset` 或 `detach` 后再 `attach`；仍失败再断电重上电 |
| `dmstatus=0x0` / `dtmcs.version changed` / `Could not read dtmcontrol` | DM/JTAG 状态异常（上电时序） | 先上电、等串口到目标阶段再启动 OpenOCD；必要时断电重上电 |
| `Examination failed` / `not examined` / `Polling failed, trying to reexamine` | 目标没通过 examination | 上电后重开 OpenOCD；单核板用 `cores: "1x1"` 或 `--topology 1x1` |
| `Timed out after Ns` / `DMI` / `sbbusy` | 访问超时（慢 DM 或外设页） | 停止这次操作；调大 `--timeout` 或让模块自动放宽一次；仍失败则断电重上电 |
| `unsupported access size` | gdb 连接时读 0x0–0x62 半字的良性噪声 | 忽略（解析时已过滤） |
| `Remote communication error` / `Target disconnected` / `Remote connection closed` | gdb 与目标断开 | 点「重开调试」/ `jtag reset` |

`boardlab jtag errors [pattern]` 可按关键字过滤打印这张表。

## 锁与安全

- attach/detach 只是记下物理接线，**不拿锁**。当你点 attach 的时候，探针在物理上已经接好了，这是个事实。
- **人**在页面上操作调试器直接生效，不检查板子锁：探针是夹具，接上一块板本来就要把这块板停下来看（attach 时通常会打断当前系统），站在台子前的人就是要做这件事。
- **agent** 用 `boardlab jtag send/interrupt` 驱动时会停核、改 PC、下断点、继续跑，动到板子的运行状态：先 `boardlab lock <板子>`，用完 `unlock`，别在别人用这块板子时动它。boardd 检查这把锁，不是持有人就拒绝并说是谁在用。只看 Shell 输出不用锁。
- `jtag reset`（重开调试、重启 OpenOCD）**不需要锁**：那是重新插一次探针，不是驱动板子。
- `detach` 会结束那个 gdb 并清理整条链（见下）：人可以直接拔；agent 只有在自己标的、或拿着这块板子的锁时才能拔别人的。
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
  "openocdConfig": "source /opt/jtag/run/spacemit-k3.cfg\ninit\n",       // 可选：由模块写到持久路径并作为 -f（命令里没写 -f 时）
  "openocdLog": "/var/log/openocd-k3.log",                               // 可选：默认 ~/.local/state/boardlab/openocd.log
  "cores": "1x1",                                                        // 可选：单核板，见下
  "openocdSets": { "CLUSTERS": "{0}", "CLUSTER0_COREIDS": "{0}" },       // 可选：直接给 OpenOCD 配置设 TCL 变量
  "gdbVirt2Phys": "off",                                                 // 可选：默认 off（关 virt2phys）；none 跳过
  "gdbMemAccess": "sysbus",                                              // 可选：默认 sysbus；progbuf/abstract/none
  "extraPorts": ["127.0.0.1:16664", "127.0.0.1:3341"]                     // 可选：该调试器的隔离端口实例（detach 一并清理）
}
```

### 持久路径和配置检查

OpenOCD 的 `-f` 配置和 `openocdLog` **不要放在 `/tmp`**：主机清理 `/tmp` 后 OpenOCD 会立刻退出（日志里只有 `Can't find …cfg`）。建议把配置放 `/opt/jtag/run/`、日志放 `/var/log/` 或 state 目录；模块在加载设置时会对 `/tmp` 下的配置/日志给出警告（不会擅自改你的文件）。

重开 OpenOCD 前，模块会先在板卡主机上检查 `openocd` 命令里每个 `-f` 指向的文件是否存在、可读；缺失时直接报「配置缺失：<路径>」，并把 OpenOCD 日志尾部的原因（例如 `Can't find …cfg`）带回页面/CLI，而不是等超时。

### 生成的配置（`openocdConfig`）

不想人工维护 cfg 时，把内容写进 hosts 项的 `openocdConfig`：每次启动 OpenOCD 前模块把它写到 `openocdConfigPath`（默认 `~/.local/state/boardlab/jtag/<id>.cfg`，持久目录，原子写入），并当 `openocd` 命令里没有 `-f` 时自动追加 `-f <该路径>`。`cores` / `openocdSets` 仍以 `-c 'set …'` 注入在 `-f` 之前。若 `openocd` 命令里已经有 `-f`，`openocdConfig` 不会被使用（加载设置时会警告）。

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
- 页面/快照检测到多个目标未识别（`unavailable` / `unknown`，至少 2 个）时会提示改用 `cores: "1x1"`。
- 不写 `cores` 时命令行和以前完全一样（向后兼容）。

- 不写 `shellOn`：gdb 就在板卡主机上，`target remote 127.0.0.1:3340`。
- 写了 `shellOn`：gdb 在构建服务器上，用 remote pipe 经 ssh 的 `-W`（`ssh -W 127.0.0.1:3340 <板卡主机>`）拿探针的 RSP。`relay` 里 `{port}` 会替换成 gdb 端口。
- 进了 gdb 以后照常用 `file <vmlinux>`、`directory <源码>`；`boardlab jtag send` 发的就是同一会话里的命令。

## 拔下（detach）会清理整条链（feedback #127）

`boardlab jtag detach <debugger>` / 页面「拔下」不再只是删记录、停 gdb，而是把该调试器占用的东西全部释放，并**如实报告**结果（接口返回 `{ detached, cleanup: { ok, killed, stopped, occupied, clients, failures } }`，记录 `jtag-detach`、CLI 和页面都带上它）：

1. **gdb / tmux / ssh relay**：先结束这个调试器的 tmux 会话（`tmux -L boardlab-jtag`），再在 shell 主机（`shellOn`，没配就是板卡主机）和板卡主机上按 `/proc/<pid>/cmdline` 找残留的 gdb（gdb 二进制 + argv 里带该调试器的 GDB 端口）和它的 ssh relay（`-W 127.0.0.1:<端口>` / 配置的 `relay` 命令），TERM 后 KILL；不会用会误伤调用者或别的调试器的 `pkill -f` 模式。最后关闭该主机的 ssh control master。
2. **OpenOCD**：按 `hosts[].tcl` / `hosts[].gdb` / `extraPorts` 的监听 owner PID（`ss -ltnp`）和命令行里带该主机 `openocd` 二进制 / 配置的 OpenOCD 进程清理——**包括用户在主机上手工起的同一 OpenOCD**（例如隔离端口的 `k3-sleep.cfg` 第二实例）。TERM 后端口仍被占才 KILL，并等待端口与 GDB 端口上的客户端都清空；超时则把残留端口 + PID 报出来。
3. **保守**：端口上不是 OpenOCD 的未知进程不会被杀，只在 `failures` 里报告；`reset` 遇到端口上跑着**另一份配置**的 OpenOCD（比如手工的隔离实例）时也不杀它，直接报「配置不符」让人确认。
4. **临时状态**：attachments 记录、gdb screen/`shells`、snapshot 缓存、停止状态（`stopped`）、重连预算、ssh control master 都清掉；即使调试器本来就没接在板子上，`detach` 也会清理残留的 OpenOCD/gdb。拔下后再次 `attach` 从干净状态开始。
5. `jtag reset`（重开）走同一套清理规则：先释放旧 gdb/relay 和属于本调试器的 OpenOCD，再重新 bring-up。

## 重开调试（验证过的端到端 bringup）

板子复位之后有两层麻烦：旧的 gdb 已经和目标断开，而 OpenOCD 自己也不再把目标认成可调试状态（它会一直停在 `not examined`）。「重开调试」（`boardlab jtag reset <debugger>`）不是“把进程重启一下”就报成功，而是**每一步都验证**：

0. **暂停 TCL 轮询**：reset 期间该主机的周期快照暂停，只返回 `tclPaused` 的上次状态，不往 OpenOCD 发 `targets`/`reg`（避免在 OpenOCD 启动/未 examine 时把它搅坏，或触发 `riscv_reg_get` 断言）。有 gdb 会话（屏幕或 tmux 会话里的 gdb）开着时，周期/后台快照也只读 `targets`，不发 `halt`/`reg`/`resume`。
1. **停旧 gdb/tmux**：结束那个 debugger 的 tmux 会话并 `tmux -L boardlab-jtag kill-server`，清理残留 gdb 进程（`/proc` 按 argv[0]+GDB 端口找 PID，不用会匹配调用者的 `pkill -f`），并确认 GDB 端口上没有 client（有就再清；仍不行报 `gdb-client`）。
2. **停旧 OpenOCD**：从 TCL/GDB 端口找 owner PID（`ss -ltnp`，外加上次启动记下的 `.pid`），先 TERM，停不掉再 KILL；**确认端口确实释放**才算停掉；停不掉会明确报错而不是硬起新的。
3. **启动 OpenOCD**：先检查 `-f` 配置存在（配了 `openocdConfig` 时先写到持久路径）；`nohup setsid` 脱离 ssh 会话后台启动，日志重定向到持久日志文件，并把自身 PID 写进 `<log>.pid`。
4. **验证 examination（快速失败）**：轮询 TCL 的 `targets`，直到至少有一个目标处于 `halted`/`running`/`debug`（不是 `unknown` / `examination failed`）。**不再**对 `unknown` 目标发 `riscv examine` / `halt` / `resume` 重试，也不再循环重启 OpenOCD：日志里一旦出现通信/DM 异常（`not examined`、`Examination failed`、`abstractcs` busy、`dmstatus=0x0`、`dtmcs`/`dtmcontrol`、`LIBUSB_ERROR_NO_DEVICE`、`sbbusy`/5s 超时、`E0E`），立即返回 `ok: false`、`stage: 'examine'`、`needsPowerCycle: true`、`advice`（「请断电重上电…」）和日志尾部；配置错误（`Can't find …cfg`）报 `stage: 'config'`。只有还没报错的慢启动会等到超时。OpenOCD 启动后立刻退出也会立刻报出原因。
5. **启动新 gdb 并验证连接**：等待 tmux 里的 gdb 输出 `Remote debugging using` 且回到 `(gdb)` prompt（期间没有 `Target disconnected`），才算连上；屏幕出现 `no more connections allowed` / `Remote communication error` / `E0E` 时立即失败并说明原因；超时会说明屏幕最后几行。只配了 `openocd` 以外没配 `openocd` 时，只做 gdb 这一步并明确说明 OpenOCD 没动。
6. **刷新状态**：清掉该主机的 snapshot 缓存并重新读真实状态（只有目标表、不读寄存器）；只有 OpenOCD 通过 examination **且** gdb 连上才返回 `ok: true` 并报告「OpenOCD 与 gdb 都已重开」。任一步失败返回 `ok: false` 与原因（`stage` 指明卡在哪步）、`advice`、日志尾部，页面/CLI 显示。
7. **串行化**：同一个 debugger 同时在跑的 reset 共享一次执行，页面点两次或页面 + CLI 同时 reset 等的是同一个结果。
8. **gdb 初始化**：新 gdb 在 `target remote` 之后自动执行 `monitor riscv virt2phys_mode off` 和 `monitor riscv set_mem_access sysbus`（host 可用 `gdbVirt2Phys` / `gdbMemAccess` 改或设为 `none`）。外设寄存器用 `set {unsigned int}0xd428285c = 0` 前不要再手动调 progbuf。

## 状态检测：什么时候算「已断开」

- gdb 屏幕出现 `Remote communication error` / `Remote connection closed` / `Target disconnected` → 该 debugger 标 `lost`，直到看到新的 `Remote debugging using`。`boardlab jtag send` 的输出里出现 DM busy / `E0E` / `Failed to read memory` / `no more connections allowed` 同样标 `lost` 并带处理建议（不会自动重发该命令）。
- OpenOCD 日志出现 `Examination failed` / `not examined` / `Could not read dtmcontrol` / `Polling failed, trying to reexamine` / `abstractcs` busy / `dmstatus=0x0` / `dtmcs` / `LIBUSB_ERROR_NO_DEVICE` / `E0E`，或 TCL 的 `targets` 全部是 `unknown` 等不可用状态 → 快照 `examined: false`，`/api/jtag/debuggers` 也把 gdb 标 `lost` 并附上 OpenOCD 的原因（`lostReason`）、错误分类（`diagnosis`）和处理建议（`advice`，通信类错误为「请断电重上电…」）；之后日志出现 `Examination succeed` 会清除。
- 快照不再向未 examine 的目标发 `halt` / `reg`（只对 halted/running/debug 目标读寄存器），避免 `not examined` 刷屏和 `riscv_reg_get` 断言。
- 调试会话占用期间（有 gdb 屏打开，或在 shell 主机上存在该调试器的 gdb tmux 会话——attach / `jtag reset` / `jtag send` 都会建会话，即使没有页面打开 Shell 标签）：周期/后台快照只读目标表、不发 `halt`/`reg`/`resume`；`jtag reset` 重启 OpenOCD 的整个临界期暂停该主机的 TCL 轮询（页面/接口看到 `tclPaused`）。显式 `GET /api/jtag/snapshot` / `boardlab jtag regs` 在没有页面屏时仍会读寄存器（调试中要看当前寄存器）；不想让任何快照碰到你的调试，可以给 hosts 再配一个隔离端口的调试器项（例如 TCL `127.0.0.1:16664`、GDB `127.0.0.1:3341`，OpenOCD 第二个实例用这些端口），在调试会话里用它。
- 快照接口（`/api/jtag/snapshot`）和状态 watch 每次都走 TCL，不返回旧缓存；`/api/jtag/debuggers` 在异常时也会重读而不是拿缓存里的 `running`。
- 页面上：`lost` / 未通过 examination 时标题栏和调试器卡片的主按钮变为「已断开 · 重开」/「目标未识别 · 重开」，并显示原因；gdb 停在 lost（含自动重连次数用完）时「重开调试」会把旧 gdb 彻底 kill 后重建（不会复用卡死的会话），清除停止状态后等待中的 Shell 会自动接上新屏幕。

OpenOCD 重开或 GDB 端口重连后，**已有的原地 tmux gdb 会话不会自动重新 `target remote`**：reset 会杀掉旧 tmux/gdb 并**重建一个新 gdb**（不是重连旧会话）；想再来一次就点「重开调试」或 `boardlab jtag reset`，它会彻底替换旧会话。

## 掉线 / 异常时不会死循环刷屏（feedback #124/#127）

掉线、OpenOCD 挂掉、目标断开或 ssh 断了时，模块**不会**在 tmux tab 或页面的 Shell 里无限重连/循环输出：

- **有限次退避重连**：gdb 屏幕（页面 Shell 的 SSE 流 ssh attach）掉了但没报致命错误时，自动重连最多 `attempts` 次（默认 **3** 次），间隔指数退避 `baseMs` 起（默认 500ms → 1000ms → 2000ms，封顶 5s）。预算是**每台调试器共享**的，多个页面不会叠加成更多次；屏幕稳定在线 `stableMs`（默认 30s）后预算清零。可在 boardd.json 的 `modules.jtag-debugger.reconnect` 里改：`{ "attempts": 3, "baseMs": 500, "stableMs": 30000 }`（`attempts: 0` 表示从不自动重连）。
- **每次状态只说一次**：掉线提示（`…，正在重连（第 N/3 次）…`）每一步只输出一行、同一句不重复；没有按次刷屏的文本。模块**不再**在 ssh 退出的回调里自己重开 tmux 会话（以前会和流的重连叠加，变成反复 `new-session` / 反复 attach）；tmux 会话只在缺失时建一次。
- **预算用完就停**：重连次数用完（或连 ssh/tmux 会话都起不来）后，该调试器被标为 `lost`（`lostReason` 说明“连续断开 N 次，已停止自动重连”，`advice` 提示检查探针/OpenOCD/板子电源后点「重开调试」）。页面上的 Shell 流**不再发 `closed`**（核心 terminal 每收到一次 `closed` 就会写一行 `[…，重新打开…]` 并重连，正是无限刷屏的来源），而是输出**一行**状态后保持打开但静默（只发 ping），等「重开调试」/`boardlab jtag reset` 清除停止后自动接上新屏幕。此时 `/api/jtag/debuggers` 的 `gdb` 为 `lost`，`jtag send`/输入会被拒绝并带原因，任何后台路径（`ensureSession`、`pick`、`watch`、`command`）都不会再自动建会话。
- **致命错误立即停，不重试**：gdb 屏幕或 OpenOCD 日志出现 DM busy / `abstractcs` / `E0E` / `dmstatus=0x0` / `dtmcs` / `dtmcontrol` / `LIBUSB_ERROR_NO_DEVICE` / `Target disconnected` / `not examined` / `Examination failed` 等（见 `diagnose.ts`），立刻标 `lost` 并带上「请断电重上电…」建议，**0 次重连**，不再自动重开 tmux/gdb。日志里的新行才参与判断：重新接上后旧回滚里的错误不会把好的会话再标死。
- **reset 失败也停**：`jtag reset` 的 bring-up 若因通信异常或配置错误失败，同样保持 `lost` 状态与建议（配置错误改完配置再 reset）；成功后清除停止、清零预算。
- **恢复方式**：修好探针/电源/配置后点页面「重开调试」或 `boardlab jtag reset <debugger>`；或 `boardlab jtag detach` 拔下再 `attach` 也会清除停止状态。**不需要**（也不应该）靠反复 retry/halt/resume。

## 外设寄存器 / BROM 与大范围 dump

- 默认 gdb 启动命令已包含：
  ```
  monitor riscv virt2phys_mode off
  monitor riscv set_mem_access sysbus
  ```
  32 位 MMIO 写入（`set {unsigned int}0xd428285c = 0`）走 DM 的 system bus master，不经 program buffer，不会把 DM 卡 busy。需要旧行为（内核调试看虚拟地址 / progbuf）时在 hosts 项写 `"gdbVirt2Phys": "on"`（或 `"none"` 跳过）与 `"gdbMemAccess": "progbuf"`（或 `"abstract"` / `"none"`）。
- 一旦看到 DM busy / `E0E` / `Failed to read memory`，**不要再重试**：`boardlab jtag reset` 会清掉旧 gdb/tmux/OpenOCD；若日志里是 DM/JTAG 状态异常，按建议断电重上电。
- 大范围 dump：sysbus 读某些外设页（如 `0xd4283000` 起）会 `Timed out after 5s waiting for sbbusy to go low`，每 4 字节卡 5s。按区间分段、每段单独连一次 gdb + 超时守卫，读前可 `monitor riscv set_command_timeout_sec <秒>` 调大；任何 `Timed out` / `Failed` / `Error` 就停并按上面的规则重来。
- 已知良性噪声：gdb 连接时会读 `0x0–0x62` 附近的半字，sysbus 报 `unsupported access size`，不影响 32 位读写。
