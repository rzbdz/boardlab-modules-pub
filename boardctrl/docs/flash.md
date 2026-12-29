# 刷机与调试开洞（flash / boot）

这页讲清 boardlab 的 `flash`/`boot` 在板卡主机（boardctrl）上怎么执行、刷机工具是什么、在哪能插手、日志和时间戳在哪，
以及几个典型调试示例。它由 `boardctrl` 模块提供：`boardlab docs boardctrl/flash` 随时可读；通用的调试命令（`--dry-run`、
`history --verbose --timestamps`、`log --timestamps`）见 `boardlab help flash`、`boardlab help boot`、`boardlab help history`。

## 机制：从下载模式到写进存储

一次 `boardlab boot <板> --sdk <SDK>` 或 `boardlab flash <板> --sdk <SDK>` 由板卡主机执行 SDK 配方里的步骤
（`sdk/instances/<id>.yaml` 的 `boot.load` / `boot.download`；步骤的完整列表见 `boardlab docs boardctrl/sdk-instances`）。
典型的内存启动（load）顺序是：

1. `enter-fdl`：主机按板子的复位/FDL 线把板子复位进 SoC 的 boot ROM 下载模式，等 SoC 资料（`boardlab docs boardctrl/soc-profiles`）
   写的下载模式串口输出和 fastboot 设备出现。下载口是板子登记里的 USB 路径，如 `usb:2-1.3`。
2. `stage artifact=fsbl` + `continue`：主机用 fastboot 客户端对下载口执行 `fastboot -s usb:<总线>-<端口> stage <FSBL>`，
   再 `continue`，FSBL 在板子上跑起来，U-Boot SPL 自己起一个 fastboot gadget（产品名如 `Android Fastboot`）。
3. `wait serial=… fastboot=…`：等串口和 fastboot 产品名都匹配上，再对 SPL 的 fastboot 发 `oem speed:super-speed`
   （`oem` 步骤）。super-speed 必须问 SPL 的 fastboot：它记在寄存器里，U-Boot proper 起自己的 gadget 时读它、
   在 USB 3 那一半连接器上枚举；等 U-Boot 起好再问已经晚了。
4. `stage artifact=uboot-sbi`（或 `uboot-itb`）+ `continue` + `wait`：把 U-Boot（SDK 产物里的 itb）加载进去，等 U-Boot 自己的 fastboot 回话。
5. `stage artifact=kernel-fit` + `continue` 后等串口出现 shell/登录提示（`boot.load`）；刷机（`boot.download`）则在这一步
   调 `hook flash/<flasher>` 写存储，然后 `reset`/`boot-media` 冷启动并 `wait` 串口确认。

刷机（`boot.download`）有两种常见组织：

- **U-Boot fastboot 刷包**：配方自己 `stage` FSBL 和 NOR 的 U-Boot 并 `wait` 到 U-Boot fastboot，再 `hook flash/spacemit-pkg`
  或直接 `flash partition=<名字> artifact=<角色>`（单个分区）。`spacemit-pkg` 用主机上的 `fastboot` 客户端：读包里的
  `fastboot.yaml`（`stage`/`continue`/`oem`/`multi_flash`/`flash` 动作；`multi_flash` 列出的 `partition_<尺寸>.json` 布局，
  `format: mtd` 给 NOR、`format: gpt` 给块设备，布局里标 `hidden` 的是启动链自己的分区），先 `getvar mtd-size`/`blk-size`
  选匹配板子的布局，`fastboot flash mtd|gpt <布局json>` 写分区表，再逐个 `fastboot flash <分区> <镜像>`。
- **从 boot ROM 起厂商刷机工具**：配方 `enter-fdl` 后用 `hook flash/<flasher>` 把整包交给厂商工具（例如 `goflash`），
  工具按包里的 `fastboot.yaml` 自己从下载模式 `stage` FSBL/U-Boot、`continue`，再 `multi_flash` 写各分区。
  `goflash` 走 libusb，直接把 fastboot 的 USB 路径 `usb:2-1.3` 映射成 `-port 2,1,3`；默认在包要求时发
  `oem speed:super-speed`（主机/板子不要 USB 3 时传 `usb3: false`）；`--json` 的 info/progress/step/error 行进入运行日志。

### 用哪个 flasher、主机上要有什么

`flash` 选 flasher 的顺序（见 boardctrl 的 `hooks/README.md` 与 `docs/cli.md`）：

1. 命令的 `--flasher <名字>`；
2. 板子登记的 `flash.flasher` / `flash.fallback`；
3. 板子 SoC 资料里的 `flash.flasher`；
4. 主机配置 `providers.dut.flash.flasher`；
5. 都没有时 `spacemit-pkg`。

每个候选在下载包、复位板子之前先用 `check` 检查（flasher 可声明 `boardctrl-hook: check`，答 `{"ready": true}` 或
`{"ready": false, "reason", "hint"}`）；不 ready 的跳过并在日志里写原因。指定了 `--flasher` 就只用它，不会换成别的；
它没准备好会直接报错并列出这台主机上能用的 flasher。

主机上的东西：

- `spacemit-pkg` 要主机 PATH 上有 `fastboot`（`apt install fastboot` / android-sdk-platform-tools），它用
  `-s usb:<总线>-<端口>` 绑定到板子的下载口。下载口按板子登记里的 USB 路径找；板子以 SuperSpeed 重新枚举后会换到同一
  root hub 下 USB 3 的 peer 口，boardctrl 的 fastboot 提供者会跟过去（不用手工改路径）。
- `goflash` 由主机工具（模块市场的 `host-tools/host-tools.json` 按架构放一个二进制，装机或同步站点时按主机架构放到
  主机的 `<prefix>/tools`，boardctrld 的 unit 把它放在 PATH 最前并记在 `BOARDCTRL_TOOLS`；用 `deploy/deploy.sh` 部署的主机在
  `<INSTALL_DIR>/tools`）或站点 `socs/<soc>/soc.yaml` 的镜像 `goflash-<arch>` 提供，也接受主机 PATH 里已有的；
  缺了用 `boardlab site tools` 看、`boardlab site tools --fix` 从市场补装（校验 sha256）；
  它要 `libusb-1.0`，不需要 `fastboot` 命令。站点可自带自己的 flasher 钩子（比如厂商的 goflash），用
  `boardlab docs <模块>/<页>` 问的是引入这个钩子的模块（这里就是 boardctrl）的机制说明。
- 刷机包由主机自己取：本机文件、`http(s)` 链接（主机下载进 artifact 缓存，按 URL 缓存，带 ETag/Last-Modified 时每次条件请求；
  `--refresh` 强制重下）、`ssh://` 构建服务器路径；解压在一个临时目录里交给 flasher，刷完删掉。

## 能插手的地方（开洞）

下面这些都不改板子固件，只在 boardlab 层换输入、停一步或看过程：

| 想做什么 | 怎么做 |
| --- | --- |
| 先看一次启动/刷机会执行什么 | `boardlab boot <板> --sdk <SDK> --dry-run`、`boardlab flash <板> --sdk <SDK> --dry-run`（板卡主机不碰硬件，按配方列出步骤和命令） |
| 看包会写哪些分区、只刷几个 | `boardlab flash <板> <包> --plan`；`--partitions a,b`（只写这些；`spacemit-pkg` 支持，`goflash` 把其余镜像当作不写、但 fastboot.yaml 的 stage 和分区表仍会跑） |
| 换刷机工具 | `boardlab flash <板> <包> --flasher <名字>`（`--plan --json` 里看选中的是哪个；主机上的 flasher 名字见报错列出的列表） |
| 自己编的 FSBL / U-Boot / 内核内存启动 | `boardlab boot <板> <本机文件>...`（本机文件先传到板卡主机，再逐个 `stage`+`continue`，不写存储；`--no-reset` 不先复位；等下载口回来的时间由 boardd 的 `timing.boot`（`firstMs`/`laterMs`/`waitMs`）决定，见 `docs/cli.md` 的 `boot --files`） |
| 停在某个阶段，由主机侧手动发 fastboot | `boardlab boot <板> --sdk <SDK> --break <名字>`（配方 `variants` 里的停点，如只起 U-Boot 的变体），或 `--no-reset` 直接用板子当前的下载模式/fastboot gadget；然后在该板卡主机上手动发 `fastboot -s usb:<总线>-<端口> getvar <var>` / `stage` / `continue` / `download` / `flash <分区> <文件>`。goflash 则由它自己的 `-path <包目录> -port …` 驱动 |
| 复用已经在跑的 fastboot gadget | 用 `boardlab boot <板> <文件>... --no-reset`：板子已经停在下载/fastboot 等待态时，不先复位，直接对着已有的 gadget `stage`+`continue`。`boardlab flash <板> <包>` 没有 `--no-reset`：它会先让板子进下载模式，再用 flasher 跑；要只对现有 gadget 发命令，在板卡主机上手动用 `fastboot -s usb:<总线>-<端口> getvar/stage/continue/flash`，或走下面「停在某个阶段」的 `--break`。主机上的 `fastboot devices -l` 确认当前设备节点（`usb:<总线>-<端口>`）没变 |
| 只走单分区（自定义 itb 写到某个分区） | `boardlab flash <板> <包> --partitions <分区>`；或用 `boardlab boot <板> <自编 uboot.itb>` 停到 U-Boot 后手动 `fastboot -s usb:… flash <分区> <文件>` |
| 看到 flasher 的完整命令与时间 | `boardlab history <板> --kind flash --verbose --timestamps` / `--kind boot --verbose --timestamps`（每行带时间和工具名；flasher 自己的 `$ …` 命令行、进度、结果都在里面），与 `boardlab log <板> --timestamps` 的串口时间对齐 |
| 把工具输出写进自己的包装脚本 | 站点 `hooks/flash/<名字>` 按同一套 JSON 契约写自己的 flasher：stdin 一个请求对象，stdout 一行行进度（`{"progress": N}`）和最后一行 JSON 结果；`check`/`plan`/`only` 的能力声明见 boardctrl 的 `hooks/README.md`；`args` 由主机配置的 `modules.dut.flash.args` 展开 |

日志与时间戳在哪：

- 运行日志：boardd 的每次 `boot`/`flash` 是一个运行（run），全量命令、输出、时间、工具名用 `boardlab history <板> --kind flash --verbose --timestamps`
  （`--json` 有同样的数据；网页上运行日志的「详情」也显示每行时间和工具名）。
- 串口：`boardlab log <板> --timestamps` 每行带主机读到的绝对时间，和运行日志同一时钟对齐。板卡主机上的串口日志由
  serial-mux 保存（主机配置里的 `serial_log_dir`，默认 `~/.serial-mux/logs`）；`boardlab logs <板>` 也能按时间/行窗读。
- 板卡主机上的 job：`boardctrl job list` / `boardctrl job get <id>`（在 boardd 那台机器上由 boardctrl CLI 用），job 日志是 flasher 的原始输出。
- 主机缓存：刷机包和 SDK 产物在板卡主机的 artifact 缓存目录（主机配置 `modules.dut` 的缓存路径）；每台主机的缓存由 boardd 页面里主机行下的「主机缓存」看。

## 典型调试示例

**1. 抓一次刷机里 flasher 发了哪些命令、每步耗时多少**

```sh
boardlab history <板> --kind flash --verbose --timestamps   # 看 $ fastboot … / $ goflash … 每行的时间戳
boardlab log <板> --timestamps                              # 同一时间段串口每行的到达时间（看 SPL/U-Boot 何时应答）
boardlab flash <板> <包> --plan                             # 先看包会写哪些分区、哪个 flasher
```

要单看一个分区写了多久：先 `--plan` 确认分区名，再 `boardlab flash <板> <包> --partitions <分区>`，随后
`history <板> --kind flash --verbose --timestamps | tail` 看 `flash <分区>` 那几行的 `s`。

**2. 换自己编的 U-Boot 内存启动，再接主机 fastboot 客户端**

```sh
boardlab lock <板> --for "自编 U-Boot 验证"
boardlab boot <板> <本机 FSBL.bin> <本机 u-boot-opensbi.itb>     # 文件传到板卡主机，复位进下载模式后依次 stage+continue
boardlab log <板> --timestamps | tail -50                         # 看串口：U-Boot 起来、fastboot 就绪
# 板子已经在下载模式/fastboot 等待态时，可加 --no-reset 直接接着加载（不先复位）
# 在板卡主机上（或查到它的 USB 路径后）手动接主机 fastboot 客户端：
#   fastboot devices -l                        # 找到下载口，如 usb:2-1.3
#   fastboot -s usb:2-1.3 getvar version-bootloader
#   fastboot -s usb:2-1.3 flash <分区> <文件>   # 只写一个分区
boardlab history <板> --kind boot --verbose --timestamps          # 看 boardlab 自己 stage 了哪些文件、用了几秒
```

要 boardlab 自己把一个自编文件写进某个分区（而不是手动发 fastboot）：用 `boardlab flash <板> <包> --partitions <分区>`
（把自编文件放进刷机包，或替换包里同名镜像）；或者用 `boardlab boot <板> --sdk <SDK> --break <名字>` 停在 U-Boot 后，
在板卡主机上手动执行上面的 `fastboot -s usb:… flash <分区> <文件>`。

**3. 测 BROM → SPL → U-Boot 带 USB HID 外设刷机的耗时**

```sh
boardlab flash <板> <包> --flasher <工具> --dry-run            # 先看配方步骤（或 --plan 看布局）
boardlab flash <板> <包>                                        # 插着 HID 外设原样跑
boardlab history <板> --kind flash --verbose --timestamps      # 每步各在何时开始/结束：enter-fdl、stage、oem、flash
boardlab log <板> --timestamps | grep -nE "U-Boot|Fastboot|speed"   # 串口上 SPL/U-Boot 出现和 speed:super-speed 的时刻
```

把 `history` 里 `stage FSBL` → 串口出现 `U-Boot SPL` → `stage uboot` → `U-Boot 20…` 的时间一一对齐，就能看出慢在
下载口枚举、USB 2/3 切换（没发 `oem speed:super-speed` 或问错了对象）、HID 外设占用的轮询，还是写存储。
