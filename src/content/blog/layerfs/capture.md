---
title: "提交到一半又写了 14，这次到底保存几？"
description: "调整一次写入的先后，跟踪 Capture 如何封存旧代。顺着 mem::take 和 CapturedReader 找出哪一刻固定了提交输入。"
date: 2027-01-01
order: 15
authors: [maokaihe]
tags: [LayerFS, Rust, "fully AI"]
---

<link rel="stylesheet" href="/static/layerfs/reading.css">
<script type="module" src="/static/layerfs/course.js"></script>

[全部课程](/blog/layerfs/)　/　第 15 课，共 20 课

从 `limit=10` 开始。一个程序写入 12。你按下提交。命令还没返回，程序又写入 14。等提交成功，重新 `cat` 读到 14。现在从另一个终端读 blue，应该是几？

先把可能引起歧义的条件去掉。只有这一个工作区在写，没有远端竞争，两次修改都成功到了 Overlay，第二次写入也在命令返回之前完成。这个问题**仍然有两个答案**。

```text
甲    写 12    发起 Commit    写 14    捕获          提交返回
乙    写 12    发起 Commit    捕获     写 14         提交返回
```

甲得到 14，乙得到 12。区别只在「捕获」这一个词的位置。我们要找的就是代码中把它钉住的那几行。

## 先让两条时间线走到同一个位置

在下图选「14 在捕获后写入」，走到「安装新根」。保持步骤不变，把选项切到「14 在捕获前写入」。盯着挂载和 blue 两栏。

<div class="lfs-lab" data-lfs-capture hidden></div>

两次的挂载都显示 14。换了的是本地基底和 blue。若不运行交互，直接看乙的几个时刻就能发现哪一步容易误判。

| 乙的时间线 | 挂载 | 本地基底 | blue |
| --- | --- | --- | --- |
| 捕获了 12，第二次写入已生效 | 14 | 10 | 10 |
| 根据捕获结果构造完对象 | 14 | 10 | 10 |
| 分支发布成功，还未安装 | 14 | 10 | 12 |
| 工作区装好新根 | 14 | 12 | 12 |

第三行三个数各不相同。它们分别回答此刻程序能读到什么、本地修改从哪一份树继承，以及另一位读者从分支能拿到什么。即使最后再做 `branch publish`，主线也只能得到当时已经进 blue 的 12。

## 为什么不能在收到命令时立刻画线

程序做了一次写入，这几个事件可能分开发生。应用调用返回，内核把脏页交给服务，工作区变更生效，服务尝试回包。再加上后台写者，连 shell 退出也不等于这些事全结束了。

先处理还在内核的那部分。[第 5 课](/blog/layerfs/visibility/)里 macOS NFS 在捕获前 flush 卷，FUSE writeback 路线做 drain，默认 FUSE 没开启同一种普通写回缓存。要是业务要求「一整个构建步骤都进本次提交」，需要让应用自己在约定的位置停写，等参与的写者都到齐。一次 flush 管不到稍后才开始的工作。

再处理已经进了工作区、还没结清回复的那部分。假设 active 是 4，revision 是 31。A 把 12 发布后拿到票据 T，C 请求捕获，B 稍后来写 14。

```text
A   发布 12，revision=32，拿票 T ── 尝试回复 ── 结算 T
C          请求 capture，发现 T ── 等待 ─────── 封住 4
B                       请求写 14 ─── 等待 ───────── 写进 5
```

C 现在有两个相反的要求。

- 它得让 A 进来交还 T。若 C 抱着保护状态的 Mutex 一直睡，A 就交不回来。`Condvar::wait` 等待时释放锁，醒来后重新获得锁并检查条件。
- 它又不能让后来的 B、D、E 永远抢在前面发新票。否则只要写入够密，等到所有票据结清的那一刻就可能永远不来。

[behind_frontier](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-store-service/src/workspace/owner/state.rs) 里把这两件事拆开。看下面两个 match 分支。

```rust
ServiceClass::Mutation => self.captures_waiting != 0 || self.mutation_holds != 0,
ServiceClass::Source => self.installs_waiting != 0,
```

第一行让后来的修改在等待中的 Capture 后面排队，还票的清理动作仍能继续。这条让「以前的请求」变成有限集合的分界，就是这里的 frontier。第二行是下一课的伏笔。装根之前，另一批需要暂时让路的是想借基底的读者。

还要留意 [capture_ready](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-overlay/src/generation/capture.rs) 的返回类型。`Ok(false)` 可以等，`Err` 表示这次不具备合法前提。失败后的折回尚未完成会让它等待，已有捕获占用时 Overlay 本身能返回 `CaptureInFlight`。最终 `capture` 还会检查待结票据和打开期间发生的特定替换，可能拒绝为 `RenamedWhileOpen`。不能把所有失败都放在循环里重复尝试。

## 真正画线的四句赋值

等 A 的票还了，B 还在后面。[capture 的状态更新](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-overlay/src/generation/capture.rs#L51)做了这些动作。

```rust
current.captured = Some(state.active);
current.captured_revision = Some(state.revision);
current.active = crate::Generation(next);
current.sealed_inodes = std::mem::take(&mut current.dirty_inodes);
```

第一句记住 generation 4，第二句记住 revision 32。即便稍后有 revision 33，也无法改写这里记下的 32。第三句让 active 走到 5。最后一句很适合手动代值。假如旧 `dirty_inodes` 为 700，`mem::take` 把 700 作为返回值交给 `sealed_inodes`，原字段换成默认值 0。目录项计数也这样转移。

700 个 inode 可能只有名字变了，也可能装着几 GiB 新内容。**这几句都不需要复制那 700 行。** `base_root` 也暂时没换。现在 B 可以写进第 5 代，后台构造用捕获记录中的 engine、generation、revision 和 base_root 去看第 4 代。`status` 若只看刚清零的 dirty，就漏掉了尚未安装的 sealed 修改。

## 另一台机器没有这份 SQLite

捕获够快，原因是它只固定输入。要让另一台机器也能把这个目录读出来，仍得把输入翻译成一棵独立的不可变树。

顺着 [captured.rs](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-store-service/src/workspace/commit/captured.rs) 拿到 `CapturedReader` 和管理临时记录的 `OperationOwner`，再到 [CapturedNamespace](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-vfs/src/construction/driver.rs)。这里若随手拿「当前挂载」读文件，乙的 14 就会混进本该保存 12 的提交。构造者按索引和键顺序分页，每页最多 1024 行，run 以不超过 128 KiB 的窗口供给，访问工作区时每次都是独立的短 job。

给它三种不同的文件，估计需要读多少旧数据。

| 修改 | 构造时能直接复用什么 | 需要新做的事 |
| --- | --- | --- |
| 给一个 10 GiB 文件 chmod | 旧文件的内容根 | 更新相关元数据和树页 |
| 小文件把 10 改成 12 | 未覆盖的基底字节 | 拼好整份 WholeFile |
| 大文件替换一小段，前后都分块 | 外围 extent 和未动子树 | 编制编辑计划，切分、拼接并平衡接缝 |

全新文件从完整 runs 构造，符号链接编码目标，目录更新名字绑定，再把 inode 页接到 FilesystemRoot。子对象先定稿。依赖、缓存、Git 忽略文件乃至纯时间变化也可能进入候选。用 `git status` 的文件数估算工作量，会把上面三种都算成「一个」。

[producer](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-store-service/src/workspace/commit/producer.rs) 和 [pipeline](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-store-service/src/workspace/commit/pipeline.rs) 让构造与 Save 重叠。每次 Commit 一个构造生产者，消费跟不上时有限队列让上游停一下。假如生产者要回读刚造的孩子，孩子还在自己没发送的批次里怎么办？先交出待发批次，再沿同一顺序向 Save 请求读取。否则它会等一个只有自己才有机会交出去的对象。

## 同样回答 UpToDate，为什么有时还得安装

第一种情况，工作区从未改动，基底、绑定、head 和 base Layer 仍匹配，没有待解决冲突和待收尾状态。早期检查就能省掉 Capture、Save、lane 和 install。

第二种情况，有过修改，构造完才发现候选根和当前有效根一样。历史可以不增加 Commit，本地却已经有一代被封存，仍得安装并处理旧代。只把可见字符改回原样未必能进这个分支，mtime 可能变了，[第 8 课](/blog/layerfs/extents/)里也有另一份等价字节映射。[提交阶段详表](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/docs/architecture/engine/commit/README.md#L100)

回到乙。提交成功后，14 还只在本地。现在结束工作区能不能顺手把 14 也存下来？[生命周期文档](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/docs/concepts.md#L36)区分 Clean End 和 Discard End，前者遇到未提交状态拒绝结束，后者允许丢弃。**End 绝不隐式 Commit。** 当前 CLI 的 `workspace unmount` 会丢弃未提交修改。关闭入口、摘下挂载、回收资源也可以各自完成。要保留 14 得再提交，并核对结果。

还有一个更难收场的乙。第 4 代改文件头，第 5 代只改末尾，构造到一半读 Store 失败。若直接扔掉第 4 代，文件头也丢了。下一课会看系统怎样分清「确定没发出去」「已经发出但本地安装失败」和「连发没发出去都不知道」。

---

[← 第 14 课](/blog/layerfs/requests/)　·　[全部课程](/blog/layerfs/)　·　[第 16 课 →](/blog/layerfs/publish/)
