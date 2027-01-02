---
title: "同一个 result.txt，为什么 cat 能读，分支却找不到？"
description: "先用两条命令读同一个名字。顺着两次读取的分歧，找到 Workspace、Branch、main 和四层 Rust 代码各自管的事。"
date: 2027-01-01
order: 1
authors: [maokaihe]
tags: [LayerFS, Rust, "fully AI"]
---

<link rel="stylesheet" href="/static/layerfs/reading.css">
<script type="module" src="/static/layerfs/course.js"></script>

[全部课程](/blog/layerfs/)　/　第 01 课，共 20 课

在一个刚挂好的工作区里执行这两条命令。`blue` 是我们正在改的分支，挂载名也叫 `blue`。起初，项目里没有 `result.txt`。

```bash
layerfs workspace exec host:blue 'echo passed > result.txt && cat result.txt'
layerfs file read book/api blue /result.txt
```

第一条打印 `passed`。第二条却说找不到这个文件。只要期间没人把改动提交到分支，等一分钟，哪怕把第一条里的写文件程序换成一个每次都调用 `fsync` 的 Rust 程序，第二条仍然找不到。

仔细看两条命令里的 `blue`。第一条里的 `blue` 指一个正在使用的目录，第二条里的 `blue` 指一段已经保存的历史。两个名字碰巧一样。我们从头做一遍，把它们分开。

## 准备一份可以随手改的项目

需要 [2.0.2 的 CLI 和配套 daemon](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/docs/install/README.md)。用 `layerfs --version` 看一下版本。只读代码也能跟上，下面会写出每一步该看到什么。开头两条命令只用来展示现象，实际操作请从下一段开始。

在同一个 Bash 或 zsh 会话里分段执行。选本地 APFS 或 LayerFS 支持的 Linux 本地文件系统。同步目录、网络盘和 tmpfs 都不适合放这个实验的 Store。`--host` 会在本机跑命令，这里只处理自己刚创建的文件。

```bash
demo=$(mktemp -d "$HOME/lfs-class.XXXXXXXX") || exit 1
export LAYERFS_ROOT="$demo/root" LAYERFS_CALLER=reader
mkdir "$demo/src"
printf 'limit=10\n' > "$demo/src/limits.txt"
layerfs home init
layerfs store create book
layerfs project init book/api "$demo/src"
layerfs branch fork book/api blue main --json
```

```bash
echo "$demo"
```

记下输出。第 20 课还要用这份原始的 `src`。换终端时把 `demo` 设回这个目录，再执行上面的 `export` 行。

`LAYERFS_ROOT` 让这次实验用一套独立的管理目录。`book` 是存内容和历史的 Store，`api` 是项目，导入源只有 `src`。管理目录放在它旁边，免得把正在写的数据库也导进去。`LAYERFS_CALLER` 给操作署名，知道这个名字并不能证明身份。

到这里，`main` 和 `blue` 都能读到 10。先做一件不用挂载的事。

## 直接改分支会发生什么

```bash
printf 'limit=12\n' | layerfs file write book/api blue /limits.txt -m 'raise limit' --json
layerfs file read book/api main /limits.txt
layerfs file read book/api blue /limits.txt
```

两次读取分别打印 `1  limit=10` 和 `1  limit=12`。左边的 1 是行号。回原生目录执行 `cat "$demo/src/limits.txt"`，那里仍是 10。

可以把 `file write` 理解成一次带提交的文件修改。这次它收下标准输入，为 `blue` 生成一条 Commit。我们能在刚执行完命令时从分支读到 12。主线还停在导入时的版本，导入源也没有跟着变。

现在让一个完全不认识 LayerFS 的程序来写。

## 给 shell 一个目录

```bash
layerfs workspace mount book/api blue --host
layerfs workspace exec host:blue 'echo passed > result.txt'
layerfs workspace exec host:blue 'cat result.txt'
layerfs file read book/api blue /result.txt
```

第三条得到 `passed`，第四条预期报路径不存在。这里请停一下。先别卸载，也别重写文件。**怎样让第四条读成功，同时保证第一行配置仍是 12？**

只需要把挂载里积累的修改提交给它绑定的分支。

```bash
layerfs workspace commit host:blue -m 'save test result' --json
layerfs file read book/api blue /result.txt
```

现在分支能读到 `passed` 了。即使摘掉挂载，它仍在。再把这个分支的结果发布到主线。

```bash
layerfs workspace unmount host:blue
layerfs branch publish book/api blue --json
layerfs file read book/api main /result.txt
```

最后一次也读到 `passed`。macOS 上这轮卸载同时出现了 `detach detached` 和 `cleanup held`，表示挂载已摘下，资源回收还没全部完成。遇到意外错误或结果不明，保留现场，先读[第 16 课](/blog/layerfs/publish/)再决定怎么做。

| 停在这里 | 挂载中的 result.txt | blue 的历史 | main 的历史 |
| --- | --- | --- | --- |
| shell 退出 | passed | 缺失 | 缺失 |
| workspace commit 返回 | passed | passed | 缺失 |
| 卸载并发布 | 已卸载 | passed | passed |

这张表还给出一个省事的选择。如果 Agent 只需要改一个明确的文件，直接调文件 API 就能留下历史。需要运行一整个编译器，让成千上万次小写入合成一次结果，再给它一个 Workspace。每次系统调用都自动提交，会把编译到一半的临时文件也变成队友能读的版本。

## 两次写入从哪里分岔

打开 [CLI 参数解析](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/api/crates/layerfs-cli/src/parse.rs)，分别搜 `file` 和 `workspace`。最初都是 API 调用。到 `exec` 把 shell 跑起来以后，`echo` 写文件还会不会回来调用 CLI？看看下面两条路径的中间一行。

```text
file write   → API → control 选择 Store 的执行位置
                   → engine 的 Store service 构造修改 → 写历史

workspace exec → API → control 找到运行环境 → shell
                  shell 的写系统调用 → 内核 → 挂载服务 → Overlay
workspace commit → 工作区服务捕获 Overlay 里的修改 → 构造 → 写历史
```

`echo` 调用操作系统就够了。图里的 Overlay 是这个工作区临时存放修改的地方。读文件时，改过的部分用本地数据，没改的部分仍可以回到原来的版本取。接下来的协议、虚拟文件系统和临时修改都由 **engine** 处理。**control** 知道去哪里找 Store、机器和挂载。**api** 定义外面的人怎样发出调用，CLI、Node 和 MCP 都会用到它。两条写路径最后都需要知道一个文件怎样变成对象、一段历史怎样引用它，这些规则在 **core**。

于是代码能力从底往上排成 `core → engine → control → api`。打开 Cargo.toml 看依赖，箭头朝下，可以跨层。容易看反的例子是 `core` 里的算法能调用 `HistoryCatalog` 查记录，而 SQL 实现在 `engine`。把形参写成 `&impl HistoryCatalog`，算法在编译时只需要认识自己这层的 trait，上层负责传入实现。

想知道某个改动会不会破坏这个约定，读[边界检查脚本](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/tools/check_product_boundary.py#L438)的两个函数就够开头了。

```bash
rg -n 'def (dependency_violations|layer_violations)' tools/check_product_boundary.py
python3 -B tools/check_product_boundary.py
```

`dependency_violations` 收集依赖，处理别名、平台条件、build 和 dev 依赖。`layer_violations` 判断依赖方向。完整脚本需要带 `tomllib` 的 Python 3.11+，还管源码行数、测试属性等。这个版本的一次完整检查报告了 28 项，不能据此断言有 28 条反向依赖。

## 把 README 放到第二天早上读

假设今天只有你一个人在实验。明天要增加三个 Agent，其中两个在别的机器上。把 [README 的十个想法](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/README.md#core-ideas)分成五对，就能看出哪些问题还没解决。

| 工作变了 | README 里的名字 | 接下来要付的成本 |
| --- | --- | --- |
| 读一行配置，偶尔才跑整套工具 | Ephemeral Computing、Instant Bootstrap | 可以按需挂已有依赖的树。第一次导入和缺页读取仍要做 I/O |
| 两台机器同时从同一版本起步 | Decentralized Agents、Multiagent Coordination | PostgreSQL 可以共享记录。两人先后提交时仍得检查对方改了什么 |
| 想从蓝方案中途再试两套参数 | Recursive Filesystem、Auto Checkpoints | fork 复用保存的根。文件 API 自带提交边界，挂载里的保存时机要自己选 |
| 四份依赖几乎相同，还要复查旧测试 | Ultra Storage Optimization、Append-only Objects | 同一 Store 能复用对象。历史一直引用的旧内容也要继续占空间 |
| 两个人改同一份大索引 | Big File, Small Edit、Conflict Rules | 局部编辑能复用外围数据。两个人选了不同的值，还得另定取舍规则 |

现在删掉脑子里那条 `workspace commit`，保留前面的 `file write`，直接结束工作区并发布 `blue`。主线上的 `limits.txt` 会是 12，`result.txt` 却不会出现。两次写入的命运在各自选入口时就已经不同了。

下一课看 `branch list`。它把刚才费劲分开的主线和分支又排在了同一列里。

---

[全部课程](/blog/layerfs/)　·　[第 02 课 →](/blog/layerfs/history/)
