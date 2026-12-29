---
title: "Firecracker 番外篇｜工作区搬出虚机后，谁能覆盖 preview.png？"
description: "用户删了场景里的台灯，十分钟前启动的 Agent 却交回一张亮着灯的预览图。从 Max Xu 的存算分离设想出发，读 Firecracker 的恢复测试和 Bowl 的提交代码，再给工作区设计一条能拒绝旧写入的发布规则。"
date: 2026-12-30T00:44:00+08:00
authors:
  - maokaihe
tags:
  - Rust
  - Firecracker
  - Sandbox
  - AgentFS
  - fully AI
---

<link rel="stylesheet" href="/static/firecracker/reading.css">

<nav class="fc-skip" data-toc-scroll-padding aria-label="番外篇快捷入口">
  <a href="/blog/firecracker-sandbox/">第十二课</a>
  <a href="#restore">换盘</a>
  <a href="#bowl">读 Bowl</a>
  <a href="#lab">试着发布</a>
  <a href="#research">后续实验</a>
  <a href="/blog/firecracker-start/#roadmap">课程表</a>
</nav>

假设你在写一个能帮人布置房间的 Agent。用户把台灯拖到床头，点了「生成预览」。等了两分钟，又觉得碍事，顺手把灯删了。

十分钟后，预览图出来了。灯还亮着。

你翻了一遍写入记录。

```text
用户     写入 scene.json
渲染器   写入 preview.png
```

没有两个写入者碰过同一个文件。渲染进程正常退出，图片能打开，连文件合并工具都说没有冲突。**系统里究竟哪一步错了？**

读 Max Xu 在 X 上的[《我视野里的下一代存算分离 Agent Sandbox Infra》](https://x.com/maxxu33/status/2136766146883752244)时，我一直惦记着他举的 Blender 例子。原文担心一个旧进程醒来，把内存里的旧场景写回去，覆盖用户刚改过的文件。我给这个例子加了条限制，渲染器永远没有修改场景的权限。结果麻烦还在。[原文存档](https://digest.hustwj.com/articles/%E6%88%91%E8%A7%86%E9%87%8E%E9%87%8C%E7%9A%84%E4%B8%8B%E4%B8%80%E4%BB%A3%E5%AD%98%E7%AE%97%E5%88%86%E7%A6%BB%20Agent%20Sandbox%20Infra)

如果把这张图放在「十分钟前的方案」下面，用户还能拿它跟新方案做比较。把同一张图放在「当前方案」下面，它就成了一个 bug。

[第十二课](/blog/firecracker-sandbox/#lab)里，我们已经能让宿主可靠地记下一次任务的结果。这一篇再往前走一步。宿主收下这张图之后，谁有权把它挂到当前方案下面？

## 用户只想删盏灯，为什么要开一台 Linux？

Max Xu 把沙箱拆成两部分。工作区长期存在，Agent 的调度程序可以直接读文件、列目录、修改配置。等到要跑 Blender、编译器、浏览器这样需要完整操作系统的程序，再申请计算资源，挂载工作区。

我喜欢这个拆法，尤其喜欢它对「明天再说」的处理。

今天刚把素材整理好，用户说明天再决定渲不渲。系统可以保留场景、贴图和谈话记录，把整理素材用的 CPU 实例还掉。第二天用户只问一句「床头那盏灯用的什么型号」，读一次场景文件就够了。如果最后决定不渲染，这个项目从头到尾都不用申请 GPU。

这里省下的是原本需要维持或唤醒的计算实例。存储、索引和文件服务照常消耗资源。渲染已经跑起来的时候，把查看进度改成一个独立的文件 API，也不会让 GPU 提前一分钟下班。

在纸上给这套设计画两根箭头就能发现一个问题。

<figure class="fc-source-map" aria-label="从同一个场景版本出发，编辑器和渲染器各自得到一份合理的新结果">
  <div class="fc-common">
    <strong>主分支指向 v17</strong>
    <span>scene.json 里还有台灯</span>
  </div>
  <div class="fc-query">
    <span aria-hidden="true">↓</span>
    <strong>编辑器</strong>
    <small>Workspace API</small>
    <span>用户删掉台灯</span>
    <span aria-hidden="true">↓</span>
    <strong>v18</strong>
    <span>当前场景</span>
  </div>
  <div class="fc-load">
    <span aria-hidden="true">↓</span>
    <strong>渲染器</strong>
    <small>Linux / Blender</small>
    <span>继续渲染 v17</span>
    <span aria-hidden="true">↓</span>
    <strong>候选 c7</strong>
    <span>亮着灯的预览图</span>
  </div>
  <div class="fc-common">
    <strong>用户打开 v18 的预览</strong>
    <span>可以把 c7 放在这里吗？</span>
  </div>
  <figcaption>两边都拿到了正确的结果。还差一次判断，才能把右边的图交给左边的读者。</figcaption>
</figure>

「挂载同一份工作区」这句话里，藏着两个意思。你可以让两边看到同一个项目，也可以承诺两边随时看到彼此刚写的字节。前一种需求用版本就能表达。后一种要回答谁在缓存、谁负责失效、已经打开的文件怎么办，最后还要问一句，应用愿意重新加载吗？

我会先把接口里的「同一份」写成一个确切的版本号。先看看 Firecracker 为什么需要这个区别。

<div id="restore"></div>

## 恢复测试里有个奇怪的 dd 参数

打开 [Firecracker 的 test_snapshot_override_drives](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/tests/integration_tests/functional/test_snapshot_basic.py#L823-L859)。沿用课程里的 [4c4355622](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/README.md)，先看 Linux/KVM 和以普通文件为后端的 VirtIO 块设备。

测试给虚机加了一块只有 4096 字节的空盘，做完整快照，关掉原来的机器。在另一个目录里，它给根盘换了个文件名，又给那块小盘写上一段只有新盘才有的标记。恢复时按设备 ID 指向这两个新路径。

要证明换对了盘，在客体里读出那段标记就行。测试里有这么一条命令，下面省去了截取开头几个字节的管道。

```sh
dd if=/dev/vdb bs=4096 count=1 iflag=direct status=none
```

拿掉 `iflag=direct` 会怎样？

可能照样通过。也可能读到客体 Linux 留在内存里的旧数据。测试作者特意绕开客体页缓存，确保这次读真正问到了新盘。这个测试把磁盘内容改得前后不一致，正是为了让路径选错时一眼就能看出来。

顺着这条命令倒着读三处 Rust，能发现一个容易被 API 名字遮住的边界。

1. [保存块设备](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/persist.rs#L101-L115)时，设备状态里有 `disk_path`、队列等信息。磁盘文件的字节要由[调用方另行保管](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/snapshotting/snapshot-support.md#L296-L321)。
2. 加载状态文件后，[apply_device_overrides](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/persist.rs#L531-L555) 按 ID 找到已有的设备，把其中的路径换掉。
3. 到 [VirtioBlock::restore](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/persist.rs#L150-L182)，才用这个路径重新构造磁盘对象。普通 raw 文件走[打开文件、取得长度](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/device.rs#L70-L95)的路径。这几步没有逐块核对它和原盘的内容。

所以，测试敢改那 4096 字节，我们给用户恢复工作区时却不能照抄。[恢复接口的约定](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/snapshotting/snapshot-support.md#L607-L613)写得很清楚，路径可以搬，后端的内容必须和拍快照时相同。恢复成功只能说明这条加载路径走通了。

回到 Blender。就算绕过了页缓存，桌子、灯和阴影早已变成进程堆里的对象。磁盘上的新字节该怎样合并到这组对象里，只有应用知道。再想想[第三课的文件句柄](/blog/firecracker-boot-source/#lab)，路径、打开的文件、读进内存的内容，三个地方各有自己的时间。

因此我会保留原文的两种操作，顺便写明各自的代价。

- **从旧现场续跑**。恢复 A 当时的内存和配套磁盘，在隔离分支上完成 v17。能省下加载大场景的时间，代价是要保留精确的旧视图，输出也得标上来源。
- **按新版本开工**。给新进程挂载 v18。新进程会从改过的场景开始，代价是重新初始化。原生支持热加载的应用可以自愿走第三条路，自己证明哪些状态还能复用。

对于只跑一次的命令，工作区和任务记录可能就足够了。对于刚花了十分钟把素材读进内存的程序，执行现场也有价格。DeltaBox 研究了一个更细的保存单位，它由协调器把文件系统的层和进程状态配成一对，恢复时从冻结的模板进程派生。对经常从同一中间状态尝试不同方案的 Agent，这条路值得和整机快照分别测量。[DeltaBox 论文](https://arxiv.org/abs/2605.22781)

## 有了块设备，为什么还要读文件系统的代码？

如果今天让我给这套系统选存储，最先想跑的实验会是一次 `npm install`。这个命令制造的大量目录查找、权限检查和小文件更新，很容易暴露跨机器访问的成本。

[Cloudflare Computer 的性能记录](https://github.com/cloudflare/computer/blob/f34343742d3f5e579f989dc185ff36d8ba680ffe/docs/19_performance.md#L39-L65)测了在同一个项目上安装依赖。容器本地 ext4 用了 63.9 秒，工作区的 FUSE 挂载用了 124.7 秒。读表格时别急着算倍数，下面还有一句更重要的话。秒表停在了命令返回的那一刻，后面把 36,675 个文件带回 Durable Object 的时间没算进去。

[Modal 的 ImageFS-blk](https://modal.com/blog/vm-sandbox-filesystem)则把 ext4 元数据安排好，让客体 Linux 自己处理文件系统操作，底下按需取块，把新写入的块单独保存。它们报告的 `bun install` 从 12.5 秒降到 1.07 秒。两家跑的命令、后端和缓存都不同，不能把数字拼成一张性能排名。

换成块设备，目录查找可以在客体内消化。等虚机一关，工作区服务却会接到一道反过来的题。手里一堆块，用户让它把 `scene.json` 的第三行改掉。这个文件分了几个 extent？改完长度变了，谁去更新 inode、分配位图和日志？如果还有一个 Linux 内核以为这套元数据归自己独占，两个写入者接下来听谁的？

我会先问项目负责人，三万多个依赖文件里，到底有多少个需要跟着对话一起分叉。

如果锁文件、工具链、安装来源和环境都能固定，构建缓存可以留在计算节点，丢掉再建。反过来，一张手工修改、没有别处备份的贴图，哪怕只占 20 KiB，也应该进入版本记录。[Cloudflare 的本地路径选项](https://github.com/cloudflare/computer/blob/f34343742d3f5e579f989dc185ff36d8ba680ffe/docs/19_performance.md#L67-L83)就允许把部分路径留在容器磁盘上。代价也很具体，关机后别指望工作区替你找回它们。

对依赖很重的项目，**先决定哪些文件要保存，可能比替全部文件选一个更快的协议更划算。**

<div id="bowl"></div>

## Bowl 的一个测试，故意让创建分支失败

Max Xu 在文末提到了 [Bowl](https://bowl.dev/)。这个项目不同分支的实现差异很大，下面只读 [7d693f6](https://github.com/starsrc/Bowl/blob/7d693f69b59b71c18b6852d50c849dff1a122f42/README.md#the-four-primitives) 这一版。它把可版本化的卷交给沙箱，也提供独立的文件操作。读它的时候，我最想知道在没有虚机的那几分钟里，外面的人到底能读到什么。

先看一个几乎不用懂 Go 就能读的[上游测试](https://github.com/starsrc/Bowl/blob/7d693f69b59b71c18b6852d50c849dff1a122f42/internal/volume/upper_workflow_test.go#L476-L499)。

1. 在 `main` 上准备好一次提交，叫作 `c1`。
2. 再向 `main` 写入 `/dirty.txt`，暂时不提交。
3. 从 `main` 创建分支，预期失败，返回 `ErrUpperDirty`。
4. 改成从 `c1` 的提交 ID 创建分支，预期成功。

为什么？此刻 `main` 指向的已提交版本明明还是 `c1`。

读 [CreateBranch](https://github.com/starsrc/Bowl/blob/7d693f69b59b71c18b6852d50c849dff1a122f42/internal/volume/ref.go#L103-L130) 就明白了。传进去的是分支名时，代码先检查它有没有一层还没提交的修改，叫作 upper。有就拒绝。直接给出提交 ID，调用者已经说清楚自己要哪一版，便能从那份历史起步。

Bowl 还做了一个容易忽略的选择。[正常移除沙箱](https://github.com/starsrc/Bowl/blob/7d693f69b59b71c18b6852d50c849dff1a122f42/README.md#quick-start)时，剩余写入可以进入分支的可写层，下一次挂载 `Latest` 或用文件接口读取时能看见。要得到一个可供以后明确引用的不可变版本，还得再提交一次。

现在再读 [Sandbox 的 Fork](https://github.com/starsrc/Bowl/blob/7d693f69b59b71c18b6852d50c849dff1a122f42/internal/sandbox/lifecycle.go#L220-L265)。它先确定源分支或提交，创建新分支，再创建子沙箱。[对应的测试](https://github.com/starsrc/Bowl/blob/7d693f69b59b71c18b6852d50c849dff1a122f42/internal/sandbox/lifecycle_integration_test.go#L316-L337)先显式提交父沙箱的修改，再分叉，最后用宿主的卷接口从新分支读回了 `/parent2.txt`。这个 `Fork` 没有复制 Blender 的堆、线程和打开的窗口。

如果 Agent 的对话要从一句「就用这个版本」开始分叉，我会把那句话和确切的提交 ID 存在一起。存一个会不断变化的 `main`，下星期打开这段对话，指代就变了。

### 写入还在继续，怎么截出一个版本？

这条调用链值得慢慢看。Bowl 的[控制服务](https://github.com/starsrc/Bowl/blob/7d693f69b59b71c18b6852d50c849dff1a122f42/internal/control/service.go#L345-L368)发现分支正被一个沙箱以可写方式挂载，会找到持有这个挂载的沙箱，请它参与提交。

[CommitActiveMount](https://github.com/starsrc/Bowl/blob/7d693f69b59b71c18b6852d50c849dff1a122f42/internal/sandbox/lifecycle.go#L111-L147) 先取一份块快照，随后交给卷层提交。取快照这一步里有四个动作。

```text
让客体冻结根文件系统
        ↓
取得块设备的快照
        ↓
让客体解冻
        ↓
检查冻结是否撑到了取完快照
```

[最后几行](https://github.com/starsrc/Bowl/blob/7d693f69b59b71c18b6852d50c849dff1a122f42/internal/sandbox/lifecycle.go#L197-L217)最有意思。假如解冻时发现客体已经自行解冻了，哪怕手里确实拿到了一份快照，代码也会把它作废。系统已经无法确认，快照所依赖的那段稳定时间到底持续了多久。

再往下追，[卷层写入提交记录的事务](https://github.com/starsrc/Bowl/blob/7d693f69b59b71c18b6852d50c849dff1a122f42/internal/volume/block_mount.go#L610-L650)还会重新检查挂载是否有效、父提交和可写层是否变化。前面费力取得了稳定的一份数据，后面仍要确认分支现在还肯接收它。

这两次检查隔着一段可能很慢的工作。假如为了保证版本不变，从冻结前就一直锁住整条分支，远端写入一慢，大家跟着等。放开一部分等待，末尾核对预期状态，代价是偶尔得丢掉已经做好的工作。这个取舍在数据库事务、编译缓存和 Agent 的并行任务里都能遇到。

<details>
<summary>把客体文件系统冻结，等于应用把工作保存好了吗？</summary>

[Linux 文件系统冻结](https://man7.org/linux/man-pages/man8/fsfreeze.8.html)可以阻止新的文件系统修改，让正在进行的修改收尾。Bowl 的[客体代码](https://github.com/starsrc/Bowl/blob/7d693f69b59b71c18b6852d50c849dff1a122f42/cmd/bowl-agent/fs_linux.go#L33-L60)也在这个层次工作。假设绘图程序刚把一根线画进内存，还没调用保存，冻结文件系统不会替它按下保存键。

反过来，单独暂停 vCPU 也不够。[Firecracker 的暂停文档](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/snapshotting/snapshot-support.md#L216-L227)提醒我们，暂停时可能还有异步磁盘 I/O 在宿主内核里完成。[第十一课](/blog/firecracker-snapshot/#lab)那次丢中断的问题就发生在这段时间里。

还有个源码细节。Firecracker 的[普通块设备在保存时会尝试排空请求并刷盘](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/device.rs#L792-L809)，[部分刷盘错误只记日志](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/worker.rs#L297-L320)。这来自一次[有意的取舍](https://github.com/firecracker-microvm/firecracker/commit/20f580eb95f7770be96fb30b18d7647286b77af8)。需要向用户承诺结果已经持久化的系统，得让自己的存储层确认数据和清单都保存成功，不能只盯虚机快照请求的返回码。

</details>

### 把 Bowl 的卷接上去，再拍一张 Firecracker 整机快照呢？

这一步把我原先画的架构图改掉了。

Bowl 这版用的 [vhost-user-blk](https://github.com/starsrc/Bowl/blob/7d693f69b59b71c18b6852d50c849dff1a122f42/README.md#performance) 让独立进程处理块请求。它正好适合把存储后端从虚机管理器中拆出来。可是打开 Firecracker 的 [Vmm::can_snapshot](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/lib.rs#L472-L521)，就会看到它先列举不支持快照的设备。只要还挂着 vhost-user 块设备，或者还有通过 VFIO 直通的设备，例如一张 GPU，完整和差分快照都会被拒绝。[上游拒绝用例](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/tests/integration_tests/functional/test_drive_vhost_user.py#L120-L126)也专门测了前一种。

很自然的下一步是先恢复一台空机器，再热插工作盘。这条路也得看客体内存怎么来的。[vhost-user 后端需要共享客体内存](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/api_requests/block-vhost-user.md#L121-L131)。普通快照文件恢复出来的是私有映射。即使有共享内存，如果页面还得靠缺页处理器按需填入，外部后端也可能在数据尚未到达时读到空洞。看[内存共享条件](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vm.rs#L589-L605)和[专门构造这些映射的测试](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vm.rs#L1153-L1175)，这两种情况都会被拦住。

所以在这个版本上，我会把能承诺的服务写得保守一点。

| 用户希望留下什么 | 我会怎么做 | 要付出的代价 |
| --- | --- | --- |
| 代码和素材 | 提交工作区，需要时新开沙箱 | 要重新启动进程 |
| 昂贵的 CPU 进程现场 | 选支持整机快照的配置，配套保留当时的磁盘 | 限制设备组合，保存和恢复也有成本 |
| 直通 GPU 上的渲染进度 | 让应用按帧或分块保存，记录输入版本 | 进度粒度由应用决定，最后一段可能要重算 |

这里限定的是这个 Firecracker 版本和具体设备组合。原进程仍驻留时的暂停、把机器销毁后再从文件恢复、从存储分支重新启动，三个操作释放的资源各不相同。产品如果只放一个「暂停」按钮，说明书至少得写清楚，回来之后哪部分会接着走。

<div id="lab"></div>

## 让那盏灯再亮一次

前面几节回答了怎么保存。现在轮到开头那张图。

原文给了 Workspace 和 Compute 两个接口。我还想给调用方一次明确的**发布**操作。计算进程只能把图交给自己的任务目录。谁能让用户在当前工作区看到这张图，由宿主决定。

假设每次发布都会用候选版本的整棵文件树替换主分支所指的版本。先给渲染器一张接单记录。任务 J7，第 1 轮，读取主分支的 `v17`。当时主分支的指针处在第 41 代。每次移动这个指针，代次都加一。这里约定用户重置分支时，也收回重置前发出的发布许可。

先选「删掉台灯」，检查条件选「仅输出文件」。再试「拨回旧版」，把检查条件从「主版本」切到「主版本和代次」。

<div class="fc-lab" data-lab="publish" hidden></div>

<noscript>仅看输出文件，四种情况都会放行。核对主版本会挡住删灯和只改说明。再看代次，还能拒绝指针拨回旧版本后送来的旧许可。</noscript>

<script type="module" src="/static/firecracker/workspace.js"></script>

第二种操作有点绕。你从 `v17` 出发，先删灯得到 `v18`，随后把主分支指针拨回原先那个 `v17`。文件内容回到了原点，指针的代次却从 41 走到了 43。

如果你的产品允许对同一份输入复用渲染结果，这张图完全有可能还用得上。那为什么要挡住它？

因为用户也可能是为了取消这一批任务才重置的。内容相同，没法替用户回答是否愿意让旧任务再写一次。这里让旧许可失效，当前调度者可以检查那张候选图，重新授权，省下重算的钱。要是产品只提供按输入内容查找的只读缓存，事情简单得多，根本不用为命中一张旧图去改主分支。

### 一张候选图，一张回执

我把[第十二课的实验](/blog/firecracker-sandbox/#lab)往前推了一步。上次的 `COMMITTED` 表示宿主已经登记任务结果。这次把结果记成一份不可变的候选 `c7`，其中带着输入版本、轮次、输出引用和准备发布的目标版本 `v19`。此时用户仍然可以停留在 `v17`。

候选沿用宿主**派单时**记下的 `main / v17 / 41`。要是交图时才查一遍主分支，旧图就可能领到 `v18 / 42` 的许可，后面的检查全白做了。

图片和版本清单写完、存储端确认以后，宿主才开启一笔短事务。它核实任务仍在第 1 轮，从候选里取出派单时的记录，试着改动这一行。

```sql
UPDATE branch
SET head = ?, generation = generation + 1
WHERE name = ? AND head = ? AND generation = ?
```

四个问号分别填 `v19`、`main`、`v17`、`41`。如果匹配零行，图仍在，指针不动。如果改动一行，在同一事务里写下「`c7` 已经发布成 `v19`」。等事务提交成功，再给调用方回信。所有能移动分支的入口都要遵守同一套代次规则，客体也不能自己填一张更新的许可。

多写这一张回执，是因为还可能发生一件怪事。

渲染器发布成功，回信丢了。用户接着编辑了房间，主分支走到 `v20`。渲染器又问了一遍「`c7` 发布成功了吗？」只查现在的主分支，会发现它早已不在 `v19`。查回执却能准确地告诉它，上一次已经成功了，完全不用把指针拨回去。

[下载 workspace-publish.py](/static/firecracker/workspace-publish.py)，用普通的 `python3` 运行。脚本只用标准库，每次请求重新连接临时 SQLite 文件。网页可以切换三种判断方式，脚本实现其中最保守的一种，用 [BEGIN IMMEDIATE](https://www.sqlite.org/lang_transaction.html) 把检查轮次、移动指针和写入回执放在同一个写事务里。

```sh
python3 workspace-publish.py
```

这六行是我跑出来的结果。

```text
无人修改 PUBLISHED v19 42
删掉台灯 CONFLICT v18 42
拨回旧版 CONFLICT v17 43
只改说明 CONFLICT v18-doc 42
回信丢失 REPLAY v19 当前主分支 v20 43
轮次已换 STALE v17 41
```

这个实验把工作区缩成了几行元数据。它假设候选已持久化、调用方已通过身份和权限检查，没有启动虚机或渲染图片。真把图片放进对象存储，还要处理「图片写完了，登记候选前进程就死了」的孤立对象。回收程序要考虑正在上传的文件、历史分支和未到期的候选，不能只看当前主分支引用了什么。

顺便给这套事务划一条边界。假如渲染通过外部付费服务执行，分支冲突时服务可能已经扣过钱。一次业务操作的标识应跨执行重试保持稳定，向支持幂等的服务重放同一个标识。服务既不去重也查不到结果时，就把操作留在「结果未知」，别因为工作区能回滚而自动再付一次。

## 有一个文件，渲染器从没打开过

实验里我最不满意的是第四行。只改了一句项目说明，代次增加，预览图也被挡了下来。

能不能给每次计算记下读过的文件，发布前逐个核对，只要都没变就复用？

给这个房间加一道最后的合成工序。它会按顺序把 `layers/` 目录里的 PNG 叠到预览上。第一次渲染时，目录里只有 `frame.png`。用户在任务快结束时，新加了一个 `watermark.png`。

旧进程读过的文件，一个字节都没变。新图少了水印。

这次缺少的依赖是一次目录查询的答案。还有一种更隐蔽的情况，渲染脚本先查找项目自己的色彩配置，找不到才退回系统默认值。过去那次「没找到」同样影响了输出。

如果要做 AgentFS，我很想先为这类查询留出位置。

| 计算当时观察到了什么 | 复用前可以怎样复核 |
| --- | --- |
| 读了场景和纹理 | 核对实际输入的内容版本 |
| 枚举了一组图层 | 重做同样的筛选和排序，比对结果 |
| 找不到项目色彩配置 | 确认这个路径仍然不存在 |
| 按某套渲染环境生成图片 | 核对镜像、工具链、字体和关键参数 |

这里又撞上了块设备的取舍。[第七课](/blog/firecracker-block/#map)里，虚拟磁盘拿到的是扇区和缓冲区。它不知道刚才发生了一次「列出所有 PNG」。如果查询完全命中客体缓存，后端甚至看不到一次读盘。想只靠块访问日志还原上面那张表，缺的信息太多。

第一版我会让认识输入格式的工具主动声明依赖。对任意 Bash 脚本，除非能可靠观察目录、配置、环境和外部输入，先按整份工作区版本判断。以后即使证明旧图还能用，也要在新主干上重新组装只包含输出变化的候选，保留用户刚改的说明。**放宽的是复用条件，发布时仍要核对当前写入资格。**

人的确认也有类似的问题。用户同意的是「按眼前这组参数花 10 元试渲一张」。如果确认之后更改了分辨率、数量或报价，回放一句「可以」不该让下一轮自动继承这笔预算。我会把影响费用的输入和操作范围跟确认记录放在一起，让分叉后的会话能解释，当时用户究竟答应了什么。

<div id="research"></div>

## 接下来，我想拿三组工作负载试试

Max Xu 在文末选了两个很实在的指标。一个从发出执行请求量到程序读到工作区第一份数据，另一个从进程退出量到机器能安全交还、外部能读到完整结果。我想把秒表再拆细一点。下面是实验设计，尚未在真实集群上做过这些对比。

**第一组，连续改五次代码。** 固定一个 Rust 仓库和五个小补丁，每次都跑 `cargo check`。两次调用之间分别等 5 秒、1 分钟和 15 分钟。比较用完即销毁、保温一小段时间、保存现场再恢复。把冷缓存和可复用的编译缓存分组，别把缓存的收益全算到虚机头上。

除首次读文件，还记下编译器真正开始检查改动的时刻。打开 `Cargo.toml` 可能非常快，随后却要重建所有依赖。最后按每个成功任务的总费用和端到端 P95 排序。如果短间隔时保温能明显省钱，就没必要把一次工具调用硬规定成一台机器的寿命。

**第二组，让一百个分支各改一张贴图。** 一套系统把工作区按文件提供给客体，一套用私有块设备，另加一组把可丢弃的中间文件留在本地。对每一组分别记录命令退出、最后一份必需数据离开机器、外部读者按版本读到完整结果、计算资源实际释放的时间。

这几个时刻可能不按固定顺序出现。如果结果已经交给独立的持久化服务，发布排队时也许就能释放机器。反过来，读者命中了宿主上的一份临时缓存，能打开图片也未必经得起宿主消失。要在关键步骤中断一次执行，再从另一台机器读取清单和数据。最后删除其中九十九个分支，看看还要为多少历史块付费。[GlideFS 的卷快照和派生接口](https://github.com/beyondoss/glidefs)适合拿来研究这段存储生命周期。

**第三组，让旧执行者故意晚到。** 分别在删灯、新增水印、只改说明、撤回许可、发布成功但回信丢失以后送回旧图。记录两个数，放过了多少张过时的图，又拒绝了多少张本来还能用的图。每种策略都先通过旧写入不得覆盖用户修改的测试，再比较能省掉多少渲染。否则只要大胆复用一切，命中率就会很好看。

## 如果主分支里没有 preview.png 呢？

写到这里，我反而不想让这个房间的预览功能频繁提交文件了。

如果产品由我们控制，我会保留一个简单的查询。打开房间时，先取得这次展示的场景版本，从中确定渲染输入，再去找对应的图。第一版用输入文件的版本、渲染环境版本和参数做查询键，值是图片引用。以后弄清哪些依赖能可靠复核，再缩小这个范围。生成的图片不计入输入版本，否则每生成一张图，自己的输入版本又变了一次。

```text
场景 v17  →  渲染输入 A  →  有台灯的图
场景 v18  →  渲染输入 B  →  还在等待
```

请求回来时，界面也要核对自己是否还在展示这组输入。用户切到了 B，A 的结果就留在历史记录里。要让用户先看一眼旧方案也可以，给它加一句「来自上一版」。

这样做有个很实际的好处。即使先前那张图早已发布成功，用户今天才删灯，新场景也不会继续把旧图当成自己的预览。前面那条条件更新能挡住迟到的写入，却管不到一次成功写入之后发生的编辑。

要是下游是一套只认固定路径的老程序，我会在它启动时，按指定版本把匹配的图片放到私有目录下的 `preview.png`。如果用户明确要求「就把这张图交付到项目里」，或者 Agent 要改的是源代码、场景文件本身，再走前面的候选、审查和条件提交。

[第一课](/blog/firecracker/#architecture)让 Agent 读一个文件，我们花了十二课弄清楚那几个字节怎样从磁盘来到进程手里。这次多走了一小段。文件已经读完，机器也可以关掉，系统仍得记得那张图是替哪一版房间画的。

至于开头那盏灯，用户把进度条拖回昨天的时候，它还应该亮着。

[试着发布一次旧结果](#lab) · [第十二课的任务重试实验](/blog/firecracker-sandbox/#lab) · [Firecracker 系列目录](/blog/firecracker-start/#roadmap)
