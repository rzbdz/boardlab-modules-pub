# Nexus 镜像自动缓存

`nexus-images` 模块可以每天按规则检查 Nexus 镜像市场里有没有更新的镜像，有就自动下载到本机，并放到板卡主机的刷机包缓存里，之后用 `boardlab flash <board> --image nexus:<路径>` 刷机时主机不用再下载。

**默认关闭。** 打开前先确认规则和存储上限。开关、规则文件和缓存都在 boardd 的状态目录里。

## 它是怎么工作的

- 每条规则盯住一个市场目录，例如 `k3/version/bianbu`。目录下是版本子目录（`v4.0.10`、`v4.0.11`…）。
- 每天 **08:00（UTC+8）** 检查一次；boardd 那时没运行的话，当天启动后补检查一次（一天只检查一次，记录在数据库里）。也可以手动运行。
- 规则有一个**基线**（例如 `4.0.10`）。检查时只看同一系列（`4.0`）里比基线新的版本目录，取最高的那个；目录里必须正好有一个匹配 `match` 的镜像，有更新就：
  1. 检查本机缓存和磁盘空间（见下面的存储兜底）；
  2. 下载并校验 sha256 和大小；
  3. 放到本机缓存，再上传到所有启用的 boardctrl 主机（或规则里列出的 `hosts`），并确认主机上已有；
  4. 全部成功后才把基线顺延到新版本（4.0.10 → 4.0.11）。任何一步失败都不顺延，下次还会重试。
- 没有更新的版本时只记录“没有更新”，不下载。
- 每次失败都会记到 boardd 的操作记录里；装了 `alerts` 模块时还会发一条失败通知。不会静默失败。

## 规则文件

默认路径是 `<状态目录>/nexus-images/autocache.yaml`（页面上能看到具体路径）。可以用 `boardlab autocache config` 查看，用页面、`boardlab autocache config --set <文件>` / `--stdin` 或编辑器改。保存前会校验；文件写坏了不会被覆盖，并且会报出来。

默认配置（也是关着开关时的初始内容）：

```yaml
enabled: false
schedule:
  time: "08:00"
  timezone: "Asia/Shanghai"
limits:
  maxBytes: 10737418240   # 本机自动缓存总上限，默认 10 GiB
  minFreeBytes: 2147483648 # 缓存所在磁盘至少留出的空闲，默认 2 GiB
  keep: 2                 # 每条规则在本机最多留几个版本
rules:
  - id: bianbu-version
    title: Bianbu 4.0.x（K3）
    market: nexus
    root: k3/version/bianbu
    match: "*/Bianbu-LXQt-UEFI-K3-v4.0.*-*.tar.gz"
    series: "4.0"
    baseline: "4.0.10"
```

字段：

- `market`：镜像市场名（`nexus-images` 提供的 `nexus`）。
- `root`：市场里的目录。
- `match`：匹配**完整市场路径**。`*` 是通配符；以 `re:` 开头是正则表达式，例如 `re:^k3/version/bianbu/v4\.0\.\d+/Bianbu-.*\.tar\.gz$`。
- `series`：版本系列，只考虑目录名 `v<系列>.<数字>` 的版本目录。
- `baseline`：当前已缓存到的版本；每次成功缓存后自动顺延并记录，不必手改。
- `hosts`（可选）：只上传到这些主机（lab id 或主机名）；不写就是所有启用的 boardctrl 主机。
- 规则可以有多条，`id` 不能重复。

版本目录名是 `v4.0.10` 这样的数字版本。一个版本目录里匹配到多个镜像、一个都没有、或同一系列有两个目录写着同一个版本，都会被当成错误报出来，不会猜着选。

## 命令与页面

```sh
boardlab autocache                      # 状态、规则、上次检查、本机缓存
boardlab autocache config [--yaml]      # 规则文件路径和内容；--set/--stdin 保存
boardlab autocache enable | disable     # 开关（默认关闭）
boardlab autocache rule bianbu-version get [--refresh]     # 只看这条规则当前匹配到的镜像 URL
boardlab autocache rule bianbu-version preview [--refresh] # 看基线和下一版本会是什么，不下载
boardlab autocache run [bianbu-version] [--dry-run]        # 马上检查并缓存（dry-run 只检查）
boardlab autocache cache [remove <规则> <sha256>]          # 本机缓存列表 / 删一份
```

`autocache rule <id> get` 默认只打印 URL，方便脚本直接取用；加 `--json` 输出包含版本、sha256、大小、基线在内的 JSON。页面上“Nexus 自动缓存”也可以开关、改规则、看 URL、手动检查和删本机缓存。

## 存储兜底

- 本机缓存目录是 `<状态目录>/nexus-images/autocache/cache`，独立于其他文件的存储上限。
- 下载前先算：镜像本身不能超过 `maxBytes`；按 `keep` 清理每条规则最旧的本机缓存（正在上传/使用的不会删）；再按最久未用的顺序清其它规则的旧缓存，直到总量不超过 `maxBytes`、且磁盘剩余不低于 `minFreeBytes`。清不出空间就拒绝下载并报告，不会把盘写满。
- 上传到主机前也先看主机的缓存上限/剩余空间，不够就报错、不传。
- 本机缓存删掉不会影响主机上的副本和刷机。

## 刷机时为什么会命中缓存

`boardlab flash <board> --image nexus:<路径>` 先从市场拿到该镜像的 sha256 和 URL，再交给板卡主机。自动缓存已经把这份 tar.gz（按 sha256 存放）传进主机的刷机包缓存，主机看到同一个 sha256 已经有了，就不下载。

要注意边界：主机仍然会为每次刷机解压 tar.gz（解压是刷机流程本身的一部分）。自动缓存省掉的是**主机从 Nexus 下载**的时间；把解压后的镜像也永久缓存需要改 boardctrl 主机，不在这一版里。

主机平时对同一个 URL 也有一份条件缓存（`If-None-Match`/`Last-Modified`，24 小时）；那份缓存按 URL 记、不会因为别的原因清理，也不会替你在新版本出现时主动更新。自动缓存是按规则主动发现新版本，把原始 tar.gz 放进按 sha256 索引的刷机包缓存里，两者不冲突。

## 以后的扩展

规则目前只有“版本目录 + 基线 + 通配/正则”这一种算法。以后如果某个镜像需要自定义算法（例如从固定 URL 算出版本、或先查一个清单再取文件），可以给规则加一个脚本插件入口（脚本返回 URL）；这一版没有实现，也不在配置文件里放可执行代码。
