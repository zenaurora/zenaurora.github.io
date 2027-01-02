---
title: "SQLite 回滚了，谁来撤销 Rust 里的句柄 9？"
description: "一次 CREATE 同时改了目录表和内存中的 OpenState。手推两次 insert，再看 Overlay 为什么用短事务、内存日志和后台回收。"
date: 2027-01-01
order: 12
authors: [maokaihe]
tags: [LayerFS, Rust, "fully AI"]
---

<link rel="stylesheet" href="/static/layerfs/reading.css">
<script type="module" src="/static/layerfs/course.js"></script>

[全部课程](/blog/layerfs/)　/　第 12 课，共 20 课

做一次创建并打开文件的请求，内核希望拿到新文件和一个可用的句柄。假设分到的 serial 为 42，句柄编号是 9。先设计一个失败现场。下图是为了讨论回滚而安排的假想执行顺序，省去了其他表和中间步骤。

```text
                  SQLite                   内存 OpenState
开始              名字不存在                无句柄 9
写入              fs_entry[x] = 42         files[9] = 42
最后一条 SQL 失败  ROLLBACK                 ?
```

SQLite 知道怎么撤销左边那项。右边是 Rust 进程里的一张 map，数据库连它的存在都不知道。如果把这张表留在失败前那一刻，后续请求就可能凭一个本应不存在的句柄找到 42。

这里有两种看上去都很自然的设计。第一种，把所有打开状态也写进 SQL。第二种，每个操作开始前复制一份内存表，失败就换回去。第一种会让频繁的引用变动也走数据库。第二种假如有十万个打开项，一次只涉及两个名字的改名也得复制十万项。LayerFS 已经为打开状态选了内存表。能不能只记住碰过的那几个键？

## 看一眼 insert 的返回值

打开 [JournalMap](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-overlay/src/open/journal.rs)。先别管其他方法，`put` 只有两句。

```rust
pub fn put(&mut self, key: K, value: V) {
    let before = self.rows.insert(key.clone(), value);
    self.undo.push((key, before));
}
```

用过 Rust 的 map，多半写过 `map.insert(k, v);` 然后扔掉返回值。这里恰好需要那个值。返回 `None` 表示写之前没有这个键，返回 `Some(old)` 表示挤掉了 old。只要有它，就能把这一步倒过来。

现在在同一个 job 里模拟两次更新同一键。仍用 9，只是为了让顺序显眼。

| 操作 | rows[9] 的新状态 | undo 末尾追加 |
| --- | --- | --- |
| 开始 | 不存在 | 空 |
| put(9, 42) | 42 | (9, None) |
| put(9, 43) | 43 | (9, Some(42)) |

如果 job 失败，该先拿哪一条？从第一条开始会先删掉 9，然后把 42 塞回去，和我们进函数前的空表对不上。[rollback](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-overlay/src/open/journal.rs#L27) 的关键恰好是最后的 `rev()`。

```rust
for (key, before) in self.undo.drain(..).rev() {
    match before {
        Some(value) => { self.rows.insert(key, value); }
        None => { self.rows.remove(&key); }
    }
}
```

`drain` 把条目从日志中取走，`rev` 让我们从最后一次改动开始撤销。先恢复 42，再删掉 9。成功时更便宜，`commit` 直接清空 undo。

### 同一个文件里的 amend 是个陷阱

`amend` 也让调用者改值，却只把 `(key, None)` 写进日志。按刚才的循环，失败后这个键会被删掉。为什么这里敢丢掉旧值？

因为调用者接受了更弱的条件。一个随时可以缺失、下次能重新查询的缓存项允许这样做。唯一的打开句柄凭据不允许。评审把 `put` 换成 `amend` 的优化时，先查「出错后删掉这项，谁能把它找回来」。光看正常路径，两个方法常常都能给出一样的结果。

## 怎样让两种回滚看起来像一次

[OpenState](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-overlay/src/open/state.rs) 维护打开文件、目录、引用等。一次 owner job 在成功路径上完成 SQL 变更并结束内存日志，失败路径上配合数据库回滚，把内存状态和票据一起恢复。要让另一个请求看不见中间状态，还需要一项条件。它不能在左边撤完、右边还没撤时闯进来。

这就是 [owner 的 State](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-store-service/src/workspace/owner/state.rs) 外面那把 `Mutex<State>` 的用途。看 [jobs.rs](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-store-service/src/workspace/owner/jobs.rs) 时把锁的范围画小一点，只覆盖**一个工作区的一次短 job**。

```text
持锁      根据现有行计算，需要基底数据，尚未改动
释放      从 Store 取缺失内容
持锁      再判断，写入本地行，形成回复凭据
释放      编码回复或继续计算
```

一个 job 最多一个本地事务。纯读可以不显式 BEGIN，一条恰好位于末尾的 inode 更新可以让 SQLite 自动提交，一般修改到第一次写时才 `BEGIN IMMEDIATE`。这里仍有本地 SQLite 操作。刻意移出去的是等 Store、跑子进程、构造完整 Commit 这类可能很长的事。

还记得[第 3 课](/blog/layerfs/ports/)的 `Needs` 吗？如果第一趟发现缺少基底事实，就先不改，离开 owner 去拿数据。第二趟回来，才在同一把锁内判断和发布。闭包限定了谁能借用状态，闭包里面有没有偷偷等待远端 I/O，还要看代码。

## 为什么四个工作区要有四份数据库

假如四个 Agent 都在解压依赖，每个要创建数万个文件。让每次 CREATE 都排进第 11 课同一条写队列，其他三人就得为一个完全看不见的私有名字等候。

daemon 的 [roster](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-store-service/src/workspace/owner/roster/startup.rs) 启动时建好一份空 schema 模板，关闭连接并记下文件事实。每次新挂载分配 namespace，把模板复制到独立的 SQLite 文件，记住设备号、inode 和链接数。首次 owner job 绑定 `base_root`，同时核对 route 的 namespace、engine 和 incarnation，防止上一次挂载迟到的请求误入新实例。

复制的只有空表结构。项目依赖还在共享的不可变根里。用硬链接替代这次复制会怎样？第一个写者直接把另一工作区也在用的 inode 改了。这里恰好是我们希望两份文件彻底分开的地方。

### 给这次选型找四个对手

把需求固定住，才方便比较。一个 Agent 正在解压 8 万个依赖文件，另一个刚打开空工作区。前者要按目录续读、跨目录改名、在提交期间继续写，失败的 CREATE 还得撤回句柄。两边都允许在 daemon 崩溃时丢掉未提交状态。

| 试着这么做 | 能省下什么 | 请在纸上补完这一处 |
| --- | --- | --- |
| 纯内存 `HashMap` | 点查和插入路径短，免去 SQLite 连接和文件 | 怎样稳定地按名字从上次位置续读？加有序索引以后，怎样一起回滚？8 万项都常驻时由谁限额？ |
| 每人一个原生临时目录 | 目录操作、打开文件的寿命能借用宿主内核 | 基底里还有未落地的名字，删掉其中一个如何防止它重现？怎样冻结旧内容给提交，同时允许原 fd 继续写？ |
| 共用一份 SQLite，每个键加 Workspace ID | 少了很多文件和连接，便于统一管理 | 两个互不相干的 CREATE 还能同时进入写事务吗？一个长期占住写者时，另一个人的延迟会怎样？ |
| 用 RocksDB 实现有序键值表 | 可以按访问模式直接设计键的前缀和顺序 | 请写出「目录、名字、代」和「inode、代、偏移」两套键，说明一次覆盖式 rename 需要原子检查并修改哪些键，还要协调哪个内存对象 |
| 现有的独立 SQLite | 每个工作区能独立写，多张有序表共享一次本地事务 | 仍要处理模板、连接、文件清理和 `OpenState` 回滚。没人替整个 daemon 管住资源总量 |

假如只做几十个点查、整个工作区有严格的小上限，我愿意先试内存表。要是业务要求重启后原地续写，眼前五个方案都得重新回答「崩溃时还有哪些东西只存在内存里」。特别是刚才的句柄 9，换一套数据库并不会让内核与服务进程自动达成新协议。

### 为什么把并发数调到一万不算容量设计

在 [OwnerConfig](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-store-service/src/workspace/owner/jobs.rs#L18) 能看到默认值 16。再走到 [daemon 的启动点](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-daemon/src/application/startup/lifecycle.rs#L126)，实际传入的是 `DaemonLimits.namespaces`。前一个数是库默认值。达到所配置的准入上限后，新工作区可能拿到 `AdmissionFull`。

再读[资源限制表](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/docs/architecture/engine/overlay/README.md#L192)。一个写窗口限制的是一次 job 处理多少字节。另有一种增长根本不需要写字节。让每个 Agent 遍历许多文件，内核暂时不归还 lookup 引用。按文档对仅保留 lookup 的一行连树开销约 50 字节的估计，每个工作区 2 万个这样的引用，一万份就是约 100 亿字节，约 9.3 GiB。这里还没算一页用户数据。

所以我会分开数已挂载数量、活跃任务数量和未归还引用。前两项相同，两批任务一批顺序读一个大文件，一批反复扫目录，内存曲线可能很不一样。等到 [FORGET](/blog/layerfs/mounts/) 到达，第二批才有机会放掉这些引用。

## 同样用 SQLite，为什么这份可以关掉同步

比较[启动配置和读回检查](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-overlay/src/backing/profile.rs)。设置 PRAGMA 以后，代码会再问连接实际生效的值，不符合就拒绝。Mac 上应用请求 WAL 却得到 delete 的情况，已经说明了「发出去」和「已生效」的距离。

| Overlay 设置 | 放在热路径上的理由与代价 |
| --- | --- |
| `journal_mode=MEMORY` | 回滚日志在内存，主数据库仍是文件。普通失败可撤销，进程消失后不能依赖它恢复 |
| `synchronous=OFF` | 不为每次私有写等稳定介质，工作区随时可能丢失 |
| `locking_mode=EXCLUSIVE` | 一个所有者持有连接，无需给别的进程并发编辑 |
| `page_size=4096`、`auto_vacuum=NONE` | 页可以复用，删除一批行后文件大小未必回落 |
| `mmap_size=0`、`temp_store=MEMORY`、`foreign_keys=ON` | 控制内存路径和约束检查，busy timeout 为 0 |

`cache_size` 用负数表示 KiB 目标。假设每条连接目标 4096 KiB，16 份合计就是 64 MiB。另有语句缓存、打开引用和脏页，别拿这个估算去限制整个进程的 RSS。

这样再看开头的故障就有两种答案。某条 SQL 在运行时失败，进程还在，SQL 回滚和 Rust undo 能一起把状态还原。若整个服务进程消失，两个内存日志也一并消失。未提交的工作区本来就没有跨这次崩溃恢复的承诺。需要留给明天的版本要交到历史 Store。

## Commit 用完的临时行，谁来删

还有一类容易误认成历史的表叫 [commit_record](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-overlay/src/custody/operation_record.rs)。构造树时，算法可能暂时需要大量硬链接的对应关系，用 `(operation, file_scope, kind, key)` 给这些临时记录寻址。窗口最多 64 行，批量有 65536 字节预算。

假设一批要插入两个键，第一个要求原来不存在（Missing），第二个要求旧内容正好是给定字节（ExactBytes）。第二个对不上，整个 apply 返回带索引的 NotApplied，第一个键也不改。释放 OperationOwner 后，这些临时索引就可以安排清理。

[后台回收](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-store-service/src/workspace/owner/reclaim/step.rs) 同样要拿工作区锁。它从 `cleanup_task` 做一小步，给前台让位，再处理下一步。安装后的旧代、失败后要折回的修改、操作记录、无引用字节各有去处。结束挂载时则能直接处置整份临时文件。若 job 或维护代码 panic，捕获后会标记当前 Workspace 为 broken，关闭连接，拒绝让后续请求继续使用这份状态。

句柄 9 的例子到这里才算完整。普通失败知道该怎样倒回去。遇到无法再相信状态的一次 panic，安全的处理是让这个工作区停下。隔壁三个 Agent 还有各自的连接和锁。

---

[← 第 11 课](/blog/layerfs/store/)　·　[全部课程](/blog/layerfs/)　·　[第 13 课 →](/blog/layerfs/generations/)
