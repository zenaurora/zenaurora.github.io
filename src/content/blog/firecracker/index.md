---
title: "Firecracker 第一课｜虚机暂停了，谁还在回答请求？"
description: "给编程 Agent 一台小虚机，让它读出一行文件，再按下暂停键。跟着这条命令，看看 Firecracker、KVM 和客体 Linux 各自做了什么。"
date: 2026-12-29
authors:
  - maokaihe
tags:
  - Rust
  - Firecracker
  - Sandbox
  - fully AI
---

<link rel="stylesheet" href="/static/firecracker/reading.css">

<nav class="fc-skip" data-toc-scroll-padding aria-label="课程快捷入口">
  <a href="#architecture">架构图</a>
  <a href="#walkthrough">分步演示</a>
  <a href="#notes">速查笔记</a>
  <a href="#quiz">自测</a>
  <a href="/blog/firecracker-start/">第二课</a>
  <a href="/blog/firecracker-architecture/">架构总览</a>
  <a href="/blog/firecracker-start/#roadmap">十二课目录</a>
</nav>

你给一台正在运行的 Linux 虚机按下暂停。然后，几乎同时发出两个请求。

1. 通过 SSH 在里面执行 `true`。这个命令几乎什么都不做，成功就退出。
2. 在宿主机上问 Firecracker，这台虚机现在是什么状态？

猜猜哪一个会先回来。

Firecracker 仓库里恰好有两个测试，分别检查这两件事。暂停后，测试给 SSH 一秒钟，等到的是超时。查询状态却能得到 `Paused`。再让虚机继续运行，`true` 又能执行了。[暂停与恢复测试](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/tests/integration_tests/functional/test_pause_resume.py)

这挺奇怪的。**如果整台机器都停了，究竟是谁回答了「我停了」？**

先记住这个问题。我们给编程 Agent 准备一台小机器，让它读出 `/work/plan.md` 的第一行，随后把机器暂停。走完这趟，你就能在纸上把 Firecracker 的主要部件画出来。

> 正文约 12 分钟。例子取自 [Firecracker 4c4355622](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/README.md)，采用 Linux/KVM、HTTP API 和默认的单队列虚拟磁盘。课末练习在手机上就能做。

第一次接触这些术语，可以先读完第一课，再挑一个问题往下看。

- [Linux VFS｜为什么同一个文件名能读出两个版本？](/blog/firecracker-vfs/)
- [KVM｜两字节的程序怎样让虚拟 CPU 跑起来？](/blog/firecracker-kvm/)
- [VirtIO｜读了 4096 字节，为什么完成记录里写着 4097？](/blog/firecracker-virtio/)

后面读到页表、事件循环和快照时，还会遇到一些值得单独拆开的问题。比如两台虚机共用一份快照，改一个字节会多占多少内存？[按问题查全部概念选读](/blog/firecracker-start/#concepts)。

## 1. 把两台 Linux 分开画

假设我们有一台 Linux 服务器。登录以后，启动一个名叫 `firecracker` 的程序。从这台服务器的角度看，你刚刚多了一个用户态进程。我们把这台服务器叫作**宿主机（host）**。

等虚机启动完成，再登录进去。你也能看到 Linux、进程、内存、磁盘，甚至还有自己的 1 号进程。这套 Linux 有自己的内核，叫作**客体（guest）**。刚才的 `true` 就在这里执行。

这两次登录很容易混淆。试着在纸上写下两个文件名。

- 在**宿主机**上，`/images/rootfs.ext4` 是一个普通文件。Firecracker 打开它，给客体提供一块虚拟磁盘。
- 在**客体**里，Linux 挂载这块盘上的根文件系统，按路径找到 `/work/plan.md`。

这里假设文档预先写进了根磁盘镜像。宿主上就算碰巧也有 `/work/plan.md`，改动它也不会自动修改客体里的那一份。这是理解文件共享和沙箱隔离的第一步。[块设备如何映射](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/block.md)

现在看图。顺着计算和读盘两条路径，分别找出「谁让指令跑起来」和「谁去取数据」。图外还有一个能发启动与暂停请求的宿主控制程序。

<figure id="architecture">
  <a href="/static/firecracker/architecture.svg" aria-label="打开完整架构图">
    <img src="/static/firecracker/architecture.svg" width="960" height="624" alt="客体程序与内核在上层。宿主上的 Firecracker 通过 vCPU 线程和 KVM 执行客体指令，通过 virtio-blk 后端读取宿主镜像。">
  </a>
  <div class="fc-lanes">
    <section>
      <strong>计算</strong>
      <div>Firecracker 的 vCPU 线程</div>
      <small>↓　KVM_RUN</small>
      <div>宿主内核的 KVM</div>
      <small>↓　借助硬件虚拟化</small>
      <div>物理 CPU 执行客体指令</div>
    </section>
    <section>
      <strong>读盘</strong>
      <div>客体里的 ext4 和 virtio-blk 驱动</div>
      <small>↓　通过内存中的 virtqueue</small>
      <div>Firecracker 的块设备后端</div>
      <small>↓　按偏移读取</small>
      <div>宿主文件 /images/rootfs.ext4</div>
    </section>
  </div>
  <figcaption>图 1　同一条 head 命令的两条路径。<a href="/static/firecracker/architecture.svg">放大看全图</a></figcaption>
</figure>

**Firecracker 是一款用 Rust 写的虚拟机监控器，简称 VMM。** 这个名字里的「监控」容易让人以为它只负责观察。其实内存怎样交给客体、这台机器有几颗虚拟 CPU、哪份镜像接在哪块磁盘上，都要由它来安排。一个 Firecracker 进程最多承载一台 microVM。[官方设计](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/design.md)

如果你用过 Docker，可以在这里停一下。普通 Linux 容器里的程序发起系统调用时，处理它的是宿主 Linux 内核。同一段程序放进这台 microVM，首先接手的是客体自己的内核。等到后面读文件时，这个区别会变得很具体。

既然要给它一整套内核，为什么还叫它「微」虚机？

想象你要同时给很多个编程任务准备环境。每台机器上多一个需要初始化和维护的设备，这笔开销就会重复很多次。Firecracker 保留独立客体内核与硬件虚拟化，尽量缩小设备模型，并直接加载指定内核。代价是平台需要准备合适的内核、根文件系统和宿主侧资源。这里的 *micro* 说的是这套虚拟硬件和管理程序的取舍。[项目设计目标](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/CHARTER.md) · [NSDI 论文](https://www.usenix.org/conference/nsdi20/presentation/agache)

## 2. 进程已经启动，虚机为什么还没启动？

回到宿主机。现在只有一个刚启动的 Firecracker 进程。我们选择由外部程序逐项配置它。此时它已经能通过宿主上的 Unix 域套接字接收 HTTP 请求。问它 `GET /`，会看到 `Not started`。

这时该轮到你给它一份机器配置了。先给这台机器 2 个 vCPU 和 1 GiB 内存。接着指明两份文件。

- **内核镜像**里是客体 Linux 启动时要执行的代码。
- **根磁盘镜像**里是这套 Linux 挂载后能看到的目录、程序、库和我们的 `plan.md`。

配置请求的顺序可以对照下面这张表。它是一段简化的交互记录，省略了请求体、日志和网络准备。要用 SSH，还需配置网络并让客体运行 SSH 服务。

| 宿主控制程序发出的请求 | 回答的问题 |
| --- | --- |
| `PUT /machine-config` | 给客体几颗虚拟 CPU、多少内存？ |
| `PUT /boot-source` | 启动哪个内核，传什么启动参数？ |
| `PUT /drives/rootfs` | 用哪个宿主文件提供根磁盘？ |
| `PUT /actions`，动作是 `InstanceStart` | 现在按这份配置开机 |

最后一次请求让配置变成一台运行中的机器。宿主 Linux 内核有一套叫 **KVM** 的虚拟化功能。Firecracker 通过它创建虚机和 vCPU，告诉它哪段内存要交给客体。装入内核、接好设备也是 Firecracker 的工作。各个 vCPU 起初都处于暂停状态，等整台机器准备好，才开始执行。接下来，客体内核才能挂载根文件系统、启动用户空间程序。[官方启动示例](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/getting-started.md) · [组装与启动的分界](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/builder.rs#L455-L474)

有个很实用的推论。假如控制程序收到 `InstanceStart` 成功的响应，马上去连 SSH，连接却失败了，这两个结果可以同时成立吗？

可以。**虚拟 CPU 开始执行**和**你的程序已经能接单**中间，隔着客体 Linux 启动和服务初始化。官方入门示例在启动之后还会等一会儿。自己写沙箱时，可以让客体里的执行服务主动报告就绪，或用实际请求探测它。

## 3. 这两颗 vCPU 到底在哪里？

如果此刻能在宿主上观察 Firecracker 的线程，你会找到三类工作。这里按默认配置画，选用额外功能时可能还有其他线程。

| 宿主侧角色 | 它此刻在忙什么 |
| --- | --- |
| API 线程 | 收取宿主管理请求，转交给负责执行操作的部分，再返回结果 |
| VMM 主线程 | 协调虚机状态，运行事件循环，处理默认配置下的虚拟设备事件 |
| 两条 vCPU 线程 | 每条对应一颗虚拟 CPU，借助 KVM 执行客体指令 |

所以，宿主只有一个 Firecracker 进程，客体却看见了两颗 CPU。宿主 Linux 可以把这两条 vCPU 线程安排到物理 CPU 上运行。配置两颗 vCPU 本身不保证独占两颗物理核心。[线程模型](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/design.md) · [块设备线程选项](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/block.md)

把其中一条 vCPU 线程单独拿出来看。它向 KVM 发起一个叫 `KVM_RUN` 的请求。接下来，物理 CPU 在硬件虚拟化支持下执行客体代码。比如程序在内存里给数组求和，大量加法可以直接跑过去，Firecracker 无须逐条翻译它们。

执行过程中，某些事件会让 CPU 从客体执行环境退出，这叫 **VM exit**。KVM 可以在内核里处理其中一部分。需要用户态参与时，`KVM_RUN` 才可能带着原因返回给 Firecracker。处理完再进入运行循环。看到 *exit* 这个词，先看它说的是「这次进入客体结束了」，还是「整个虚机进程结束了」。[KVM 接口文档](https://docs.kernel.org/virt/kvm/api.html) · [vCPU 循环](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vcpu.rs#L217)

现在让客体程序做一次普通系统调用。它先进入哪个内核？

进入**客体 Linux 内核**。客体程序从用户态进入客体内核态，依然可以留在虚机里。系统调用和 VM exit 描述的是两种不同的切换。你可以在 [KVM 的四个小例子](/blog/firecracker-kvm/#lab)里试着判断，哪些操作会把控制权交回 Firecracker。

## 4. 读一次 plan.md，文件名在哪里消失？

假设客体中的执行服务已经收到命令。

```sh
head -n 1 /work/plan.md
```

这里用 `head` 只为说明想读什么。先忽略程序本身和目录元数据的读取，只跟踪装着第一行的那部分文件数据。假设这部分数据尚未进入客体页缓存。

**第一步，客体找文件。** 客体 Linux 通过 [VFS 解析路径、找到文件对象](/blog/firecracker-vfs/)，检查权限，再通过 ext4 找到文件数据在虚拟磁盘上的位置。走到块设备这一层，请求里已经用不到 `plan.md` 这个名字了。[内核 VFS 文档](https://docs.kernel.org/filesystems/vfs.html)

**第二步，驱动交出请求。** 客体里的 virtio-blk 驱动在内存中准备一份请求头，写明操作和起始扇区。它用一组描述符指向请求头、接收数据的缓冲区和存放结果状态的地方。驱动把这组描述符交给双方约定的队列，按需通知设备端。这种队列叫 **virtqueue**。[Linux 的 VirtIO 说明](https://docs.kernel.org/driver-api/virtio/virtio.html)

等等，队列放在客体内存里，宿主上的 Firecracker 怎么读得到？还记得开机时交给 KVM 的那段内存吗？它就映射在 Firecracker 进程的地址空间里。客体把它当作自己的物理内存，Firecracker 也能找到其中存放队列和缓冲区的区域。两边对同一批字节有各自的地址。

**第三步，Firecracker 处理块请求。** 默认配置下，VMM 主线程用 Linux 的 `epoll` 同时等着好几个事件源。磁盘队列有了通知，它就让块设备后端取出请求。假设要读的 4 KiB 从第 2048 号扇区开始，按每个扇区 512 字节换算，就是从宿主原始镜像偏移 1 MiB 的地方读取 4096 字节。这个位置是教学假设，真实位置由文件系统决定。[块请求格式](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/request.rs#L201-L215)

**第四步，客体拿到结果。** 后端把数据填进客体提供的内存缓冲区，更新完成队列，按需发出虚拟中断。客体驱动收取结果。客体里的 `head` 最终拿到字节，找到第一个换行符，打印这一行。[块设备处理队列](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/worker.rs#L113-L206)

现在你知道了，**客体文件系统理解文件名，虚拟块设备理解扇区，宿主文件系统理解镜像文件。** 管理 API 在这次块读取中没有接收任何请求。

这个例子还藏着一个小问题。读了 4096 字节，为什么设备会在完成记录里填 4097？可以去 [VirtIO 篇](/blog/firecracker-virtio/)数一数。

### 再读一次，只改一个条件

还是那份文件，还是那条命令。这一次，包含第一行的数据页仍在客体 Linux 的页缓存里，而且有效。

哪几步可以省掉？

客体程序仍然打开文件、请求数据。客体内核可以直接从缓存满足这次数据读取，第二步至第四步里的设备往返就省下了。另一方面，即使客体缓存没命中，请求也可能由**宿主**页缓存满足。看到一次虚拟磁盘请求，仍不能据此断言物理 SSD 被读了一次。[Linux 页缓存](https://docs.kernel.org/mm/page_cache.html)

## 5. 暂停以后，谁在回答？

现在回到开头。宿主控制程序向 Firecracker 发送 `PATCH /vm`，要求进入 `Paused`。暂停完成后，vCPU 不再执行客体指令，常规设备仿真也暂停了。客体的 SSH 服务得不到执行机会，连一个 `true` 都跑不完。

宿主上的 Firecracker 进程仍然活着。**API 线程能收请求，VMM 主线程在暂停期间仍处理管理请求。** 所以它们能回答 `GET /`，也能接收让机器继续执行的请求。否则，第一条暂停指令就会成为你最后一条可用的管理指令。[暂停语义及在途 I/O 的例外](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/snapshotting/snapshot-support.md)

这两条路径今后会经常见到。

- **控制面**管理机器本身。配置、启动、查询、暂停都走这里。
- **数据面**承担工作负载运行时的实际数据传输。刚才从虚拟磁盘把数据读回客体就走这里。

如果你正在做 Agent 沙箱，还有第三件事值得单独标出来。**谁把 `head` 这条命令交给了客体？** 入门示例用 SSH。你也可以在客体里放一个执行服务，通过 vsock 和宿主通信。vsock 提供字节通道，命令格式、授权、退出码和日志由上下层程序约定。Firecracker 的 `/actions` 用于管理虚机，没有通用的「执行任意 shell 命令」动作。[Actions](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/api_requests/actions.md) · [vsock](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/vsock.md)

## 6. 关掉虚机，明天还能接着写吗？

暂停时，原来的进程和内存还在。如果要回收这台宿主机，就需要一份可以在新进程中装回去的状态。

想象下午三点，客体编辑器里已经敲下了第二行，但还没保存。此时做快照。

| 保存了什么 | 能找回什么 |
| --- | --- |
| 只有此时的根磁盘镜像 | 已经写到这份镜像的内容。编辑器内存里的第二行没有跟来 |
| 客体内存、虚机状态和配套的磁盘版本 | 在兼容环境中，可以从当时的执行现场继续，包括仍在内存中的编辑缓冲区 |
| 只有 Agent 对话记录 | 能知道当时讨论过什么。磁盘和正在运行的进程还得分别找回来 |

Firecracker 的普通文件快照会保存客体内存和虚机状态。**磁盘文件的版本由调用方负责**。如果把下午三点的内存配上五点已经修改过的磁盘，客体可能拿着旧缓存和旧文件系统状态继续操作一份新磁盘。恢复时还要准备好对应资源，现有网络连接也不保证能延续。[快照文档](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/snapshotting/snapshot-support.md)

这就是 Firecracker 与 AgentFS 相遇的地方。假如让你设计「回到上一轮」，恢复记录里至少要能找到对应的会话位置、工作区版本，以及需要保留的虚机现场。至于三点以前已经发给外部服务的消息，回滚这台虚机也撤不回来。

<div id="walkthrough"></div>

## 走一遍从开机到暂停的过程

在第四步停一下。你还能找到 `plan.md` 这个名字吗？这时出现的 `rootfs.ext4` 又是谁的文件？再比较第五步和第六步，同一条命令执行两次，数据走的路有多长？

<div class="fc-flow" data-fc-flow hidden></div>
<script type="module" src="/static/firecracker/flow.js"></script>

## 读一份配置，猜四次返回值

下面从[仓库的示例配置](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/tests/framework/vm_config.json)里摘了几个字段。先找出客体要执行哪个内核、根磁盘由哪个文件提供、能看到多少颗 CPU 和多少内存。

```json
{
  "boot-source": {
    "kernel_image_path": "vmlinux.bin"
  },
  "drives": [{
    "is_root_device": true,
    "path_on_host": "bionic.rootfs.ext4"
  }],
  "machine-config": {
    "vcpu_count": 2,
    "mem_size_mib": 1024
  }
}
```

再看[另一个测试里的四次查询](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/tests/integration_tests/functional/test_pause_resume.py#L91-L121)。每次操作成功后，控制程序都发一次 `GET /`。试着在心里填空。

1. 机器配置好了，还没开机。状态是 ____。
2. 刚执行了 `InstanceStart`。状态是 ____。
3. 发出暂停请求 `Paused`。状态是 ____。
4. 发出恢复请求 `Resumed`。状态是 ____。

<details>
<summary>核对配置和四次查询</summary>

内核是 `vmlinux.bin`，根盘是 `bionic.rootfs.ext4`，客体有 2 个 vCPU 和 1024 MiB 内存。

依次是 **Not started → Running → Paused → Running**。最后那条请求写的是 `Resumed`，它告诉 Firecracker 该做什么。查询回答的是「现在怎么样了」，所以结果和第二次一样。

</details>

<details>
<summary>在电脑上对照原始文件</summary>

如果已经克隆过 Firecracker，进入仓库后只跑最后两条命令即可。读这两个文件不需要 KVM，实际开机可参照[运行条件](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/getting-started.md)。

```sh
git clone https://github.com/firecracker-microvm/firecracker.git
cd firecracker
git show 4c4355622:tests/framework/vm_config.json
git show 4c4355622:tests/integration_tests/functional/test_pause_resume.py
```

</details>

回到开头，现在试着用一句话解释 SSH 和管理请求的差别。**暂停让客体的 Linux 停下来了，宿主上负责管理它的进程还在工作。** 假如你还记得第二次读文件时可以省掉哪一次往返，今天这台小机器就算摸清了。

---

<div id="notes"></div>

## 速查笔记｜这件事归谁管？

[回看架构图](#architecture) · [重走一次流程](#walkthrough) · [官方设计](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/design.md)

**先问一句，眼下谁在等谁？** 虚机还没开机时，控制程序在等 Firecracker。开机后连不上 SSH 时，你可能在等客体启动。程序读文件时，客体又可能在等宿主把字节送回来。

### 一台机器，三条路径

- **开机**。宿主控制程序通过管理 socket 发送 HTTP 请求，API 线程转给 VMM，vCPU 开始运行。此时 `GET /` 报告 `Running`，客体里的服务还要单独检查。
- **交给 Agent 一条命令**。宿主客户端通过 SSH 或约定好的 vsock 协议联系客体服务，后者启动子进程，交回 stdout、stderr 和退出码。超时还需确认子进程的状态。
- **读文件，客体缓存未命中**。客体文件系统经 virtio-blk 驱动、virtqueue 和 Firecracker 块设备后端读宿主镜像。数据进入客体缓冲区，驱动收到完成通知，应用读到字节。

管理 socket 和 vsock 都能在宿主上看到 Unix 套接字。要区别它们，问对端是谁。前者的对端是 Firecracker 管理 API。走后者可以连到客体里某个端口上的程序。[vsock 通信示例](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/vsock.md)

### 见到这些词，先在脑中定位

| 名称 | 位置与职责 |
| --- | --- |
| **microVM** | 客体看到的一台小型虚拟机，有自己的内核。一个 Firecracker 进程最多承载一台 |
| **VMM** | 宿主用户态的虚拟机监控器。读文档时留意 `VMM thread` 专指其中协调状态与设备事件的主线程 |
| **KVM / vCPU** | KVM 位于宿主内核。每颗虚拟 CPU 对应一条宿主线程，它用 `KVM_RUN` 进入客体执行。何时获得物理 CPU 时间由宿主调度器决定 |
| **guest memory** | 客体的物理内存，在 Firecracker 进程中有对应映射。驱动和虚拟设备可以通过它交换请求与数据 |
| **virtio / virtqueue** | 前者约定驱动与虚拟设备如何合作，后者是传递请求与完成信息的队列。队列描述符能指向装数据的缓冲区 |
| **epoll / eventfd** | 一个让线程等待多个事件源，一个能用文件描述符发送通知。可把通知理解为「有活了」，具体块请求在队列里 |
| **virtio-blk / rootfs** | 客体从虚拟块设备读写一段段字节，客体文件系统把它们组织成目录与文件。rootfs 是挂载在 `/` 的文件系统 |
| **virtio-net / TAP** | 客体网卡驱动与 Firecracker 网络后端配合。后端通过宿主的 TAP 虚拟网络接口收发以太网帧，后续转发与访问策略由宿主安排 |

**容易看漏的配置。** 这个版本里，省略 `num_queues` 和写 `num_queues: 1`，客体都只看见一个块设备队列。前者由 VMM 主线程处理，后者有一条专门的工作线程。[块设备文档](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/block.md) · [网络示例](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/network-setup.md)

### 从动作倒推状态

| 已成功执行的操作 | 查询结果 |
| --- | --- |
| 已配置机器，尚未开机 | `Not started` |
| `PUT /actions` 请求 `InstanceStart` | `Running` |
| `PATCH /vm` 请求 `Paused` | `Paused` |
| 暂停后 `PUT /snapshot/create` | 仍为 `Paused` |
| `PATCH /vm` 请求 `Resumed` | `Running` |
| 新进程 `PUT /snapshot/load`，`resume_vm` 为 `false` | `Paused` |
| 同样加载快照，`resume_vm` 为 `true` | `Running` |

**恢复前核对三样东西。** 同一时刻的客体内存、虚机状态、每块盘的版本。前两项由 Firecracker 保存，盘由调用方管理。还要检查宿主兼容性，准备 TAP 等资源，安排客户端重连。Agent 会话进度和已发生的外部操作要另记。[快照说明](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/snapshotting/snapshot-support.md) · [恢复测试](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/tests/integration_tests/functional/test_snapshot_basic.py)

### 做沙箱时，多画一圈边界

假设有人把不可信的仓库交给 Agent 去跑测试。除了隔开客体与宿主，还要问一句，**宿主上的 Firecracker 进程本身能做什么？**

- [jailer](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/jailer.md) 在运行 Firecracker 前准备受限的文件系统视图、降低权限，还能按配置设置命名空间与 cgroup。命名空间隔开能看到的资源，cgroup 可限制 CPU 时间、内存等用量。
- [seccomp](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/seccomp.md) 限制 Firecracker 各类线程能向宿主内核发起的系统调用。客体程序打开 `plan.md` 时，首先处理这个调用的是客体内核。
- [宿主侧策略](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/prod-host-setup.md) 决定谁能访问管理 socket、哪些文件能交给虚机、网络可以去哪里。给虚机配上网卡后，还得单独制定出站策略。

<div id="quiz"></div>

## 自测｜换个条件再想想

1. 开了两台虚机，A 配 2 个 vCPU，B 配 1 个。宿主上有几个 Firecracker 进程、几条 vCPU 线程？能推算独占的物理核心数吗？

<details>
<summary>查看第 1 题的思路</summary>

两个 Firecracker 进程，合计三条 vCPU 线程。物理核心是否独占要看宿主调度与资源分配。别把 API、VMM 等其他线程加到 vCPU 数里。

</details>

2. 把客体的 `plan.md` 改名为 `todo.md`，数据块位置没有变化。如果只看一次读取文件内容的块请求，能从请求头读出新名字吗？

<details>
<summary>查看第 2 题的思路</summary>

看不出来。块请求描述操作和扇区等信息。改名可能引发目录元数据写入，题目只问读取文件内容的那条请求。

</details>

3. 你用快照启动了一个新进程。`GET /` 返回 `Paused`，SSH 一直没有回应。重装 SSH 服务以前，先查哪个字段？

<details>
<summary>查看第 3 题的思路</summary>

先看加载快照时的 `resume_vm`。若为 `false`，先让虚机恢复运行，再检查网络与服务。此时旧连接也可能需要重建。

</details>

## 第二课之前，挑一个问题翻仓库

- **谁能证明暂停后管理 API 还活着？** 从 [test_pause_resume.py](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/tests/integration_tests/functional/test_pause_resume.py) 入手。找到两处 `Paused` 状态下的操作。
- **官方示例在哪里等待客体启动？** 从 [getting-started.md](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/getting-started.md) 入手。找到 `InstanceStart` 后等待客体启动的步骤，想想怎样探测就绪。
- **收到开机请求时，谁把配置变成虚机？** 从 [rpc_interface.rs](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/rpc_interface.rs) → [builder.rs](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/builder.rs) 入手。搜索 `build_and_boot_microvm`，看清组装和开始执行的先后关系。
- **为什么恢复动作和查询结果拼写不同？** 从 [API 定义](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/firecracker/swagger/firecracker.yaml) 入手。搜索 `Resumed` 和 `Running`，对照请求与响应。

接着读 [第二课｜同一条开机请求，为什么只成功一次？](/blog/firecracker-start/) 也可以先翻翻[课程表](/blog/firecracker-start/#roadmap)。

[回到架构图](#architecture) · [复习速查笔记](#notes) · [其他课程](/tutor/)
