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

<div id="data-map"></div>

## 在白板上先画两条读路径

把实验退回到刚看到 `passed`、还没 Commit 的时刻。假定本次访问需要下到挂载服务。用手指挡住图的最后一行，沿两边各走一遍。哪一步开始，右边的程序已经没有机会知道左边刚写了什么？

![左边的 cat 经过内核与挂载服务读工作区。右边的 file read 从 blue 解析历史节点，读取已保存的根。](/static/layerfs/two-reads.svg)

右边的调用给了项目、分支和路径。它没有指定挂载。假如 Alice 和 Bob 各有一个绑定 blue 的工作区，左边一个写 `passed`，另一个写 `failed`，右边凭什么知道该用谁的私有修改？把两个工作区并排摆在图上，你就不再需要用「缓存还没刷」解释这个现象。

左边也会访问 Store。例如文件前 4 KiB 已被新数据盖住，后 4 KiB 仍从基底继承。读取后半段时，它按挂载所绑定的那份不可变根取字节。右边按这次调用解析到的历史节点取根。即使两边最后都要读同一个数据库，也可能在读两个不同版本。[挂载会话](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/docs/architecture/flows/workspace.md) · [一次 Store 调用](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/docs/architecture/flows/call.md)

再做一个很有用的简化。给每个 Agent 一个独立目录，任务结束后整个删掉。如果任务之间不交接中间成果，机器也有足够空间，这个方案已经很好。给它加一个需求，「Bob 要在 Alice 第三次构建的依赖和生成文件上继续工作，Alice 还要能做第四次构建」。现在得说明怎样固定第三次结果、怎样在两份目录之间复用内容、两人改完怎样汇合。LayerFS 的历史和对象层正好各承担其中一部分。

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

这里有个容易讲过头的细节。`file write` 对外省去了一次挂载，但内部仍能按分支快照建一个临时的私有 Workspace，再用同一套提交逻辑处理改动。省去的是把目录暴露给内核以及长期管理这次挂载的工作。要让两处配置一起形成一个历史结果，还可以看 [file.apply 与文件修改流程](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/docs/architecture/api/sdk/file.md#calls)。如果连续调用两次 `file write`，第一笔已经提交而第二笔失败的状态就真的可能发生。

于是代码能力从底往上排成 `core → engine → control → api`。打开 Cargo.toml 看依赖，箭头朝下，可以跨层。容易看反的例子是 `core` 里的算法能调用 `HistoryCatalog` 查记录，而 SQL 实现在 `engine`。把形参写成 `&impl HistoryCatalog`，算法在编译时只需要认识自己这层的 trait，上层负责传入实现。

想知道某个改动会不会破坏这个约定，读[边界检查脚本](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/tools/check_product_boundary.py#L438)的两个函数就够开头了。

```bash
rg -n 'def (dependency_violations|layer_violations)' tools/check_product_boundary.py
python3 -B tools/check_product_boundary.py
```

`dependency_violations` 收集依赖，处理别名、平台条件、build 和 dev 依赖。`layer_violations` 判断依赖方向。完整脚本需要带 `tomllib` 的 Python 3.11+，还管源码行数、测试属性等。这个版本的一次完整检查报告了 28 项，不能据此断言有 28 条反向依赖。

### 面试官把四个框擦成两个，损失了什么

先承认合并 crate 有实在好处。调用点更好找，传参可以少包几层。要为保留边界辩护，我会写出 [HistoryCatalog 的一行](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-history/src/catalog/contract.rs#L579)。

```rust
fn commit_branch(&self, request: &CommitRequest) -> HistoryResult<CommitOutcome>;
```

假设给调用者的接口换成 `get_head()` 和 `set_head(new)`。即使每个函数各自锁得很好，调用者读完旧值、准备写入时，别人仍可能抢先。也能再给调用者一个事务句柄来补洞，代价是每个调用者都要知道什么时候取得写权、什么时候还回去。有人只想等一个文件上传，就可能把整个事务带着一起等。

这里传过边界的是「我基于什么前提、想发布哪份结果」。由实现者把核对和更新放到合适的事务里。[具体实现](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-persistence/src/history/graph/commit.rs#L141)能选 SQL 和锁，调用者只处理成功、没有变化或前提不成立。即使明天把工程合成两个 crate，我也会保留这个接口。编译边界让违例更难混进去，真正值得坚持的是这次不可拆开的操作。

[四层依赖图](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/docs/architecture/README.md#the-four-layers)回答哪些源码能引用哪些类型。刚才的双色图回答一次请求经过谁。[第 19 课的进程图](/blog/layerfs/control/#process-map)回答这些代码实际在哪儿跑。三个问题分开后，就不会把四个 crate 层级误画成每次 `read` 都得经过的四台服务器。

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

<details>
<summary>只给 30 秒介绍这个项目，哪些词值得留下？</summary>

「同一个编译项目要让多个 Agent 接力试验。LayerFS 把能复用的目录保存成版本，给各个 Agent 一份能像普通目录那样使用的私有视图。程序先在里面工作，提交时再把改动带回分支，遇到别人抢先就要合并。如果只做一次用完即丢的构建，我会先比较本地快照的成本。」

这段话故意没说 FastCDC。等对方问「依赖那么大，为什么能给每个人一份」，你就有理由画出那棵树了。

</details>

下一课看 `branch list`。它把刚才费劲分开的主线和分支又排在了同一列里。

---

[全部课程](/blog/layerfs/)　·　[第 02 课 →](/blog/layerfs/history/)
