---
title: "两个 Agent 都在写，究竟在哪一行排队？"
description: "从五个申请者的编号读懂 FIFO，再区分 SQLite 的目录锁、PG 的分支锁、发布临界区，以及提交后能承受的故障。"
date: 2027-01-01
order: 11
authors: [maokaihe]
tags: [LayerFS, Rust, "fully AI"]
---

<link rel="stylesheet" href="/static/layerfs/reading.css">
<script type="module" src="/static/layerfs/course.js"></script>

[全部课程](/blog/layerfs/)　/　第 11 课，共 20 课

Alice 和 Bob 各挂了一个 Workspace，绑定同一条 blue。两人各自在自己的目录里写了一万次，最后同时请求 Commit。

听说 Store 是「单写者」，很容易想象出一条两万项的长队。可那两万个普通写请求首先改的是**各自的 Overlay**。即使创建文件时要预留编号，也可以按一整段申请。真正需要问的是，哪两个动作正在争用同一个资源？

我们先把问题缩小。假设五个线程都想用同一条受管写连接，申请一批 pack 编号。

## 用编号判断谁先进去

[writer_admission.rs](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-persistence/tests/sqlite_session/writer_admission.rs#L591) 里的例子让一个线程先占住位置，再让五个申请者按顺序入队，最后放开。要观察它们有没有按顺序获得机会，你会把 `println!` 放在哪里？

假设 A 先拿到编号 101。函数返回，操作系统刚好把它换下 CPU。B 取得 102 并打印，然后 A 才打印。

```text
受保护的分配操作    A → 101    B → 102
终端上看见的顺序    B → 102    A → 101
```

两种顺序都是真的。这个例子按申请者收集 `first_pack_id`，比较相邻编号是否严格递增。它观察发生在受保护区里的分配结果，恰好绕开了打印时机。

现在去 [admission.rs](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-persistence/src/backend/admission.rs) 看谁有资格进去。排队者拿一张票，放入 `VecDeque` 尾部。每次被 Condvar 唤醒还得重新判断，真正给出资格的条件是这一句。

```rust
if queue.active.is_none() && queue.pending.front() == Some(&ticket) {
    queue.pending.pop_front();
    queue.active = Some(thread);
    return Ok(Turn {
        admission: self,
        nested: false,
    });
}
```

所以就算最后入队的线程最先醒，它也只能回去等。`Turn` 的 Drop 让位，持有者 unwind 也要交还。已经持有 publication lane 的线程进来做嵌套 SQL，会复用当前回合，免得排在自己后面。普通回合外的非法重入则会报错。

`Condvar` 等的是**第一次执行 SQL 的机会**。排在队尾再久，也没有失败的 SQL 被执行第二遍。关闭会话可以叫醒等待者并返回 Closed。队列只管这个受管连接，另一个进程甚至看不见它。

## 让 Bob 换个进程，再换条分支

同样叫「写入」，下面几行碰到的锁各不相同。

| 情况 | 在哪里发生互斥 |
| --- | --- |
| 同一受管连接有多名申请人 | 先排 FIFO |
| 不同进程写同一个 SQLite Store | [Writer](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-persistence/src/backend/sqlite/lane/writer_admission.rs) 在父目录上取 `flock`，另有 SQLite 自己的事务锁 |
| PG 的两个提交都写 blue | 共享 Store advisory key，独占同一个 Branch advisory key |
| PG 的两个提交分别写 blue 和 green | 分支键不同，允许并行，仍受连接、事务和其他资源约束 |
| PG 整库写操作 | `store_lane` 的单行 `FOR UPDATE`、Store 独占 advisory key 与相应屏障 |

SQLite 靠本机内核协调目录锁、数据库文件锁和共享内存。这也解释了磁盘门槛。支持的直接打开位置包括 Linux ext4、xfs、btrfs 和 macOS APFS、HFS 等本地文件系统。`home init` 在某个 tmpfs 目录成功，不能预测 `store create` 也能通过。普通 busy 等待关闭，`BEGIN IMMEDIATE` 开始阶段另有有限等待。

PostgreSQL 的 [profile.rs](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-persistence/src/backend/postgresql/session/profile.rs#L123) 里找 `pg_advisory_xact_lock_shared` 和后面的独占键。两个操作都能拿 Store 的共享键，但同一分支的独占键只能给其中一个。把 Bob 从 blue 换到 green，才有机会并行。整库操作另有屏障。对不可变对象的 Publish，唯一约束也能承担竞争处理。[Fused 路径](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-persistence/src/backend/postgresql/history/fused.rs)和[事务模式表](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/docs/architecture/engine/store/postgresql.md#L493)给出了各自适用的范围。PG 有自己的 `synchronous_commit`，新 Store 默认 `local`，已有库看记录值。

两种数据库共同实现的部分可以从 [HistoryCatalog](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-history/src/catalog/contract.rs) 看见。调用者要求的是 `branch_snapshot` 或 `commit_branch` 的结果。`PackPersistence` 负责定位、发包。engine 的 persistence 实现这些接口，把数据库游标留在里面。至于如何交出一份可复制的 SQLite 主文件，那是特定后端的能力。

## 既然写 SQL 已经排了队，为什么还要 publish lane

按下面的顺序执行，每一条语句都可以完美串行。

```text
1  Alice 读 head，得到 H0
2  Bob   读 head，得到 H0
3  Bob   写 head = H1
4  Alice 写 head = H2，H2 只考虑了 H0
```

结果仍然错了。Bob 的提交被跳过去了。问题跨越了两条甚至多条语句，Alice 在第 1 步得到的判断到了第 4 步已经过期。

最简单的修法是把整个提交锁起来。如果 Alice 还要分块、压缩几 GiB 数据，Bob 改一行也得陪她等。LayerFS 把昂贵的工作尽量往前移。

```text
A   构造 / Save / 先合并   [核对 head → 必要的合并 → 条件推进]   install
B   构造 / Save / 先合并                                  [核对 …]
```

方括号里的 publish lane 保护同一目标的核对与推进。后端能把它们合进一次事务，也能持有 lane 跨过几个短调用。Save 仍然有自己的写库成本。最终条件更新还要检查读过的 head，不能因之前持有过锁就无条件覆盖。[第 16 课](/blog/layerfs/publish/)会把重查后几种选择拆开。

### 现在有 100 个提交，能快多少

试着挑战「把分块和压缩移出锁就能线性扩展」这句话。给定一组**假设值**，所有人同时开始，每人构造 90 ms，进入同一条分支的发布段 10 ms。先给他们足够多的 CPU，忽略其他排队、合并和安装，每人只进一次发布段。

- 若两步都在同一把锁里，最后一个人离开需要 `100 × (90 + 10) = 10 000 ms`。
- 若构造全能重叠，最早 90 ms 后开始发布，最后一个也得等到 `90 + 100 × 10 = 1 090 ms`。理想状态下这条分支持续每秒能放行 100 次。
- 若构造加速到 9 ms，最后完成时间变成 1 009 ms。构造提速十倍，这一批只省 81 ms。

这个模型故意乐观。很多人基于同一个旧 head 构造，排到自己时恰恰更可能要补做合并。那 10 ms 也会变长。去看线上慢提交，我会先把**等着进、进去后占多久、进去前已经做了多少无用功**分别计时。一个笼统的「SQL 慢」还不足以决定该加 CPU、拆分支还是缩短临界区。

再换成十条彼此独立的分支。PG 上的分支键给了并行机会。如果所有人仍在争同一个本地 SQLite 写者，只把分支名分散到十个字符串上，物理写入依旧排队。这正是上一张表能帮你排除的一种扩容方案。

## 提交成功后拔掉什么

只看本机 SQLite Store。WAL 让数据库先把新页追加到日志，读者将主文件和自己能看见的已提交日志一起读。LayerFS 当前的 Normal 配置使用 `synchronous=NORMAL` 和 `wal_autocheckpoint=0`。

**只结束写进程。** 成功的 COMMIT 已经能让后来的读者看见结果。操作系统还在，内核缓冲和 WAL 仍然可用，数据库能跨普通应用进程崩溃恢复已提交的事务。

**突然断掉整台机器的电源。** 上一步的推理用到了「操作系统还在」。NORMAL 没要求每次提交都把日志同步到稳定介质。整机崩溃或断电可能丢失近期事务，即便当时能从另一条连接读到它们。[SQLite 同步级别](https://sqlite.org/pragma.html#pragma_synchronous)

**只拿走主数据库文件去恢复。** 已提交页可能仍在 WAL 里。这里少的又是另一项保证。先看下面两种动作谁能给你一份适合交接的文件。

| 操作 | 它要完成的事 | 做完之后 |
| --- | --- | --- |
| [checkpoint](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/docs/architecture/engine/store/sqlite.md#L211) | 把可以搬回的 WAL 页复制到主库，长读事务可能限制进度 | 库可以继续开放，下一次写又能生成日志。常规检查和 PASSIVE 等工作由后台连接负责 |
| [seal](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-persistence/src/backend/sqlite/lifecycle/seal.rs) | 独占收尾，消耗唯一会话，协调写者、完成检查点、关闭连接、核对侧文件 | 记录主文件身份、长度等交接事实。活跃共享库不能随意这样处理 |

关掉自动 checkpoint 后仍有后台工作。做过一次 checkpoint 也不能证明此刻拷走主文件就完整。反过来，seal 解决交接，不能倒推出先前每次 Normal 提交都承诺断电存活。

### 如果需求改成「收到成功就必须经得起断电」

我会先向提出者确认，丢掉的是供电，还是连承载 Store 的整块盘也丢了。前者可以讨论本机稳定介质，后者必须有另一份可恢复的数据。

只看前者，设想给 SQLite Store 加一种更强的配置。打开[实际生效的 profile](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-persistence/src/backend/sqlite/session/profile.rs#L17)，再读 [SQLite 对 WAL + FULL 的说明](https://sqlite.org/pragma.html#pragma_synchronous)。一个候选做法是在所需的写连接上启用 FULL 并读回，接受提交时多等同步的代价。还得说明文件系统和设备确实兑现同步请求，并审查建库、换文件时的目录持久性。这里讨论改造，当前 Normal 没有给出这份保证。

画一条恢复时必须走通的链，`blue → Commit → 树 → 文件对象 → 解码依赖`。如果把 pack 移到另一种存储，一味加强 head 那笔 SQL 的同步，恢复后就可能只剩一个指向缺失对象的 head。必须先让整条依赖链满足所承诺的故障条件，再确认历史。回过头看[第 6 课](/blog/layerfs/objects/)的子先于父，这回还要问「孩子在什么故障下仍然能读到」。

如果再要求整块盘丢失也能恢复，就要另谈副本或备份的落点、恢复到哪个时间、谁验证恢复出的对象。每晚备份只能把承诺推进到最后一份可用备份，不能直接继承每次 Commit 的成功时间。

## 如果拔掉的是回复那根线

这次换回 PG。服务器可能已经执行 COMMIT，客户端却只收到连接中断。对照开头排队的线程，两边都还没看到成功，只有后者可以确定自己的 SQL 尚未开始。

[UnknownOutcome](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/docs/architecture/engine/store/README.md#L219) 会使会话进入 quarantine。实现隔离不可靠连接、释放相应占用，避免再用它给出含糊的结果。重开一个干净会话可以继续查证。用 attempt、历史和恢复记录判断上次是否生效。别人可能又提交过，只看最新的 head 也不够。没有证据时不能自动重放。

最后看一眼空间。对象持续追加，移除分支首先改变的是可见性。GC 要从保留的历史和仍受保护的使用者出发，顺着逻辑引用以及上一课的 PREFIX 依赖标记。SQLite [compaction](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/docs/architecture/engine/store/sqlite.md#L267) 可在同目录另建临时库，重建需要的部分，校验后再换入。这又要求额外空间和独立的恢复步骤。

所以开头那两万次写究竟由谁照管？下一课打开每个 Workspace 自己那份 SQLite，你会看到一组和本课几乎相反的设置。

---

[← 第 10 课](/blog/layerfs/packs/)　·　[全部课程](/blog/layerfs/)　·　[第 12 课 →](/blog/layerfs/overlay/)
