---
title: "四个 Agent 都交卷了，main 上的 ok 能证明什么？"
description: "从限额 10 出发，推演移动、冲突、抢先发布和合并恢复。最后拿同一个工作负载对比 Git、快照、容器层与 README 的两组数字。"
date: 2027-01-01
order: 20
authors: [maokaihe]
tags: [LayerFS, Rust, "fully AI"]
---

<link rel="stylesheet" href="/static/layerfs/reading.css">
<script type="module" src="/static/layerfs/course.js"></script>

[全部课程](/blog/layerfs/)　/　第 20 课，共 20 课

还记得课程目录里那两行输出吗？

```text
$ layerfs file read book/race main /conf/limits.txt
1  limit=11
$ layerfs file read book/race main /out/report
1  ok
```

假设这两次读取期间 main 没动。如果这是上线前的最后一次检查，我还不会批准发版。这里缺少一个能把两行输出连起来的事实。要把它找出来，得退回到四个人刚打开工作区的那一刻。

| 谁 | 绑定的分支 | 打开时读到 | 要做的事 |
| --- | --- | --- | --- |
| Alice | team | `/limits.txt` 中是 10 | 改成 12 |
| Bob | team | `/limits.txt` 中是 10 | 移到 `/conf/limits.txt` |
| Chao | team | `/limits.txt` 中是 10 | 改成 8 |
| Dana | build | `/limits.txt` 中是 10 | 记录构建结果，先发布报告 |

这次先让四人都完成本地修改，再按指定顺序提交。四个挂载同时存在，我们只控制谁先提交。这样能复现一种并发交错，不能用来估算四人的并发吞吐。

## 起点一定得是 10

沿用[第 1 课](/blog/layerfs/tour/)里的 `demo`、环境变量和 Store book。用最初的原生目录另建项目 race。原生目录仍是 10，api 的主线已经是 12。如果直接从 api 的主线开始，Alice 就没有做预定的内容修改。

<details>
<summary>从这节课直接开始，怎样准备一份全新的隔离目录？</summary>

使用 2.0.2 CLI 和配套 daemon，选支持的本地盘，在同一个 Bash 或 zsh 会话执行。新开临时环境时才使用这段。后面的 `--host` 会在本机执行命令，只操作自己创建的示例数据。

```bash
demo=$(mktemp -d "$HOME/lfs-race.XXXXXXXX") || exit 1
export LAYERFS_ROOT="$demo/root" LAYERFS_CALLER=reader
mkdir "$demo/src"
printf 'limit=10\n' > "$demo/src/limits.txt"
layerfs home init
layerfs store create book
```

</details>

确认 race 和下面四个挂载名都没有占用。如果遇到文中没有预告的失败，先保留现场。这里有几次故意安排的拒绝，适合分段执行。

```bash
layerfs project init book/race "$demo/src"
layerfs file read book/race main /limits.txt
layerfs branch fork book/race team main
layerfs branch fork book/race build main
for who in alice bob chao; do
  layerfs workspace mount book/race team --host --name "$who"
done
layerfs workspace mount book/race build --host --name dana
```

第一条读取应当是 `limit=10`。四个挂载都从同一棵树出发。为了让实验足够轻，Dana 只写一行 `ok` 模拟报告，没有运行真正的构建。几 GiB 的编译产物留给后面的设计题。

```bash
layerfs workspace exec host:alice 'echo limit=12 > limits.txt'
layerfs workspace exec host:bob 'mkdir conf && mv limits.txt conf/'
layerfs workspace exec host:chao 'echo limit=8 > limits.txt'
layerfs workspace exec host:dana 'mkdir out && echo ok > out/report'
```

现在四个人都能在各自目录里看见自己的成果。若直接从 team 历史读，文件还叫 `limits.txt`，值为 10。想想[第 1 课](/blog/layerfs/tour/)为什么有两条不同的读命令。此刻每个人都只是完成了第一种写入。

## 第一轮，Bob 没写过 12，他能提交出 12 吗

先让 Alice 提交。她的捕获结果把原文件从 10 改成 12，team 到达 A。Bob 的挂载不会跟着移动。此时在 Bob 那里 `cat conf/limits.txt`，他自己的版本还是 10。

```bash
layerfs workspace commit host:alice -m raise
layerfs workspace commit host:bob -m move
layerfs file read book/race team /conf/limits.txt
```

这轮 macOS 2.0.2 运行里，第二次提交显示 `merged true`，从 team 的新路径读到 **12**。要是只把两个文件最终的路径列在一起，这个结果会像是 Bob 猜到了 Alice 的修改。换成[文件身份](/blog/layerfs/inodes/)就容易得多。下面的 42 是示意编号。

```text
                    serial 42 的位置           serial 42 的内容
起点 L0              /limits.txt                10
Alice 的 A           /limits.txt                12
Bob 的捕获结果        /conf/limits.txt           10
合并结果 B            /conf/limits.txt           12
```

Bob 改的是目录绑定，Alice 改的是同一个 serial 的字节。捕获仍然正确地读了 10。得到 12 的地方是随后与 A 的合并。此时 team 已到 B，main 还在 L0，Chao 那份挂载仍能按旧名读自己的 8。

换个条件。如果 Bob 用复制再删除代替同一文件系统内的移动，复制品可能拿到新的 serial。上图的同一行身份推理就失效了。不能仅靠「最后有个同名文件」保证合并还能这样走。

## 第二轮，错误报告说改旧路径，打开却找不到

轮到 Chao。按顺序一条条执行，两次 `workspace commit` 都预期失败。先看第一次错误里的路径，再看挂载里的真实目录。

```bash
layerfs workspace commit host:chao -m lower
layerfs workspace exec host:chao 'ls; cat conf/limits.txt'
layerfs workspace status host:chao
layerfs workspace commit host:chao -m unedited
layerfs file read book/race team /conf/limits.txt
```

第一次 Conflict 报的是 `/limits.txt`。然而 Chao 的挂载里已经只有 conf 目录，`conf/limits.txt` 里能读到这段。末尾的 ID 做了缩写。

```text
<<<<<<< workspace
limit=8
=======
limit=12
>>>>>>> team@12e33a…
```

把上一轮的表多加一行。Chao 和 Alice 改的是同一 serial 的同一行，8 和 12 没有自动取舍的依据。Bob 的移动仍然可以成立。于是最早报告冲突的路径和装入合并结果后能打开的路径可以不同。

还有一个容易把人带错方向的观察。这轮短状态输出里出现过 `changes (none)` 和 `partial true`。如果你把「没有私有变更行」理解成「冲突已经解决」，下一条命令会立刻推翻这个判断。

- **本地基底**已经装入带 marker 的合并结果。第 13 课的 dirty 和 sealed 计数不负责统计基底里还有几个冲突块。
- **共享历史**仍然是 B。用 `file read` 查 team，读到 12，别的工作区不用一起看冲突符号。
- **待解决状态**仍在。Chao 没改文件就第二次提交，[完整 marker 检查](/blog/layerfs/merge/)拦住它。这次报告的路径是 `/conf/limits.txt`。

能继续编辑的本地目录在这里很有价值。若只有两份已经保存的分支历史，显式 `branch merge` 冲突时就该拒绝，不应把标记推给所有读者。

## 第三轮，Dana 只加了报告，为什么会挡住 team

```bash
layerfs workspace commit host:dana -m report
layerfs branch publish book/race build
layerfs branch publish book/race team
```

最后一条预期 Conflict。这一次没有人和 Dana 同时修改 `out/report`。为了判断冲突的来源，分别写出**如果直接把某棵树拿去发布**，主线会留下什么。

| 选择 | 配置 | 报告 |
| --- | --- | --- |
| 刚发布的 build，也就是主线 L1 | 旧路径，10 | 有 |
| 现在的 team，也就是 B | 新路径，12 | 没有 |

即使两边修改完全不重叠，直接采用第二棵树仍然会丢掉第一棵树的新增文件。`branch publish` 负责安全地追加一层。它没有在调用者背后替人决定一次新的合并。team 还没有吸收 L1，这次拒绝保护了 Dana 的工作。

现在假设三个人核对需求后明确同意选 11。只在确认冲突文件确实是上面的单行案例后，写回这一行。先提交 Chao 的解决结果 C，再把 main 合进 team 得到 M，最后发布 M。

```bash
layerfs workspace exec host:chao 'echo limit=11 > conf/limits.txt && grep -qx limit=11 conf/limits.txt'
layerfs workspace commit host:chao -m reconcile
layerfs branch merge book/race team main --detail
layerfs branch publish book/race team
layerfs file read book/race main /conf/limits.txt
layerfs file read book/race main /out/report
```

`grep -qx` 只验证这一行现在是 11。它没有证明新配置能运行。最后两条命令会回到课程开头，分别读出 11 和 ok。

把中间状态收在一起。每一行都假设前面指定的操作按预期结束。

| 时刻 | team | main | Chao 的挂载 |
| --- | --- | --- | --- |
| 准备完成 | L0 | L0 | 旧路径，8 |
| Alice 完成 | A | L0 | 仍是自己的 8 |
| Bob 完成 | B，新路径 12 | L0 | 尚未合并 |
| Chao 两次拒绝 | B | L0 | 新路径中有 marker |
| Dana 发布 | B | L1，旧路径 10 加报告 | marker 仍在 |
| Chao 解决 | C，新路径 11 | L1 | 新路径 11 |
| 合入 main | M | L1 | 不会自动追 M |
| 发布 team | M | L2 | 仍以 C 为已安装基底 |

这次 `--detail` 输出里，M 的 parent 是 C，`second_parent` 是 L1，`merge_base` 是 L0，`fast_forward=false`。第 2 课里两种节点前缀，到了这里恰好同时出现。Chao 的目录仍以 C 为基底。只从那里检查最终主线也会漏掉另一次合并。

核对完这次实验，确认四个挂载里没有其他想保留的工作，才执行下面的卸载。遇到与预期不同的结果，先别清理。End 不会替你提交。

```bash
for who in alice bob chao dana; do
  layerfs workspace unmount "host:$who"
done
layerfs workspace list
```

## 报告缺的那个字段

Dana 的起点是 L0，模拟报告生成时配置是 10，文件还在旧路径。最后 main 的配置是 11，路径也换了。合并器保住了报告文件，不能补做一次测试。

假如真的要把这套流程用于发版，我会让报告明确写出 `tested_root`，也就是实际运行时所用的不可变输入树根，另记工具版本和测试命令。这是给构建系统的设计建议，示例命令没有自动生成这个字段。

这里还得处理一个小循环。把报告本身写回被测树，树根就变了。可以先把待验证的版本固定下来，在干净的工作区运行，把证明单独留在外部，按输入根关联。或者清楚定义测试只覆盖哪一棵输入子树。发布会重新处理 mtime，若要求覆盖的是交付时的完整根，就要对实际交付的那一根验证。只拿两份文件的文本相同来代替这个决定，可能误判那些会读取路径、时间或构建缓存的程序。

## 如果改用别的工具，哪一步要自己做

保留同一份考题。四个人从带依赖的目录起步，各自写入，最后要解释 42 的移动、8 与 12 的冲突，以及报告的归属。先看各方案最擅长的那部分。

| 方法 | 从哪里共享 | 放回这次实验会怎样 |
| --- | --- | --- |
| Git 和 [worktree](https://git-scm.com/docs/git-worktree) | 共用对象库，工作树有各自的检出与索引 | Git 能三方合并跟踪内容，通常每份工作树用不同分支。忽略的构建目录不会因为一次 Git commit 自动出现在另一份检出 |
| UnionFS 一类联合视图与 [OverlayFS](https://docs.kernel.org/filesystems/overlayfs.html) | 多层逐名查找，OverlayFS 可共用 lower，各自用 upper，删除用 whiteout | 可以廉价隔开四份写入。典型首次修改下层文件会触发 copy-up，实际复制成本取决于后端和优化。导出四份差异之后还得另定历史、冲突与发布策略 |
| [Btrfs 快照](https://btrfs.readthedocs.io/en/latest/Subvolumes.html) 与 [reflink](https://man7.org/linux/man-pages/man2/ioctl_ficlonerange.2.html) | 快照共享已有 extent，reflink 可让文件范围共享已有物理存储 | 从同一份依赖克隆很合算。四个进程独立下载完全相同的新块，光靠克隆机制不会自动识别相等内容 |
| [ZFS](https://openzfs.github.io/openzfs-docs/man/master/7/zfsprops.7.html) 快照与 clone | 数据集快照保留旧块，可写克隆继承数据。压缩与 dedup 有各自的设置和成本 | 可分离写入和保留旧状态，是否启用内容去重另查配置。块级恢复也不能自动决定 8 和 12 哪个适合业务 |
| [OCI 镜像层](https://github.com/opencontainers/image-spec/blob/main/layer.md) | 层用有序文件变更集表达增加、替换和删除，层 blob 可复用 | 适合分发起点。按顺序应用两个都替换 limits 的层会产生覆盖语义，缺少这里期待的三方冲突决定 |
| [try](https://github.com/binpash/try) | 命令先在覆盖视图运行，事后审查、应用或丢弃副作用 | 适合先看看安装脚本会改什么。要长期保存四条可继续分叉的共享历史，还得另配历史管理 |
| [Apiary](https://www.usenix.org/conference/usenix-atc-10/apiary-easy-use-desktop-application-fault-containment-commodity-operating) 与[虚拟分层文件系统](https://www.usenix.org/legacy/event/lisa11/tech/full_papers/Potter.pdf) | 利用共享底层与应用私有状态控制桌面应用故障的影响，分层镜像也可复用公共软件 | 把问题转回运行时隔离与复用。这里还要求跟踪文件身份、显式发布和继续合并有分歧的工作 |

有一个工作负载特别适合把「共享已有块」和「认识新写入的相同内容」分开。先让四人从同一个已经安装好依赖的目录克隆，再换成从空目录开始，四人各自解压相同的依赖。第一轮有共同的物理祖先，extent COW 已经能省下很多。第二轮是独立写入，仅靠克隆无法比较内容。同一 Store 的 CAS 有机会认出相同对象，代价是读取、构造、查重和存储管理。若底层另外开了去重或压缩，也得算进对照条件。

如果我们只要临时跑一次任务，结束就丢，现有快照或 reflink 很值得先选。需要保留依赖、忽略文件和中间结果，还打算让后来的 Agent 从任意一次工作继续分叉，再把 LayerFS 的导入、冷读、构造、发布和合并开销一起拿来比较。两种方案都得独立解决报告和被测版本的关联。

## 重算 30.1 倍，先选分母

[README Results](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/README.md#results-20) 写明了测量条件，SQLite Store，release 构建 `c85cef5569`，每行一个样本。它和本系列固定的源码提交不同。下面的数字按原报告复算，测量环境以报告为准。

[fs-storage 的 M09](https://layerfs.ai/benchmarks/fs-storage/) 把同一份 S1 node_modules 导入同一 Store 的十个项目。原始量 4984.56 MB，共用 Store 后合计 165.56 MB。如果同事问「我们把十份独立 Store 合并，是不是还能再省 30 倍」，先写出两道除法。

```text
十份原始目录 / 共享 Store      4984.56 / 165.56 ≈ 30.11
十份独立 Store / 共享 Store    1643.03 / 165.56 ≈  9.92
```

一个项目独立存放约 164.30 MB。第一行混合了压缩、去重和表示开销。第二行用独立 Store 的估算做基线，更接近同事真正想问的「共享」收益。这里十份内容高度相似，换成十份互不相关的加密包，很难照搬这个倍率。这组数字量的是字节，也没有告诉我们要多长时间。

## 重算 51.1 ms，先决定何时按秒表

[fs-workspace-lifecycle 的 B2](https://layerfs.ai/benchmarks/fs-workspace-lifecycle/) 在 x86_64 WSL2、原生 Docker 环境里测了一次小改动。下表单位均为 ms。

| 已有 Branch 数 | Mount | Exec | Commit | Unmount | 总计 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1 | 31.0 | 40.2 | 30.8 | 8.3 | 110.3 |
| 100 | 49.7 | 44.4 | 26.1 | 4.7 | 124.9 |
| 1000 | 51.1 | 43.0 | 36.0 | 5.2 | 135.3 |

第一列是项目里**已经存在的 Branch 数**。把这一列改写成「并发挂载数」，就会从这份数据里读出一个从没做过的实验。

只算 Mount，`51.1 / 31.0 ≈ 1.65`。整轮算 `135.3 / 110.3 ≈ 1.23`。README 的 1.6 是粗略显示，不能当严格上界。最后一组另有 38.5 秒准备时间没有计入。对反复复用项目的服务和一次性作业，这段时间权重完全不同。报告标明缓存未受控，时间仅供诊断。每格一条观察，不能据此估计可信的 p95、方差或并发扩展曲线。

## 最后一次设计评审

把脚本停在三个地方。你不必再记住所有 Rust 类型名，只要写下「现在知道什么，还差什么证据」。

<details>
<summary>Dana 真写了 2 GiB，提交很慢。先换什么输入？</summary>

保持机器、构建版本和存储策略一致，分别用全新难压缩数据、重复数据、只动少数块的数据。把已有分支数和并发数拆开改变。准备、冷暖缓存分开记录，随机化顺序并独立重复。分别看 drain、construct、Save、等待写者、publish 和 install，配上逻辑字节、新增规范字节、物理字节。若新增量很少而等待写者很长，应先查竞争。若大量时间发生在首次向客户端催写，先查回写。生产与消费可以重叠，各段用时不能直接相加。

</details>

<details>
<summary>Chao 捕获以后编译器又动了 42，能否总选时间较新的版本？</summary>

先找合并改变的 serial 和新代的行有没有交集。安装到不同基底可能让后写的长度和继承边界失效，mtime 没有提供这方面的证明。启用 writeback 还要看内核引用。停下相关写者，查清是发布前 LiveConflict，还是发布后安装拒绝，再按收尾证据处理。两种情形都可能给你 Busy。

</details>

<details>
<summary>发布 team 时断线，最新 Layer 已换作者。怎样判断我们的发布有没有到达？</summary>

沿主线检查中间 Layer 和 `source_commit`，结合操作记录查证。Workspace Commit 另有自己的 attempt，不能把两种发布混作一次。引擎不会自动重放一笔未知写入。对 `branch publish` 这个特定接口，[发布契约](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/docs/architecture/api/sdk/branch.md#L306)还允许调用者明确选中原来那条 Commit 再发起发布，若主线已经持有它可以返回 unchanged。不要把已移动分支的最新头、原 Commit 和强制覆盖当成同一个操作。unchanged 也可能来自树相等，审计某次历史时仍需查来源。

</details>

回到第一屏。两行输出能证明 L2 里同时有新配置和旧报告。要同意发版，我还想看到另一条记录，能说明有人用交付的配置、路径和依赖真正跑过测试。现在你既能找出 LayerFS 在哪一步保住两份工作，也能指出从哪一步起，必须由调用它的构建系统作判断。

---

[← 第 19 课](/blog/layerfs/control/)　·　[全部课程](/blog/layerfs/)
