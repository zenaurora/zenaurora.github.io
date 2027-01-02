---
title: "从合并记录的第二父 fork，为什么少了一个文件？"
description: "让 east 和 west 各加一份文件，合并后沿第二父回去。再看发布如何处理时间戳，以及快速分叉把哪些成本留给了 Init。"
date: 2027-01-01
order: 18
authors: [maokaihe]
tags: [LayerFS, Rust, "fully AI"]
---

<link rel="stylesheet" href="/static/layerfs/reading.css">
<script type="module" src="/static/layerfs/course.js"></script>

[全部课程](/blog/layerfs/)　/　第 18 课，共 20 课

假设 east 新增了 `east.txt`，west 新增了 `west.txt`。两边都从 L1 出发，最后合成 join。合并记录 M 的第一父是 E，第二父是 W。图里的斜线也算历史关系。

```text
          E ───────── M  join
        ↗           ↗
      L1          ╱  second_parent
        ↘       ╱
          W ───╯         west、side 指向 W
```

要从加入 west 改动的那一步继续试另一个方案，你有两种写法。直接从 join 的头 fork，或让来源仍为 join，却用 `--at` 指定 W。第一种会得到两个文件。第二种能不能成功？如果能，`east.txt` 还在吗？

## 把来源和起点拆成两个参数

沿用[第 1 课](/blog/layerfs/tour/)的隔离 Home 和 `book/api`，假设 east、west、join、side 还没占用。两次直写各生成一条 Commit。`--into join` 让这次合并另建目标，保留两侧原样。

```bash
layerfs branch fork book/api east main
layerfs branch fork book/api west main
printf 'east\n' | layerfs file write book/api east /east.txt -m east
printf 'west\n' | layerfs file write book/api west /west.txt -m west
layerfs branch merge book/api east west --into join --detail --json
```

这轮实验中 `fast_forward=false`，parent 指向 E，`second_parent` 指向 W，`merge_base` 是上一轮发布得到的 L1。下面用 Python 从 JSON 中取完整 ID，免去手抄和歧义前缀。

```bash
west=$(layerfs branch get book/api west --json |
  python3 -c 'import json,sys; print(json.load(sys.stdin)["commit"])')
layerfs branch fork book/api side join --at "$west" --detail
layerfs file read book/api side /west.txt
layerfs file read book/api side /east.txt
```

最后一条预期报 NotFound。实测创建 side 成功，第一条读取得到 west，第二条找不到 east。现在把刚才那行 fork 读得更准确一点。**join 决定允许从哪一片历史里选，W 决定新分支从哪一棵树起步。** M 包含两份工作，不等于它的第二父也包含了第一父的工作。

把来源从 join 换成仍停在 E 的 east，W 还在同一个 Store 里，却无法从 E 沿祖先关系走到它。现在可以判断为什么这个改动会让请求被拒绝。

## 为什么只翻提交列表会得到错误答案

[listing.rs](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-store-service/src/history/listing.rs#L575) 有两段挨得很近的代码。一段用 `parent` 为列表沿第一父翻页。另一段 `held` 要确定选择的节点有没有资格，里面用了更强的判断。

```rust
let kind_fits = branch != MAIN || matches!(node, NodeId::Layer(_));
let within = kind_fits
    && store
        .published(|history| history.is_ancestor(node, head))
        .map_err(args::published)?;
```

从 main 选还要符合 Layer 这个类型限制。普通来源分支则会检查候选节点能否从 head 到达。M 到 W 只隔一条边，第一父列表却不会沿这条边走。

[持久层 fork](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-persistence/src/history/graph/branch.rs#L603) 还要确认 stack、来源和所选 Commit。第一父的快速检查不够时，可以把更广的祖先查找放到临界区外，回来再看来源 head 和 fence 是否还符合当时的条件。确定可以分叉后，写一条分支记录，让它引用选中版本的 base Layer 和 head。没有去复制 west.txt。「零拷贝」省下的是文件内容搬运，检查和记录仍要做。

如果第一段没写 `--into join`，合并成功会推进第一个参数 east。此后图里的 M 由 east 指着，第二段的分叉命令也要把来源 join 换成 east。这样分出的 side 仍指向 W。

## 一百万条 Commit，真要一条条往回读吗

先给出一个慢而直观的算法。从 Commit 沿第一父和第二父回走，第一父缺席时还可以回到 base Layer。从 Layer 沿上一层和来源 Commit 继续走。[ancestry.rs](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-persistence/src/history/lineage/ancestry.rs) 需要回答的 `is_ancestor` 是能否到达，`merge_base` 则要找到合适的共同起点。`relation` 在同一快照先判断包含关系，可以直接前进时省下合并。

如果某条线连续八十次都只接在上一个 Commit 后面，问题就可以换成「同一条线上的第几个」。[lineage 记录](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-persistence/src/history/lineage/records.rs) 把连续第一父路径编成 run，用首个 Commit 给 run 命名。Commit 记深度，Layer 记高度。合并点另记需要跟的关系。

```text
run R      C1 ─ C2 ─ … ─ C70 ─ … ─ C80 ─ C81
                                      ↑
                            高度 6 的 Layer 首次纳入此前缀
```

假设 `absorbed(R, 80, 6)` 表达这一段前缀。第 70 个是否已经进了高度 8 的主线历史？70 没超过 80，8 也已经过了 6，这条记录就够了。第 81 个呢？这条记录没有回答，需要看后续证据。`reach` 保留没有被更强记录覆盖的边界，查询在 run 分段与合并处跳转，省去逐条访问普通 Commit。

这里和[第 9 课](/blog/layerfs/inodes/)的 binding hints 有一个重要区别。lineage 要准确回答祖先关系。Commit 和导入留下的名字提示只推荐「42 可能在谁下面」，仍须查所问版本的目录页。不能拿提示缺失判定分支历史不包含 W，也不能拿祖先关系直接推断某文件现在的路径。

## 从 join 发布到 main，哪一个时间留下来

下面只做纸面推演。假设 main 仍是 L1，把 join 发布到主线。新 Layer 会记下 `source_commit=M`。它自己的身份依赖 stack、前一个 Layer 和有效根。既然 M 已有现成的树，为什么还要算一遍哪些时间戳该留下？

设工具每次运行都 touch 一万个未改变的文件。若照搬分支上的 mtime，主线消费者下次可能把一万个文件全当成需要处理的输入。[发布规则](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/docs/architecture/api/sdk/branch.md#L274) 把时钟的参照放在目标 main 上。

| 这一次分支做了什么 | 新主线怎样处理 |
| --- | --- |
| 新建 west.txt 或改了它的字节 | 用发布时钟 |
| 只 touch 内容相同的文件，或目录列表没变 | 保留目标时间。若全部差异都只有时间，可返回 unchanged |
| 同路径替换为相同字节的新 inode，且新 inode 只有一个链接 | 也可以保留目标时间 |

第 1 课对应的 `branch list book/api --detail` 输出里，blue 根前缀是 `86c3588d`，main 是 `f95e8de2`。两边读到的文本一样。只凭读到的文本相同，推不出树根相同。要解释这两个根的差异，还得查树里的其他内容和元数据。Layer 有自己的根，原来的 Commit 也保留自己的版本。若想给这次交付留说明，要在 Commit 上写，Layer 没有另一份独立的 message 和 caller。

如果有人抢先发布了另一份工作，默认不会跳过它。可以先把 main 合进候选。主线仍在分叉点、同分支后续里程碑已经包含此前发布等情形有相应检查。`--expected` 要求指定的主线头，`--force` 允许覆盖并留下被覆盖历史的证据。最终仍按预期的主线头做一次条件追加。

再看一次 [main_item_with](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-store-service/src/history/listing.rs#L155)。列表可以从内部同名 Branch 记录借到 `11` 开头的 id，展示的 commit 与 base 仍取自 stack 的 head Layer。发布这一步真正要移动的是后者。

## 快速 fork 的账早在 Init 就付了一部分

第一次运行 `project init book/api "$demo/src"`，还没有现成的树能共享。把来源换成带一堆硬链接和依赖的真实项目。要是碰到一个文件就读一遍构造内容，第一次读 `/limits.txt`，看到 `/backup` 又要读一次，甚至可能丢掉「这两个名字是同一文件」的事实。

打开 [acquisition.sql](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-persistence/sql/sqlite/schema/acquisition.sql)，先看最后那条唯一索引。

```sql
CREATE UNIQUE INDEX init_host_file_identity ON init_host_file(operation_id,device,inode);
```

同一次导入里，用设备号和 inode 认出同一组普通文件，只构造一次。两个目录名字仍然得分别保留。三张表因此分别承担这些工作。

| 工作表 | 替导入过程记住什么 |
| --- | --- |
| init_operation | 本次导入的所有者、阶段等状态 |
| init_entry | 扫到的条目、父子位置、名字和构造结果 |
| init_host_file | 按设备号与 inode 识别普通文件，同一硬链接组只构造一次 |

[扫描器](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-project/src/import/scan.rs) 按广度和名字顺序展开目录，用 `symlink_metadata` 看链接本身。宽目录分批写工作表再排序。`.git`、被忽略的依赖和缓存都会进入范围。特殊节点会被拒绝。导入真实项目之前先排除不该带入的秘密，停下并发写者，把 Store 放在源目录外面。

[构造](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-project/src/import/run.rs) 分阶段处理链接、普通文件和树页。文件生产者可以并行，Save 有确定的所有者。这里还有个对 Git 用户特别有用的优化。原生目录的 inode 号很难和挂载后的号码相同，如果原样带走 index，第一次 `git status` 就可能重读大量文件。[git_index.rs](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-project/src/import/git_index.rs) 利用导入时已有的内容证据，为符合条件的条目调整 stat 缓存和校验值。无法完整理解的格式或超过处理预算的 index 仍按原文件导入。

收尾涉及清理采集行、完成 Save、记录名字提示，在事务里建立创世 Layer 和初始记录。新 SQLite 文件需要交接时能独占执行 TRUNCATE checkpoint、关闭并 seal，再按 manifest 安装。[给已有 Store 增加项目](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-project/src/store/live.rs) 走活跃会话，不能把所有人共用的库关掉换一份。PG 用数据库 schema。

## 两个同样大的项目，fork 一定一样快吗

现在给你两份 20 GiB 项目。甲只有一个创世 Layer，直接从它 fork。乙已经合并过许多次，要从历史深处的一条第二父分叉。哪个步骤会因为那 20 GiB 变大？哪个步骤更在意那条历史？

打开 [fork_reads](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-persistence/src/history/graph/branch.rs#L545) 看它打算向数据库要什么。共同部分包括 stack、GC 相关的门禁、新分支名和 ID 是否可用。接下来出现一个很有用的 `match`。

```rust
ForkSource::Layer(layer) => reads.push(ask_layer(layer)),
ForkSource::Commit { branch, commit } => {
    reads.extend([ask_branch(branch), ask_commit(commit), line(commit)]);
}
```

从 Commit 出发，连它的历史线索也一起要了。还得证明目标属于允许的来源，处理相应的祖先关系。把 20 GiB 的文件内容再复制一遍根本不在这张清单里。反过来，零拷贝也推不出每次都只查一条记录，或者所有历史的延迟都是一个常数。

我会这样拆一条性能报告里的「创建环境很慢」。

1. 先增加大文件的字节数，固定条目数和历史形状。分别给 Init、fork、首次打开这些文件计时。
2. 把字节数固定住，改成大量小文件，仍分三段看。首次遍历全部目录要解析许多绑定，这笔账很容易被算在 fork 头上。
3. 再固定同一份文件树，让来源从最新 Layer 换成远处的合并祖先。只比较分叉调用，并记录查询批次。在这里才容易看清历史索引的贡献。

如果计时器从 `project init` 开始，到编译器读完全部源码才停，得到的是拿到可用环境的总时间。它对使用者很重要，却没单独回答分叉的实现有没有按文件字节量做复制。

## 最后确定去哪里看日志

[支持表](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/control/SUPPORT.json) 把两类 Store 分开。SQLite 数据库文件要由所在机器的内核协调。文件在另一台受管机器上，调用通过那里的 worker 办理，导入本机目录还要运送条目和字节。PostgreSQL 的普通直连路径由调用者侧连库，Sandbox 里的命令可能跑在另一处。

再看[本机 worker](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/control/crates/layerfs-store/src/admin/host_worker/postgresql.rs)。适用的有界读取、文件写和部分历史修改还能走调用者机器上的常驻 host worker。PG 路径要核对 login_revision、主机状态和请求条件。支持表的 `in_process` 交代了执行侧，不能据此断言每条 CLI 都由当前短命进程直连。路线要在发送前选好，不能因为一次修改的回复丢了就换条路再发。

### 把数据库放远一点，第一次读取会慢在哪

假设一次数据库网络往返要 40 ms，链接已经建好。调用者只想从 `side` 读一个很短的文件。先检查池里连接还能不能代表这份 Store，再取历史上下文，若这两次往返必须串行，光等网络就约 80 ms。缩小文件到一个字节也救不了这 80 ms。

有些判断的**结果**依赖前一个检查通过，**提问**却可以提前。当前 [PG 会话的首读优化](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/docs/architecture/engine/store/postgresql.md#L96)在语句已准备好等条件下，把检查和第一次读取放进同一轮通信。检查仍然决定能否使用这个会话。按刚才的模型，这一段有机会少等 40 ms。后续目录页、文件对象和冷连接的成本都另算。

去 [context_statement](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-persistence/src/history/graph/branch.rs#L267) 认一下参数。`Main` 和具名分支可以用同一条查询，前者的名字参数为空，后者带上实际名字。指定节点则按 Commit 和 Layer 分开传 ID。再去看 [Answered::is](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-persistence/src/backend/postgresql/session/first.rs#L231)。

```rust
self.text == sql && self.params == params
```

如果删去后半句，`join` 和 `side` 可能使用同一份查询文本，却选中了完全不同的树。即使两项都相等，这个提前拿到的答案也只供本次首读使用。把它跨调用留作缓存，会在分支推进后答出昨天的值。这恰好把第 2 课的历史问题和一次看似纯性能的 Rust 改动连在了一起。

回到最初的 `side`。这条命令没带源目录，也无须把合并后的文件再拆开。它只要证明 W 是 join 历史里可选的起点，再写入一条指向 W 的分支记录。这就解释了为什么既能沿第二父分叉，又不会带上 east.txt。

---

[← 第 17 课](/blog/layerfs/merge/)　·　[全部课程](/blog/layerfs/)　·　[第 19 课 →](/blog/layerfs/control/)
