---
title: "四个 Agent 都交卷了，main 上的 ok 能证明什么？"
description: "推演四个 Agent 的并发提交，审读两组性能数字。用一场 30 分钟模拟面试练习画架构、追源码、定位故障和评审跨地域改造。"
date: 2027-01-01
order: 20
authors: [maokaihe]
tags: [LayerFS, Rust, "fully AI"]
---

<link rel="stylesheet" href="/static/layerfs/reading.css">
<script type="module" src="/static/layerfs/course.js"></script>

[全部课程](/blog/layerfs/)　/　第 20 课，共 20 课

[四人实战](#race)　·　[读懂两组性能数字](#numbers)　·　[十个设计取舍](#choices)　·　[30 分钟模拟面试](#interview)

<div id="race"></div>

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

<div id="numbers"></div>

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

## 换掉实战里的三个条件

把脚本停在三个地方。你不必再记住所有 Rust 类型名，只要写下「现在知道什么，还差什么证据」。

<details>
<summary>Dana 真写了 2 GiB，提交很慢。先换什么输入？</summary>

保持机器、构建版本和存储策略一致，分别用全新难压缩数据、重复数据、只动少数块的数据。把已有分支数和并发数拆开改变。准备、冷暖缓存分开记录，随机化顺序并独立重复。分别看 drain、construct、Save、等待写者、publish 和 install，配上逻辑字节、新增规范字节、物理字节。若新增量很少而等待写者很长，应先查竞争。若大量时间发生在首次向客户端催写，先查回写。生产与消费可以重叠，各段用时不能直接相加。

</details>

<details>
<summary>Chao 捕获以后编译器又动了 42，能否总选时间较新的版本？</summary>

先找合并改变的 serial 和新代的行有没有交集。安装到不同基底可能让后写的长度和继承边界失效，mtime 没有提供这方面的证明。启用 writeback 还要看内核引用。停下相关写者，查清是发布前 LiveConflict，还是发布后安装拒绝，再按收尾证据处理。发布前的拒绝通常是 `Busy`。发布已确认、安装被拒而安全折回时，调用者会拿到[带 warning 的提交结果](/blog/layerfs/publish/#receipts)。

</details>

<details>
<summary>发布 team 时断线，最新 Layer 已换作者。怎样判断我们的发布有没有到达？</summary>

沿主线检查中间 Layer 和 `source_commit`，结合操作记录查证。Workspace Commit 另有自己的 attempt，不能把两种发布混作一次。引擎不会自动重放一笔未知写入。对 `branch publish` 这个特定接口，[发布契约](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/docs/architecture/api/sdk/branch.md#L306)还允许调用者明确选中原来那条 Commit 再发起发布，若主线已经持有它可以返回 unchanged。不要把已移动分支的最新头、原 Commit 和强制覆盖当成同一个操作。unchanged 也可能来自树相等，审计某次历史时仍需查来源。

</details>

回到第一屏。两行输出能证明 L2 里同时有新配置和旧报告。要同意发版，我还想看到另一条记录，能说明有人用交付的配置、路径和依赖真正跑过测试。现在你既能找出 LayerFS 在哪一步保住两份工作，也能指出从哪一步起，必须由调用它的构建系统作判断。
<div id="choices"></div>

## 带上十个取舍，准备接受反对意见

下面每一行都有人愿意做相反的选择。挡住右边两列，先替他的方案讲一句好话。再找出能改变你选择的条件。说得出哪一种负载会让自己的方案吃亏，比记得十个名词更有用。

| 你要辩护的设计 | 同事的提议 | 用什么情况分出取舍 |
| --- | --- | --- |
| [工作区叠加私有变化](/blog/layerfs/tour/#data-map) | 每人复制一份原生目录，所有工具直接跑 | 每人只读少量依赖时复制了多少？若每次都全量冷读，哪边等内核往返更多？ |
| [FUSE 与 NFS 两条入口](/blog/layerfs/mounts/) | 只给支持同一挂载方式的平台发版 | 少维护一份缓存和引用协议，是否值得放弃指定的宿主环境？ |
| [需要基底时放锁](/blog/layerfs/ports/) | 锁内读完，状态天然不会变 | 一次远程慢读会挡住几个无关的本地 job？放锁后如何重查？ |
| [先确定对象，再选择物理编码](/blog/layerfs/packs/#storage-case) | 直接把包内偏移写进父页，省掉定位 | 整理一次包要改多少祖先？已提交的旧根怎么保持可读？ |
| [保留未改的 extent](/blog/layerfs/extents/#ten-gib) | 每次从头切，恢复唯一切分结果 | 大文件只改一字节时要读多少？保留旧边界后谁来确认字节相等？ |
| [serial 与名字分离](/blog/layerfs/inodes/) | 用完整路径当唯一主键 | 文件有两个名字，改名后旧路径又被占用，修改应该跟谁走？ |
| [每个工作区一份 SQLite](/blog/layerfs/overlay/) | 一份共享库省连接 | 大量闲置工作区和同时解压依赖的工作区，哪一种更值得合并资源？ |
| [Capture 固定输入并开放新代](/blog/layerfs/capture/) | 提交期间冻结所有写者 | 整段冻结能简化安装。提交几十 GiB 时愿意让前台停多久？ |
| [短发布段和条件推进](/blog/layerfs/publish/) | 从读 head 起一直持锁 | 热分支频繁抢先会浪费多少预合并？全程排队又会拖累多少小提交？ |
| [冲突保留在工作区或拒绝](/blog/layerfs/merge/) | 全部按时间选择一个赢家 | 能再生成的缓存、必须配套的索引和人工写的配置，丢哪一份能接受？ |

<div id="interview"></div>

## 30 分钟模拟面试

拿一张白纸。左半张画系统，右半张记时间顺序。每一轮先读面试官的话，开口回答，再展开。展开以后只补自己漏掉的一条因果关系。没有搭过生产系统也可以讲得很具体。把亲手读过的实现、自己做过的实验、接下来打算怎样设计分开讲。

### 00:00 至 03:00　先说你为什么研究它

**面试官**　我平时给每个 Agent 一个 Git worktree。给你半分钟，告诉我还缺什么。剩下的时间请画图。

<details>
<summary>先听一段开场，再把架构画完</summary>

**候选人**　我研究的是多个 Agent 怎样接力使用同一个已经装好依赖、跑到一半的目录。如果只协作 Git 跟踪的源码，worktree 很合适。我要保留的还有忽略文件、构建中间产物，以及从某一步继续试两套方案的能力。我在 LayerFS 里追了两个问题，普通程序怎样读到私有修改，什么时候其他人也能读到。

我会从同一份 `limit=10` 画起。

```text
                        Alice 改到 12
程序 → 内核 → daemon → 工作区 A 的 Overlay ─┐
                    └→ 工作区 B 的 Overlay ─┴→ 各自绑定的根 R0
                                                 ↑
file read → 选项目和分支 → team ── 起初取自 ──────── L0
                             ↑
A 提交 → 捕获 → 构造及保存 → 条件推进 → A 安装新基底
```

**面试官**　你漏画了四层。

**候选人**　我在图边上另写一列。core 定义对象、历史和算法，engine 实现存储、工作区和挂载，control 选择机器、进程和执行路径，api 承接 CLI、Node 等调用。依赖约束和进程部署得分开看。一次已经挂好的 `read` 从内核进入 daemon，不需要把四层逐层调用一遍。一个具体例子是 core 只依赖 `HistoryCatalog` 的接口，实际数据库实现由 engine 提供。

**面试官**　把启动命令的电脑换成 Mac，图里的内核是哪一个？

**候选人**　我得先问执行 `open` 的程序在哪里。Mac 宿主挂载走回环 NFSv3，Mac 上的 Linux 容器里可以走 FUSE。若要再画远程 worker 和数据库，我会先标出程序和 Store 分别在哪台机器。

[对照第 1 课的数据图](/blog/layerfs/tour/#data-map)　·　[对照第 19 课的进程图](/blog/layerfs/control/#process-map)

</details>

### 03:00 至 08:00　我在你的图上写一个字节

**面试官**　沿用你画的 A。Linux，关掉 writeback，在 `limit=10\n` 的偏移 7 写入 `2`。系统调用返回 1。我再从分支读取，为什么还是 10？请一直讲到它变成 12，中间我会打断你。

<details>
<summary>沿着一个字节找出两次回复、三份读数</summary>

**候选人**　我先假设没有追加标记，也没人竞争。FUSE 接住 inode、打开句柄和偏移，VFS 把它表示成 `Position::At(7)` 的一窗写。daemon 通过 `mutate_visit` 把访问交给工作区 owner。一次 job 确定作用对象和活动代，只覆盖这个字节，其他部分仍可从基底读。挂载能读到 12，分支和 main 还是 10。

**面试官**　你一直拿着数据库锁等远端回答？

**候选人**　保护这个工作区的是一把状态锁。若缺基底事实，第一次访问答 `Needs`，还没修改。释放锁去拿事实，回来重判。这样其他人可以先进入。也正因为别人进得来，第一次看到的长度不能当成第二次的无条件写入依据。

**面试官**　这时候我让另一个线程 Commit。你的写算进去吗？

**候选人**　要看写入有没有越过捕获边界。已经生效的写携带 publication，回复尝试结束才结清。Capture 会等已有票据，后来者被挡到边界之后。应答丢失不会自动撤销写入。若这个 2 属于已封存代，构造者从那一代读出九字节，形成小文件对象，更新 inode 与树页。Save 结束只说明对象准备好了。等历史事务有条件地把 team 推到这个 Commit，从 team 读才是 12。main 还要一次单独发布。

**面试官**　刚封存，A 又往同一位置写了 4。

**候选人**　假设无需合入别人的变化。安装把旧代纳入新基底，上一层的 4 留着。此刻挂载 14、team 12、main 10。若还要合并别人的新 head，就得另外检查合并涉及的 serial 和后写是否重叠。

想把这一轮单独扩成十分钟，可以回到[第 14 课的源码路线](/blog/layerfs/requests/#one-byte)，把每次传参和持锁范围添在箭头上。

</details>

### 08:00 至 12:00　我把文件放大到 10 GiB

**面试官**　刚才那一字节现在落在大文件中间。你能保证只存一字节吗？如果把它改回去，能保证拿回同一个根吗？

<details>
<summary>分开回答读取、复用、相等和物理占用</summary>

**候选人**　先问写入方式。原位改一段，可以复用外围 extent 和大片旧子树。若工具写满临时文件再改名，构造者可能要扫描整份新输入。即使最终几乎全命中旧对象，这两种写法的 CPU 和 I/O 也可能差很多。

我会画四格。CDC 决定在哪切，内容寻址决定相同对象怎样被认出来，写时复制让新树继续指向没改的部分，打包和差量决定新增对象要占多少物理空间。这四件事可以分别改变。用户改动量确实是一字节，底下每一层的账都要另算。

**面试官**　你刚才说相同内容会复用，根为什么可能不一样？

**候选人**　同一策略下从头完整构造同一串字节，切点可复现。局部编辑可以保留旧块的片段，表达相同字节的映射却有多种。文件根相同是很强的相等证据，根不同则继续比较范围，必要时用 `same_file_bytes` 核对字节。若问的是整棵文件系统的根，光改名字或时间也足以让它变。

**面试官**　我把旧分支全删掉，存储量怎么还没降？

**候选人**　先查仍可达的历史、共用对象和活跃使用者，再查保留的 PREFIX 记录借了哪个旧对象来解码。一个候选前驱只是建议，真正被编码为依赖就得留下来。最后还要区分逻辑回收和物理整理，记录不可达不代表所在文件已经缩小。

</details>
### 12:00 至 16:00　我把 Alice 的终端关掉了

**面试官**　最后一个进度事件说正在发布，随后断线。分支头已经变了，你让她点重试吗？如果此刻整机掉电呢？

<details>
<summary>先推演两种能解释同一份现场的历史</summary>

**候选人**　第一种，Alice 已经提交成功，后来 Bob 又推进了一次。第二种，Alice 没有提交成功，只有 Bob 推进。此刻看见「最新作者是 Bob」区分不了它们。进度消息也没有确认事务。我会拿调用前留存的 attempt 查对应 Commit，另查工作区有没有已知发布结果及未收尾状态。没有查到时，操作仍可能在途或根本没产生新记录，不能据此重发。

**面试官**　现在我补给你一份有 Commit ID 和 warning 的成功回执，挂载还看不见别人的改动。

**候选人**　我先核对警告内容。如果是[第 16 课的折回](/blog/layerfs/publish/#receipts)，本次发布已经有结果，合并后的树没装进旧挂载，本地还保留着之前的基底和编辑。再提交时要记住哪些贡献已入历史。若没有这个比较基准，下轮可能把别人后来删掉的文件又加回来。

**面试官**　我把存储进程杀掉，再断电，两次故障的结论一样吗？

**候选人**　我会先把未提交 Overlay 和已提交 Store 分开。前者是私有临时状态，不能期待 daemon 没了还能靠那份数据库恢复。对本机 SQLite Store 的 Normal 配置，已提交事务可以跨普通应用进程崩溃，整机掉电则可能丢失近期提交。若要求成功回执经得起断电，我会重新设计并验证同步边界，覆盖对象依赖和引用它们的历史。整盘丢失还得单独谈副本和恢复点。

**面试官**　如果你只能给一条处理建议呢？

**候选人**　先保留原 attempt、回执和挂载，查这一笔有无发布证据，再决定如何处理本地还没保存的工作。丢掉现场去重试，可能同时丢掉两类信息。

</details>

### 16:00 至 20:00　我不同意你在文件系统里塞 SQLite

**面试官**　换 HashMap，短操作都在内存里。再把共享 Store 的锁去掉，用 Rust 的所有权保证并发，怎么样？

<details>
<summary>给替代方案一个确实能赢的条件，再说它还缺什么</summary>

**候选人**　如果只有几百个临时键，有明确内存上限，也不需要大目录续读，我会先考虑内存表。眼下一个工作区要同时管多套顺序、代际覆盖和多行原子变更。我愿意为这些功能付出 SQLite 的开销。它也有弱点，闲置工作区多了，文件、连接和缓存的总成本会变得明显。

**面试官**　事务有了，你怎么还写一份 undo？

**候选人**　CREATE 可能同时改 SQL 里的名字和 Rust 里的打开句柄表。第二步以后出错，SQLite 看不见后者。假设句柄 9 原先不存在，先指向 42，随后指向 43。倒序撤回，先恢复 42 再删 9，才回到初始状态。正序撤回反而会留下 42。工作区的锁还要挡住观察者，直到这两份状态都处理完。

**面试官**　`&mut` 或 `Arc<Mutex<_>>` 管不了吗？

**候选人**　`&mut` 能限制这次借用，`Arc` 让线程共享所有权，`Mutex` 能让遵守同一把锁的线程互斥。另一个进程、另一台机器不会碰巧借用我这个 Rust 值。跨进程写 SQLite 要协调目录和数据库锁，PG 要用相应的事务与分支锁。即使每条 SQL 都安全，先前读到的 head 仍会过期。最终更新还得重查前提。

想把这段答辩讲得更具体，可以给面试官画出[两次持锁之间插进一次提交](/blog/layerfs-workspace/#interleave)的四行时序。再让对方决定，若 Bob 把内容改了又改回来，这次检查[应该比较版本还是内容](/blog/layerfs-workspace/#last-turn)？

**面试官**　挑一个你觉得值得读的 Rust 细节。

**候选人**　我会挑 [JobGuard::drop](/blog/layerfs/capture/#backpressure)。Save 提前退出时，先释放接收端，再等生产者结束。反过来生产者可能正等满队列腾位置，消费者又一直等它退出。Rust 帮我管理了资源寿命，关闭顺序仍得我自己证明。

</details>

### 20:00 至 24:00　下个月要跑一万个 Agent

**面试官**　README 里一千个 Branch 也只用了约 51 ms。给你十台机器，可以承诺一万个 Agent 在一秒内全部启动吗？

<details>
<summary>先问负载，再做一次足以推翻部分方案的估算</summary>

**候选人**　我不会按这个数字做承诺。先确认一万指排队任务、已挂载工作区，还是同一秒内要求开始执行的一万份程序。起跑线在项目导入之前还是之后？终点是挂载返回，还是第一次读取依赖并跑出结果？报告中 1000 是已有分支数，51.1 ms 是一次 Mount。它没有测一千个同时启动，也没有给尾延迟。

**面试官**　就按一万个同时活跃算。你会先查什么？

**候选人**　先查机器和 daemon 的准入上限，再分开算每个已挂载实例的文件、连接、缓存和内核引用。按[第 12 课的假设](/blog/layerfs/overlay/)，单是 lookup 就可能合计约 9.3 GiB。每台平摊一千份还要考虑分配是否均匀。再把冷读流量、执行进程资源和临时盘写入列出来。

**面试官**　每个任务结束都提交到同一个 team，每分钟一轮。

**候选人**　即便均匀摊开，每秒也约有 `10000 / 60 ≈ 167` 次发布需求。假设同一目标的互斥段平均占 10 ms，单条通道理想上限是每秒 100 次，平均就赶不上。若每次都要经过它，要跟上平均到达率，平均占用就得低于 6 ms，还要给突发和重合并留余量。这两个时长都是模型条件，实际值要测。加执行机器可能只会让更多写者同时抵达。

**面试官**　那你会怎么改？

**候选人**　先确认业务是否真的要一条全局顺序。独立试验可以按任务分支保存，只让通过筛选的结果竞争 team。代价是要决定谁筛选、按什么顺序集成、集成后谁重验。如果必须每次提交都进入同一条线，就得实测发布段和等待时间，评估能否批量处理，并明确延迟预算。更改语义需要业务同意。

我会分别跑「同一分支和独立分支」「全冷和已经复用」「只挂载和真实编译」的对照，固定项目与版本。记录拒绝率、排队、首个有效结果、资源峰值和多轮延迟分布。不能只把失败的任务从分母里去掉。

</details>

### 24:00 至 27:00　两个地域都要发版

**面试官**　我们把它改成跨地域服务，给每个写入套上 Raft 就可以了吗？断网时两边都得继续工作。

<details>
<summary>先找必须共同决定的那一件事</summary>

**候选人**　这是新设计。我先问「继续工作」包括哪些操作。读取本地已有对象、在私有工作区编辑、保存一条区域分支、把同一个 main 推进成唯一的新版本，要求完全不同。当前工作区依赖的对象若不在本地，断网连读都可能受影响，更不能直接承诺已有实现支持离线提交。

**面试官**　两个地方都从 L0 出发，都要返回「我成功把 main 从 L0 推进了一层」。

**候选人**　假设东边要发布 E，西边要发布 W，条件都是当前头等于 L0。无论串行顺序怎样排，第一笔一旦成功，第二笔的前提就失效了。两边都独立确认成功，重连后再选一个赢家，等于撤销已经对外做过的承诺。

我会优先考虑把大块不可变对象和少量需要排序的元数据分开。先确定承诺能容忍哪个地域损失，在要求的位置把对象、解码依赖和定位准备到可恢复，再让一个有权决定顺序的服务条件推进 head，记录 attempt 的结果。还要保护准备好却尚未被 head 引用的对象，免得 GC 在两步之间清掉它们。

如果选 [Raft](https://www.usenix.org/conference/atc14/technical-sessions/presentation/ongaro)，可以讨论用复制日志让参与者对元数据变更顺序达成一致。日志只写一个根 ID，副本不会因此凭空拥有根下的文件。只有两个投票节点时，失去一个就凑不齐多数。若想让一个地域故障后仍能推进，投票者及数据副本的放置得按故障范围重算，不能只按进程数计数。

**面试官**　少数一侧怎么办？

**候选人**　能接受分叉就明确展示为区域草稿，重连后做三方合并和业务校验。还要先解决两地新增文件的 serial 分配，比如预先发放不重叠的范围，并规定耗尽时怎么办。若业务坚持同一条主线条件发布，拿不到有效授权时就不能确认成功。

这段里只有[第 9 课的编号分配](/blog/layerfs/inodes/)、[第 16 课的条件更新](/blog/layerfs/publish/)等是我们沿源码读过的机制。跨地域副本、共识组、区域草稿都属于这道设计题。

</details>

### 27:00 至 30:00　如果由你负责，什么时候会放弃这个方案

**面试官**　最后不要再介绍功能。选一个你会采用它的场景，一个会放弃的场景，再挑一个你觉得最容易误用的地方。

<details>
<summary>一份可以被新证据改变的判断</summary>

**候选人**　要让很多 Agent 从装好依赖的中间状态分叉，保留各自的实验结果，再把其中一部分合进历史，我会把它放进候选。它能把普通程序看到的目录和可追溯的版本联系起来。我会用真实依赖树测冷启动、遍历、增量提交和最后集成。

如果任务只需在同一台机器上从只读基线启动，用完即弃，已有快照能满足文件语义和启动预算，我会先用快照。若负载强依赖当前挂载不支持的行为，也不会拿更高的压缩倍率替它辩护。隔离不可信程序还需要独立的运行环境设计。

我最担心的是把「提交和合并成功」误读成「产物仍然有效」。Dana 的报告来自 10，交付配置变成了 11。还有[那组重试参数](/blog/layerfs/merge/)，两边各自合格，合并后最多产生 36 次额外重试。我会让构建系统对确定的输入根出具记录，最终发布前按真实依赖核对。若能证明两次输入对这个检查完全等价，可以复用。证明不了，就重验。

**面试官**　你本人做了哪一部分？

轮到这里，停一下，用你自己的经历答。如果只做了源码研读，可以拿出自己画的调用图，解释一处最初猜错的地方和改变判断的那几行代码。如果做过隔离实验，补充你使用的版本、输入和观察。README 的数据注明来源，自己设计的扩展用将来时讲。

</details>

## 合上文章，换一道没见过的题

A 和 B 在同一分支的同一个版本上挂载。A 先打开 `/a/f.txt`。另一个进程在**同一挂载**里 unlink 了它。第一个进程继续往旧 fd 写，随后把它关闭。B 在**自己的工作区**把 `/a/f.txt` 移到 `/b/moved.txt`，没改内容，先提交了。现在轮到 A 提交。最终能打开哪条路径，最后写的字节还在不在？

<details>
<summary>先明确硬链接数，再到仓库里找一份反例</summary>

选 Linux FUSE，起初只有这一个名字，两个目录都存在，目标空闲，旧 fd 在 Capture 前释放，没有其他改动和覆盖规则。A 的最后一次写可以成功，因为 fd 还指着原文件。可它已经失去最后一个名字，只改了 orphan。构造 A 的候选树时，从根不会走到那些字节。

现在题目缩成「一侧删除，另一侧只改名」。[仓库里的同名案例](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-content/tests/content_cases/merge_walk_side.rs#L1548)刻意从两侧走，得到相同结论。旧绑定消失，移动后的文件留下。正常合并后能从 `/b/moved.txt` 读到原内容，不能从 `/a/f.txt` 打开，也读不到 A 写进 orphan 的新字节。名字留下和最后一笔写留下，是两个独立判断。

最后只改一个条件，在最初的版本给原文件补一个硬链接 `/backup`。A 删除第一个名字后，原 serial 在 A 仍有名字，旧 fd 的写可以通过 `/backup` 进入候选树。B 移动的也是这个 serial。现在那次写就有机会随身份到达移动后的名字。若刚才第一句话就是「unlink 后通过旧 fd 写的内容总会丢」，这就是它的反例。

</details>

我会用下面五件能当场做到的事判断自己有没有学到可以给别人讲的程度。

- 三分钟画完两张图，别人挪走一个进程，我知道哪几根箭头要改。
- 十分钟跟完一次写入，任何时候喊停，我能分别报出挂载、分支、main 的值。
- 随机抽上面的三个设计取舍，我能讲清替代方案何时更合适。
- 面对一份残缺的故障回执，我能指出已知事实、缺失证据和此刻不能做的操作。
- 给我一个没读过的交错，我能先作预测，再指出要查的分支或能推翻结论的反例。

第一次讲得磕绊，记下自己被打断的那一刻。若卡在「为什么关了文件别人才看不见」，回第 14 课。若卡在「为什么提交成功本地还不一样」，回第 16 课。下次只换一个条件重新讲。能在条件变化时自己推回答案，这二十课的工作就完成了。

---

[← 第 19 课](/blog/layerfs/control/)　·　[全部课程](/blog/layerfs/)
