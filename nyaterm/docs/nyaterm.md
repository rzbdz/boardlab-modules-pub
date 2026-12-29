# nyaterm 串口

[nyaterm](https://github.com/rzbdz/nyaterm) 是一个多终端管理程序。它打开 **串口** 面板、把本机串口共享出来后（`Serial Ports` → 共享串口），
这个模块把那台机器接入 boardlab：板子只有串口，控制台读和打字，连的就是 nyaterm 窗口里同一个人正在看的那个串口——一台设备只有 nyaterm 一个主人，
boardlab 和窗口是两个读者。

串口共享走的是 boardlab 为一个只有串口的实验室规定的那套 HTTP 接口（见 [docs/backends/console](https://github.com/rzbdz/better-boardlab/blob/main/docs/backends/console/README.md)），
外加 nyaterm 自己的 presence 扩展：远程读这个串口的人会说一声自己是谁、在不在打字，nyaterm 窗口那边就提示「boardlab: alice 正在输入」。

## 快速上手

```sh
boardlab market add pub git@github.com:rzbdz/boardlab-modules-pub.git
boardlab market show pub                  # 提供 nyaterm 模块
boardlab module install nyaterm           # 装进 boardd.json，重启 boardd 生效
```

然后在页面「设置 → nyaterm 串口」里添加一台桥（或者命令行 `boardlab lab add bench --kind nyaterm` 加一个），
点它的「设置」填：
#   url      http://10.0.91.21:57223     nyaterm 串口面板上显示的共享地址（默认端口 57223）
#   username alice                       你在 nyaterm 窗口上的名字
#   password <桥的令牌>                  面板里设的令牌；没设就留空

每台桥是这一节里的一行，不各占一个设置分节；再打开实验室。板子不手写：页面上每块实验室的「发现板子」里选 **登记一个共享的串口**，
从 nyaterm 共享出来的串口里挑一个、给它起个板名（型号和 SoC 可选），点「登记」。
也可以命令行：

```sh
boardlab lab methods bench                 # 看这个方法要填哪些字段
boardlab lab compose bench --method register --set port=COM17 --set name=bench-a
```

- 一个串口就是一块板子：登记过的板和还没登记的串口都按 `<实验室>/nyaterm/<串口名>` 排在一起（实验室那一段由核心按实例拼），在 nyaterm 里给串口改了名，槽位显示跟着变；板名仍由 boardlab 管。
- 桥上新共享、还没登记的串口也是**一块板子**，不是空槽位：它按串口名出现在列表里，能直接开控制台、能改名（`boardlab rename nyaterm-COM17 dut2`），不用先登记。想给它记型号或 SoC 时再从「发现板子」里登记。
- 拔插以后串口换了名字（`COM17` → `COM3`），板子还是原来那块：模块按 USB 身份认它，新名字自动记下。
- `username` 决定对方看到的名字：nyaterm 窗口上会写「boardlab: alice 正在输入／在看这个串口」。
- 板名改了，nyaterm 窗口上显示的别名跟着改；登记记录跟着模块存在 boardd 的状态目录里。
- 一台机器上可以开多个 nyaterm：每个实验室一份设置（`lab add <名字> --kind nyaterm`）。

## 关闭端口与移除板子

nyaterm 的串口面板里每个串口都标着「已共享」或「未共享」，可以单独点「关闭」，也可以「全部关闭」；再点「打开」就重新共享。
boardlab 这边看到的是**共享中的串口**：

- 在 nyaterm 里关闭一个串口：它不再是板子（nyaterm 那边还会把它的标签页关掉）；打开它，板子回来，原来登记的名字、型号、SoC 都还在。
- 在 boardlab 里移除一块板子（页面上「移除这块板子」、`boardlab boards remove <板名>`）：模块让 nyaterm 关掉这个串口（`PUT /v1/ports/<port>/share`），并忘掉这块板子的登记记录；nyaterm 窗口里那个串口变成「未共享」，标签页关掉。之后在「发现板子」里重新登记或点「打开」，它才会回来。
- 串口只是拔掉了（桥还列着这个串口，但列表里已经没有它）：板子留在列表里显示离线（`serialConnected: false`），插回来后自己恢复，不会被当成移除。
- 旧版 nyaterm 桥没有 `shared` 字段和共享开关接口：桥列出的每个串口都当共享；移除板子时模块在本地记一条忽略记录把它藏起来，重新登记即可恢复。升级到新版 nyaterm 后，以桥上的开/关为准。

## 板子能做什么

只有串口：`console` / `send` / `log`，和其余只读命令。**没有**复位、下载模式、刷机——这些命令会直说这块板子只接了串口，而不是假装做了。

看串口用 boardlab 的普通命令，也可以开串口监控盯着：

```sh
boardlab console bench-a                       # 打开控制台（要拿锁才能打字）
boardlab send bench-a 'reboot' --wait 'login:' # 发一行并等回显
boardlab watch console add aging-1 --boards '*' re:panic   # 老化：出现 panic 就发通知
```

## 启动日志（`--boot N`）

串口日志能按每次启动的开头（SoC 的 boot ROM 标记加上 U-Boot SPL、OpenSBI、EDK2、U-Boot、Linux 等公共阶段横幅）切分：

```sh
boardlab logs bench-a --boot 1                 # 最近一次启动的日志
boardlab serial bench-a --boot 2               # 同上，最近两次
boardlab console bench-a --boot 1              # 打印最近一次启动的历史后退出
```

桥若实现了可选的 `GET /v1/ports/<port>/logs`（查询参数 `boot`、`marks`、`grep`、`hits`、`meta`、`fromLine` 等），模块直接读桥自己的日志；
旧版 nyaterm 桥没有这个接口（返回 404），模块退回读控制台的有限历史（nyaterm 保留的最近 2000 行 / 512 KiB），
`--boot N` 和搜索都能在保留的这段历史里工作。没有实现 `/logs` 的桥，控制台、输入、presence、发现和改名都不受影响。

## 谁在打字

presence 是附加的，不是必须的：说同一套接口、但不带 presence 的串口服务（比如文档里那个示例）照样能用，只是 nyaterm 窗口不会显示「有人远程在看」。
nyaterm 窗口那边每 500 毫秒读一次 presence；远程连接每 10 秒心跳一次，30 秒没有心跳就当作离开了。

## 远程排查

nyaterm 的串口桥还带几个只读的排查接口（有令牌就带 `Authorization: Bearer <令牌>`），在一台没有 shell 的 Windows 上用 curl 就能问：

```sh
curl http://<主机>:57223/v1/debug            # 桥、hub 里每个串口的状态、谁在看、日志目录
curl 'http://<主机>:57223/v1/debug/log?lines=200'   # 程序自己的诊断日志（JSONL）最后 200 行
curl -X PUT http://<主机>:57223/v1/aliases -d '{"COM17":"bench-a"}'   # 给串口起名，和面板里改名一样
curl -X PUT http://<主机>:57223/v1/aliases -d '{"@host":"BENCH-PC"}'  # boardlab 给这台机器起的名字，页面上的主机名跟着变
curl -X PUT http://<主机>:57223/v1/ports/COM17/share -d '{"shared":false}'  # 关闭这个串口（boardlab 移除板子时调用的就是它）；true 重新共享
```

`/v1/aliases` 是给「名字」用的：`"@host"` 设这台机器在 boardlab 上的名字（nyaterm 窗口和页面上的主机名），串口键设槽位名。boardlab 的板名仍归 boardlab，改板名不会覆盖 nyaterm 里给串口起的名字——板名的槽位显示跟着 nyaterm 的名字走。

## 排错

| 现象 | 原因 |
|---|---|
| `lab verify` 说与地址不通 | 地址要写成 `http://主机:8765` 这种；nyaterm 没开或者没打开「共享串口」 |
| `token 不对` | 面板里设了令牌，设置里的 `password` 要填一样的；没设令牌就留空 |
| 板子在列表里不见了 | 它的串口在 nyaterm 里被关闭了（面板里点「打开」就回来），或者被移除了；拔掉或改名会保留成离线板子，插回来自己出现 |
| 控制台打得开、打不出字 | 没拿锁；拿锁后 `boardlab send` 才发 |
| 打不开：`拒绝访问。`（Windows） | 串口被别的程序占了：nyaterm 窗口里先「全部打开」或单独打开它，让 nyaterm 持有，boardlab 跟着看。nyaterm 2.2 起一个进程只有一个串口主人（所有窗口和共享桥共用一个句柄），就不会再抢第二次 |
| 拔插后板子换了串口号 | 模块按适配器的 USB 身份（vid:pid:序列号）认板子，串口换了名字板子还在；新名字会自动记下。nyaterm 那边也会按 USB 身份把会话自动重连 |
| 「发现板子」里没有串口可选 | 都登记过了；或者 nyaterm 还没列出新的串口（插上后刷新） |
