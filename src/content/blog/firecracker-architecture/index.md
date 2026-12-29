---
title: "Firecracker 整体架构｜一台 microVM 里，谁在等谁？"
description: "沿着一行文件，从调度程序走到 KVM 和 VirtIO，再跟着一次暂停走回来。借一张架构图和四组对照，解释为什么多开一条磁盘线程会改变管理请求的等待时间。"
date: 2026-12-30T01:35:00+08:00
authors:
  - maokaihe
tags:
  - Rust
  - Firecracker
  - Sandbox
  - fully AI
---

<link rel="stylesheet" href="/static/firecracker/reading.css">

<nav class="fc-skip" data-toc-scroll-padding aria-label="总览快捷入口">
  <a href="#overview">架构图</a>
  <a href="#boot">启动</a>
  <a href="#io">读盘</a>
  <a href="#pause">暂停与快照</a>
  <a href="#lab">换条线程</a>
  <a href="#related">相关工作</a>
  <a href="/blog/firecracker-start/#roadmap">十二课目录</a>
</nav>

**摘要**　给一台 microVM 配一块单队列磁盘。客体正在读盘，宿主请求暂停。磁盘还没读完，Firecracker 能先答复「已暂停」吗？

只看客体里的队列数，答不出来。Firecracker 可以把队列交给处理管理请求的主线程，也可以另开一条线程。两种配置下，客体跑同一个 Linux，看到同一块盘，等待却可能发生在不同地方。本文跟着一次读文件和一次暂停，找出等待发生在哪行代码，再用这个结论解释快照为什么要按特定顺序保存。

## 1　引言（Introduction）

第一位用户让编程 Agent 做一件小事。

```sh
head -n 1 /work/plan.md
```

输出是 `build`。第二位用户也发来同一条命令。他的文件里写的是 `test`。

把两个进程的工作目录设成不同的地方，够了吗？再看一眼命令。它用的是绝对路径。换了当前目录，两个进程找的还是同一个 `/work`。我们至少得给它们各自的文件系统视图。

接下来，用户要执行仓库里的脚本。脚本可以再启动别的程序，可以联网，也可以自己发系统调用。Linux 容器能给它们不同的挂载视图、网络环境和资源配额，应用的系统调用依然进入同一个宿主内核。假如平台希望把两个租户面对的内核也分开，同时让现成的 Linux 二进制照常运行，一条路是给每个隔离环境引导自己的 Linux。

这条路的代价，只开一台虚机时很容易忽略。假设每份环境都多占 1 MiB，开 4,096 份就多占 4 GiB。要是任务只运行一小会儿，创建环境时多等的每一步也会出现在用户的等待时间里。这是算术例子。Agache 等人在 [《Firecracker: Lightweight Virtualization for Serverless Applications》（NSDI 2020，第 1、2 节）](https://www.usenix.org/system/files/nsdi20-paper-agache.pdf#page=2)里还讨论了租户间的资源干扰、已有软件的兼容性，以及大规模部署时能否继续使用熟悉的 Linux 运维工具。

于是问题缩小了。**既然给了客体一个真的 Linux，宿主还需要理解多少 Linux 的事？**

拿 `/work/plan.md` 来说。客体内核已经会查目录、检查权限、读文件系统。假定 `/work` 在一块虚拟磁盘上，宿主完全可以只给它一排按编号读取的扇区。这样，宿主上的虚拟机监控器（VMM）不用再实现一套处理客体路径的文件服务。宿主 Linux 仍然会打开自己的镜像文件，像 `/images/J7.ext4`。这里有两个文件系统，各自认得不同的名字。[论文第 3.1 节](https://www.usenix.org/system/files/nsdi20-paper-agache.pdf#page=6) · [扩展｜VFS 如何找到文件](/blog/firecracker-vfs/)

同样的取舍也出现在 CPU 一侧。宿主内核已经有 KVM，能借助硬件运行客体代码，已有调度器能安排线程运行。Firecracker 在用户态为一台 microVM 启动一个进程，组装客体需要的机器，给它配内存、虚拟 CPU 和设备。平台可以沿用 Linux 的进程、资源管理和观测工具，也仍然要信任宿主内核及相关代码。[论文第 2.1.3、3 节](https://www.usenix.org/system/files/nsdi20-paper-agache.pdf#page=5)

还剩下进程内部的分工。替客体读盘、收包、处理管理请求，每件事都配一条线程吗？共用线程能省掉一些交接，又会让原本无关的请求互相等待。沿着下面两个问题，可以把十二课串起来。

- **东西放在哪里？** 从一个文件名追到磁盘扇区，再追到客体内存里的几个字节。
- **现在轮到谁动手？** 从一封暂停请求追到最后一条回执，再看这时还有谁能改动那些字节。

<div id="overview"></div>

## 2　先把一台运行中的机器画出来

下图固定在 [Firecracker 4c4355622](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/README.md) 的一条具体路径上。宿主是 x86_64 Linux，启用 KVM 和管理 API，设备走 VirtIO MMIO，磁盘采用默认的内联处理。调度程序和客体 Agent 来自本系列的例子。图里保留了第八课的网卡，实际只读本地文件时可以省掉它。论文用来解释当年的设计动机，线程和设备以这份源码为准。

<figure>
  <a href="/static/firecracker/runtime.svg" aria-label="打开可放大的 Firecracker 运行时架构图"><img src="/static/firecracker/runtime.svg" width="984" height="528" style="width:100%;height:auto" alt="宿主管理客户端通过 API 线程请求 VMM 主线程，任务流通过 vsock 到达同一主线程。VirtIO 驱动和设备后端共享客体 RAM。每条 vCPU 线程经 KVM 运行客体指令，VMM 主线程通过消息控制 vCPU。"></a>
  <figcaption>图 1　默认单队列磁盘下的运行时。实线追数据，虚线追控制和唤醒。客体画在上方，表示它看到的接口，执行它的宿主线程画在中间。<a href="/static/firecracker/runtime.svg">放大查看</a> · <a href="/static/firecracker/runtime.pdf">单页 PDF</a></figcaption>
</figure>

用手指盖住左侧的 API 线程。已经在执行的 `head` 仍然可以读盘。再盖住深蓝色的 VMM 主线程。vCPU 还能执行一段纯计算，等到一笔新的磁盘请求必须由后端处理时，这次读就完不成了。此时把 API 线程露出来也没用，它可以读到暂停请求，却得等主线程回信。

图上的框很容易数错。配两颗 vCPU，按图数出**四条主要宿主线程**。主线程一条、`fc_api` 一条、`fc_vcpu 0` 和 `fc_vcpu 1` 各一条。客体的 `head` 由客体 Linux 调度到某颗 vCPU 上。`EventManager` 是主线程调用的对象。客体 RAM 映射占用的是进程的地址空间。这三样都不用各加一条宿主线程。[线程模型](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/design.md#L69-L87) · [创建 API 线程与事件管理器](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/firecracker/src/api_server_adapter.rs#L185-L233) · [创建 vCPU 线程](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vcpu.rs#L174-L215)

再把图和代码对起来。下面四个问题能帮你从仓库入口走到负责作决定的地方。

| 你手里的问题 | 先打开哪里 | 顺着什么找下去 |
| --- | --- | --- |
| 谁收下 HTTP，又是谁决定能否开机？ | [`api_server`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/firecracker/src/api_server/mod.rs#L174-L179) | 找 `VmmAction` 的接收端，再找 [`PrebootApiController`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/rpc_interface.rs#L437-L476) |
| 机器造好后，长期状态放在哪？ | [`Vmm` 的字段](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/lib.rs#L314-L330) | `vm` 通向虚机和 vCPU，`device_manager` 通向设备 |
| 谁能把客体的一次写操作送到设备？ | [`device_manager/mmio.rs`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/device_manager/mmio.rs#L203-L240) | 同时找地址总线、队列通知和中断注册 |
| 谁决定接下来处理 API 还是设备？ | [`ApiServerAdapter` 的循环](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/firecracker/src/api_server_adapter.rs#L69-L108) | 看 `Paused` 分支里少了哪次调用 |

[第一课](/blog/firecracker/)的两个实验可以拿来校验这张图。暂停之后，SSH 里的 `true` 超时，宿主的状态查询仍能得到 `Paused`。回答问题的那几条线程都在客体外。接下来把时间拨回到第一条线程还没建好的时候。

<div id="boot"></div>

## 3　开机时，三封回信各自保证了什么

### 3.1　Jailer 去哪儿了

部署时如果使用 Jailer，平台先请它准备 Firecracker 的运行环境。顺序有讲究。给定了网络命名空间，就先加入它。配置了 cgroup，就趁还能看见宿主的 cgroup 文件系统把进程放进去。然后切换根目录，最后执行 Firecracker。把设置 cgroup 的代码挪到切完根目录之后，原来的路径可能已经找不到了。[`Env::run` 的前半段](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/jailer/src/env.rs#L660-L692) · [执行目标程序](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/jailer/src/env.rs#L790-L797)

这也解释了图 1 里为什么没画一条 Jailer 线程。环境设置好，限制随进程生效。之后 API、vCPU 和 VMM 还会按各自的职责安装 seccomp 过滤器。平台仍要管好谁能连接管理套接字，给 TAP 配什么网络策略。[第十课｜进程能看见什么](/blog/firecracker-jailer/) · [扩展｜cgroup 如何记账](/blog/firecracker-cgroup/) · [Firecracker 的信任假设](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/design.md#L101-L109) · [线程过滤器](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/seccomp.md#L1-L18)

### 3.2　第一封回信，内核配好了

调度程序为任务 J7 准备好系统盘和第 17 版工作区镜像。配置 CPU、内存、启动内核、盘和 vsock 要发好几次请求。这里只挑出跟内核有关的那次。宿主通过 Unix 套接字发 `PUT /boot-source`。跟着它走进 `fc_api`，能看到一个很短的顺序。下面省掉错误处理，保留通信的先后。

```rust
self.api_request_sender.send(vmm_action);
self.to_vmm_fd.write(1);
let outcome = self.vmm_response_receiver.recv();
```

[发送端原文](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/firecracker/src/api_server/mod.rs#L174-L179)里有三个不同的动作。把带参数的操作交给一个通道，向 eventfd 写入 1，再从反方向的通道等结果。把前两行调换会怎样？运行中的主线程可能先被唤醒，去取请求却发现通道还空着。等请求真的入队，刚才那次唤醒已经用掉了。源码里甚至有一条处理空通知的日志。[接收端 `process`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/firecracker/src/api_server_adapter.rs#L138-L156)

开机前，处理操作的是主线程上的 `PrebootApiController`。`VmResources::build_boot_source` 把配置和 `BootConfig` 一起收好。沿着构造函数再往里走一步，已经有了 `File::open`。这次成功返回后，如果把同一路径原子替换成另一份内核，手里已经打开的文件仍指向旧的那一份。[资源构造](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/resources.rs#L470-L479) · [打开内核](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vmm_config/boot_source.rs#L101-L111) · [第三课的换文件实验](/blog/firecracker-boot-source/)

### 3.3　第二封回信，vCPU 可以跑了

等到 `InstanceStart`，主线程才沿着 `build_and_boot_microvm` 做出图 1 的下半部分。装配过程里有三种容易混在一起的关系。

1. **把一段客体地址交给 KVM。** 给客体分配 RAM，加载内核。注册内存槽时，`guest_phys_addr` 记下客体物理起点，`userspace_addr` 记下这段内存在 Firecracker 进程中的虚拟起点。KVM 用这组信息建立映射。设备后端自己也持有内存映射，稍后拿到一个客体物理地址，就能按所在区间和区间内的偏移找到同一份内容。[装配代码](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/builder.rs#L190-L265) · [内存槽](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/memory.rs#L426-L440) · [第四课｜客体内存](/blog/firecracker-memory/) · [扩展｜两阶段地址翻译](/blog/firecracker-paging/)
2. **把一段设备地址交给总线。** 给磁盘、网卡等分配寄存器地址，注册队列通知和中断，再把设备挂入事件管理器。这样，客体对某个地址的一次写入才有机会变成某台设备的工作。[挂接设备](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/builder.rs#L288-L310) · [MMIO 注册](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/device_manager/mmio.rs#L215-L240)
3. **把一颗虚拟 CPU 交给一条宿主线程。** 打开 [`Vcpu::start_threaded`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vcpu.rs#L187-L215)，留心 `take()` 和 `move`。发送命令和接收回执的两端先取出来，连同复制的 vCPU 文件描述符留给主线程。剩下的 `self` 跟着闭包进入新线程。主线程和所有 vCPU 线程先在启动屏障处会合。此时线程已经存在，vCPU 还处于 `Paused`。外层函数随后调用 `resume_vm()`，让它们开始运行。[启动屏障](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vm.rs#L278-L315) · [构造和启动之间的分界](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/builder.rs#L455-L471)

成功的 `Vmm` 被放进 `built_vmm`，开机前的请求循环因而结束。同一个套接字，之后接到的请求要交给 `RuntimeApiController`。再发一次 `InstanceStart`，接收它的控制器已经换了。[写入 `built_vmm`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/rpc_interface.rs#L717-L736) · [退出构造循环](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/rpc_interface.rs#L437-L465) · [运行期拒绝再次启动](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/rpc_interface.rs#L966-L990) · [第二课的三次开机](/blog/firecracker-start/)

### 3.4　第三封回信，工作区才可用了

`InstanceStart` 返回 HTTP 204 时，客体的根盘可能还没挂好。调度程序转向图中第二条竖线，等客体 Agent 启动。它连到 vsock 的宿主 Unix 套接字，发 `CONNECT 5000`。收到 `OK` 只说明这条连接建起来了。接下来，Agent 核对挂载的工作区，再发 `READY v17`。调度程序看到预期版本，才发 `RUN J7 1 v17`。

前两次成功是 Firecracker 对配置和启动的答复。第三次是应用对输入的确认。`J7 1 v17` 分别是任务号、执行轮次和输入版本。`CONNECT` 和 `OK` 属于 [Firecracker 的 vsock 连接协议](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/vsock.md#L59-L88)，`READY` 和 `RUN` 是第十二课自己约定的消息。测量冷启动时，停表的位置只差这几行，量到的可能是完全不同的工作。

<div id="io"></div>

## 4　读文件时，哪一步会回到 Firecracker

### 4.1　有时一次都不用

Agent 启动 `head`。一条 vCPU 线程已经在 [`self.kvm_vcpu.fd.run()`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vcpu.rs#L430-L449) 里。客体用户态发起系统调用，处理它的是客体 Linux。这次特权级切换本身不要求 `KVM_RUN` 返回给 Firecracker。

假设路径相关的元数据和文件内容都在客体缓存里，内存映射也就绪。从查找文件到把这行字复制到 `head` 的缓冲区，完全可以没有这块虚拟磁盘的参与。观察到客体调用了一次 `read`，不能据此推断宿主就读了一次镜像。[第五课｜vCPU 什么时候回到 Rust](/blog/firecracker-vcpu/) · [扩展｜KVM 的文件描述符](/blog/firecracker-kvm/)

现在只改一个条件。文件的第一个数据页不在客体页缓存里。假设元数据已齐，文件系统知道这页落在哪儿，我们只看由此引出的一笔块读。

### 4.2　同样是写寄存器，去向不同

开机时，客体驱动得先告诉磁盘队列有多大、描述符表放在哪里。遇到需要用户态模拟的寄存器写，`KVM_RUN` 把 `MmioWrite` 交回 **vCPU 线程**。它沿着总线找到 `MmioTransport`，更新配置。当驱动声明准备就绪，传输层才会尝试激活设备。[退出分派](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vcpu.rs#L455-L481) · [写寄存器](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/transport/mmio.rs#L306-L351) · [激活设备](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/transport/mmio.rs#L206-L232)

这里藏着一个跨线程的细节。[`MmioTransport` 的第一个字段](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/transport/mmio.rs#L53-L65) 是 `Arc<Mutex<dyn VirtioDevice>>`。vCPU 线程从总线找到它，主线程又从事件管理器找到它。`Arc` 让两条路共用一个设备，`Mutex` 让需要修改它的一方等另一方用完。驱动刚在一边配好的队列，另一边才能接着用。

等这笔读真正发生，驱动已经知道怎样排队了。它把扇区号、接收数据的内存位置、接收状态的位置写进客体 RAM，再把描述符链的头放进可用环。需要通知时，才向通知寄存器写入队列号。

再打开[注册设备的那十几行](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/device_manager/mmio.rs#L215-L227)。Firecracker 提前把**通知地址、队列号、对应的 eventfd** 交给了 KVM。写入恰好匹配时，KVM 可以直接触发这个 eventfd，省去一次返回用户态再分派 `MmioWrite` 的过程。这里省的是回到用户态 VMM 的往返。硬件仍可能退出客体交给 KVM 处理。[内核接口 KVM_IOEVENTFD](https://docs.kernel.org/virt/kvm/api.html#kvm-ioeventfd) · [第六课｜两次 MMIO 写入](/blog/firecracker-mmio/)

这能回答一个容易被图误导的问题。箭头从客体指向主线程，文件的字节经过 eventfd 吗？驱动即使向 0 号队列连写三次 0，后端从普通 eventfd 里也可能一次读出 3。它拿到的是合并的通知次数，具体有几笔工作，要去共享内存里查。管理 API 另用了带 `EFD_SEMAPHORE` 的 eventfd，一次消费一份通知。两边都把内容和唤醒分开存，存内容的地方却不同。[磁盘队列创建](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/device.rs#L538-L556) · [管理通道创建](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/firecracker/src/api_server_adapter.rs#L185-L195) · [扩展｜eventfd](/blog/firecracker-eventfd/)

### 4.3　数据回来后，谁把它交给客体

沿着 [`BlockWorker::process_queue_event`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/worker.rs#L113-L146) 往下读。它先清掉通知，再循环取描述符。名字里有 `Worker`，还不能说明它跑在单独的线程上。图 1 的配置下，这段代码就是主线程在跑。

假设设备读了 4 KiB，Agent 最后只要 `build` 五个字母。设备看见的是一段可写入的客体内存。它把整块数据送进去，填好状态字节，将这条链挂回已用环，必要时再发中断。客体文件系统和 `head` 决定取哪几个字节。后端从未看到 `plan.md` 这个名字。[第七课｜一笔磁盘请求](/blog/firecracker-block/) · [扩展｜VirtIO 回填多少字节](/blog/firecracker-virtio/)

源码里能找到两处 `add_used`。同步执行完成，沿 [`Executed` 分支](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/worker.rs#L174-L210) 直接归还。异步请求刚提交时，设备还得保留描述符，等 [`process_async_completion_queue`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/worker.rs#L218-L266) 收到完成结果才归还。提前一步发布，驱动就可能在宿主还在写时复用那块内存。发布以后，设备按需通过 [irqfd](https://docs.kernel.org/virt/kvm/api.html#kvm-irqfd) 请求 KVM 注入中断。[扩展｜队列里的内存屏障](/blog/firecracker-barriers/) · [扩展｜io_uring](/blog/firecracker-io-uring/)

### 4.4　网卡和 vsock 为什么也要看这条线程

换一个故障。数据已经到了宿主，客体暂时没有提供接收缓冲区。假如这时立即返回，后面谁会再来试一次？

- **网卡。** TAP 是宿主交给虚拟网卡收发以太网帧的接口。Firecracker 给它注册了边沿触发的可读事件。旧数据还在，未必有第二次新边沿。等驱动补充接收队列，或者限流器补足额度，处理相应事件的函数也会尝试继续收包。[注册 TAP](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/net/event_handler.rs#L20-L55) · [补队列](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/net/device.rs#L847-L881) · [补额度](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/net/device.rs#L901-L918) · [第八课｜一帧包卡在哪儿](/blog/firecracker-net/)
- **vsock。** 宿主的任务流由另一层 epoll 汇总。这里用水平触发。如果一直订阅可读，同一段暂时送不进去的数据会反复叫醒主线程。连接记下 `PendingRx::Rw`，先撤掉对可读的兴趣，等客体补上缓冲区、取走数据后再恢复。[内外两层 epoll](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/unix/muxer.rs#L282-L308) · [连接的订阅条件](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/csm/connection.rs#L430-L463) · [第九课｜任务怎样进出虚机](/blog/firecracker-vsock/)

一个担心再也没人来叫，一个担心被反复叫醒。只要它们共用深蓝色那条线程，漏掉一次重试会卡住这条连接，空转则会挤占其他设备和管理请求的时间。[扩展｜epoll](/blog/firecracker-epoll/) · [扩展｜令牌桶](/blog/firecracker-rate-limiter/)

<div id="pause"></div>

## 5　反过来走一遍，谁有资格说「停好了」

### 5.1　主线程怎样叫停一颗正在跑的 CPU

把时间拨回磁盘还没读完的那一刻。宿主发出 [`PATCH /vm`，要求切换到 `Paused`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/snapshotting/snapshot-support.md#L201-L219)。API 线程发完消息就等回信。先假定主线程有空接手。

只往 vCPU 的通道里塞一封 `Pause`，够吗？假如客体正在做很长的纯计算，vCPU 线程可能一直待在 `KVM_RUN`。通道有了消息，收信的人却没机会读。

[`VcpuHandle::send_event`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vcpu.rs#L644-L658) 先把命令放进通道，再设置 `immediate_exit`，向目标线程发送实时信号。信号可以打断已经在进行的调用，标志位照顾正要进入 `KVM_RUN` 的时刻。线程回到 Rust 后，才从通道里分辨出这次要它做什么。[被打断时清标志](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vcpu.rs#L430-L435) · [取命令并回复](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vcpu.rs#L244-L287) · [KVM 对 immediate_exit 的约定](https://docs.kernel.org/virt/kvm/api.html#the-kvm-run-structure)

主线程[先向所有 vCPU 发命令，再逐一等回执](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vm.rs#L318-L338)。假设第 0 颗很快回信，第 1 颗正在处理一次 MMIO 退出。只要后者还没回复，程序就还没走到 [`instance_info.state = VmState::Paused`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/lib.rs#L539-L552) 那一行。超时走错误分支。

### 5.2　暂停以后，API 线程还需要主线程吗

需要。看看 [`run_microvm` 的循环](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/firecracker/src/api_server_adapter.rs#L69-L97)，把锁和错误处理折叠起来，剩下这几个动作。

```text
Running    跑一轮 event_manager.run() → 取走暂存的管理请求（如果有）
Paused     直接 wait_for_request()  → 取得一条管理请求
                                  ↓
                        交给运行期控制器，回信
```

`Running` 时，设备事件和管理请求都能唤醒主线程。API 的事件回调先把请求暂存起来，等这一轮分发退出，外层用 `request.take()` 取走它。这样控制器处理请求时可以重新拿到可变的 `EventManager`。遇到耗时的设备回调，已经可读的 API 通知也不能把回调执行到一半的主线程抢过来。

`Paused` 时，主线程绕开自己的事件循环，直接阻塞在请求通道上。再看 [`wait_for_request`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/firecracker/src/api_server_adapter.rs#L126-L136)。既然 `recv()` 已经拿到了命令，为什么还要读一次 eventfd？因为发送端仍然给每封信发一份通知。漏读这一次，等恢复轮询时，上一封信留下的通知会让主线程白跑一趟。

暂停后，主线程还能回答状态查询，SSH 里的命令却等不到客体执行。第一课的问题到这里有了答案。再看一眼前面的分支，主线程停掉的是**自己的**事件循环。如果有一块盘也跑着自己的循环呢？

### 5.3　只在磁盘配置里加一个 1

下面两块盘都叫 `data`，使用同一份只读镜像，客体都看到一条队列。在两次独立的开机中，只给第二次的配置多写一行。

```diff
   "drive_id": "data",
+  "num_queues": 1,
   "io_engine": "Sync"
```

如果只读 [`map_or(DEFAULT_BLOCK_NUM_QUEUES, …)`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/device.rs#L543-L556)，很容易得出「没区别」。这里算的是要分配几套队列资源。决定谁来用它们的条件在另一个同名文件里，[`block/device.rs`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/device.rs#L120-L132) 检查的是 `b.config.num_queues.is_some()`。

- 省略字段，激活时把一份 `BlockWorker` 留在 `Inline` 里。图 1 的主线程负责处理它。几块不忙的磁盘可以共用同一条线程。
- 显式填 1，装配时创建 `fc_q0_data`。激活时通过 `resources.into_iter()` 把队列资源移交给这条线程。设备这边留下控制句柄和队列配置副本。工作线程自己跑一个 `EventManager`，能收队列事件、异步完成事件和主线程发来的控制消息。

[创建与命名](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/device.rs#L812-L845) · [所有权移交](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/device.rs#L985-L1026) · [工作线程自己的循环](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/worker.rs#L681-L730) · [两种配置的官方说明](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/block.md#L101-L132)

在图 1 里，把 `data` 这块盘的队列处理从深蓝色框里挪到旁边，补一条专用控制通道。现在，同步读盘可以不占住主线程了。代价是每条配置出来的队列都要有一条宿主线程，即使客体没用到它。它们还共用这块盘的限流器，增加队列也不会让配额按份翻倍。

更麻烦的是快照。主线程就算不再轮询设备，独立的磁盘线程仍有机会把刚读到的数据写进客体内存。

<div id="lab"></div>

### 5.4　做个实验，把七毫秒挪个地方

假定只有一笔读，0 毫秒发给宿主内核，8 毫秒完成。1 毫秒时 API 线程收到暂停请求，宿主一拿到成功回信就请求创建完整快照。两颗 vCPU 都能立即应答，设备已激活，没有别的请求和锁竞争。选择 Async 时，假定提交立即返回。暂时忽略调度、刷盘和写快照文件各自的耗时。

先保持 Sync，只改 `num_queues`。猜猜那 7 毫秒会算在暂停里，还是算在快照里？再把磁盘改回内联，只切换到 Async。

<div class="fc-lab" data-lab="runtime" hidden></div>
<script type="module" src="/static/firecracker/runtime.js"></script>

这里按源码的先后关系演算，时间都是题设。表中只记**这笔在途读**带来的等待。

| 队列配置 | I/O 引擎 | 暂停等多久 | 随后的快照等多久 |
| --- | --- | ---: | ---: |
| 省略 | Sync | 7 ms | 0 ms |
| 写 1 | Sync | 0 ms | 7 ms |
| 省略 | Async | 0 ms | 7 ms |
| 写 1 | Async | 0 ms | 7 ms |

第一行，主线程卡在同步读里，要到第 8 毫秒才有机会处理暂停。第二行，等盘的是独立线程。第三行虽然只有主线程，提交完异步操作，它已经能回来收信。第四行两种手段都用上了。磁盘读完的时刻始终没变。**调度程序如果只计时到暂停成功，和计时到快照可用，会对这次改动得出不同结论。**

还可以拿真实的监控验证第一行的推断。Firecracker 自己就放了两只秒表。[`latencies_us.pause_vm`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/firecracker/src/api_server/mod.rs#L150-L186) 在 API 侧计时，包含等主线程回信的时间。[`latencies_us.vmm_pause_vm`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/rpc_interface.rs#L996-L1009) 从运行期控制器真正开始处理暂停才计时。如果同一次成功请求的前者很大、后者很小，先查主线程此前在做什么。差值还包括请求解析、线程调度和回信，单凭它不能断定磁盘慢。

### 5.5　保存顺序反过来，会丢掉什么

快照会先[检查虚机已暂停](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/lib.rs#L473-L515)。然后，`Vmm::save_state` 在保存 vCPU 和 KVM 状态之前先保存设备。试着把顺序倒过来。

1. 先记下虚拟中断控制器的状态。此刻还没有这笔读的完成中断。
2. 磁盘在准备保存时收回最后一笔异步结果。后端写回客体内存，更新已用环，这次还需要发送中断。
3. 再记下设备和内存。以后从这份快照恢复，数据和已用环都是新的，中断控制器却还停在第一步。等这次中断的驱动可能一直等下去。

这正是 [`save_state` 开头那段注释](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/lib.rs#L593-L625) 解释的顺序。往下再追一层，同样的问题重复出现。MMIO 传输层也记录中断状态，所以[先让设备 `prepare_save()`，才保存传输层](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/device_manager/persist.rs#L325-L365)。

内联磁盘可以直接处理完在途请求。多线程磁盘则要给队列的拥有者发 `ControlMsg::Pause`。工作线程取消数据事件的订阅，等待已经提交的 I/O，处理异步完成队列，带着队列进入 `WorkerState::Paused`，然后回信。此时主线程才能向它取回队列游标。设备写过的队列页，也要在导出内存前补记进脏页位图。[两种保存分支](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/device.rs#L792-L808) · [处理完成队列](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/worker.rs#L297-L320) · [工作线程应答](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/worker.rs#L591-L624) · [读取游标](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/persist.rs#L85-L100) · [提交脏页](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/persist.rs#L153-L181)

所以源码里有两种 `Pause`。一种发给运行客体指令的 vCPU，另一种在保存设备时发给拥有队列的工作线程。[快照文档](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/snapshotting/snapshot-support.md#L222-L227)专门提醒，在途异步 I/O 仍可能改动内存。读到“设备停止轮询”时，还要对照这版代码里独立运行的磁盘线程。[引入这段保存逻辑的提交](https://github.com/firecracker-microvm/firecracker/commit/20f580eb95f7770be96fb30b18d7647286b77af8)

### 5.6　恢复时，谁负责再检查一次队列

看一段能单独读完的上游测试 [`test_kick_while_paused`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/worker.rs#L806-L875)。测试先停住**磁盘工作线程**，再从测试代码往队列里放一个查询磁盘标识的请求。`kick(false)` 之后，已用环的 `idx` 仍是 0。换成 `kick(true)` 再等工作线程应答，`idx` 变成 1。

为什么这个布尔值有用？只有需要恢复时，工作线程才会重新订阅事件，随后主动查一次队列。工作已经躺在那里，不能指望驱动为同一件事再发一遍通知。在原虚机继续运行的路径上，[`resume_vm`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/lib.rs#L526-L537) 会先请求设备检查队列，再让 vCPU 继续执行。向工作线程[发出 `kick(true)`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/device.rs#L1086-L1097) 和[工作线程实际处理完队列](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/worker.rs#L626-L651)之间仍然可能隔着一次调度。

<div id="outside"></div>

## 6　把整个 Firecracker 进程换掉，谁还记得 J7

假如保存完就把原进程关掉，图 1 里的线程和文件描述符都随之消失。恢复时，另一个进程可以[把保存的寄存器状态装回 vCPU](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/builder.rs#L622-L647)，[重建设备和需要的磁盘线程](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/device_manager/persist.rs#L523-L545)，再[启动一批新的 vCPU 线程](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/builder.rs#L688-L703)。客体程序却可能从原来停下的地方接着跑。

要让它读到同一份 `plan.md`，还得找回同一版磁盘。Firecracker 写出机器状态文件和客体内存文件，磁盘由使用者另行管理。用文件私有映射恢复内存，还可能把读取某页的开销推迟到它第一次被访问时。[快照的组成](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/snapshotting/snapshot-support.md#L69-L90) · [第十一课｜谁保存了哪份状态](/blog/firecracker-snapshot/) · [扩展｜写时复制](/blog/firecracker-cow/)

回到没有做快照的那次普通任务。`head` 顺利读完，Agent 交回 `RESULT J7 1 v17 build`。只差最后一封回信，连接断了。即使保存了客体的每一个字节，也分不清下面两件事。

| 客体在等什么 | 宿主实际做到了哪一步 | 重连后该怎么做 |
| --- | --- | --- |
| 等 J7 的确认 | 宿主刚收到消息，还没存好结果就退出了 | 核对任务轮次和输入版本，再尝试提交 |
| 等 J7 的确认 | 宿主已经提交了结果，没来得及回信 | 读出原有记录，补发确认 |

两行的区别只存在于图 1 左上角。况且从快照恢复，旧的 vsock 连接不能接着用。客体的监听套接字还在，可以重新连接。[vsock 的保存行为](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/snapshotting/snapshot-support.md#L55-L67) · [实际保存的连接信息](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/persist.rs#L70-L124)

[第十二课](/blog/firecracker-sandbox/)让调度程序在虚机外保存任务号、轮次、输入版本和结果。迟到的结果和超时重派去更新同一行，只有满足条件的一方能改成功。每轮独立冷启动，回收一台虚机也不会抹掉已经提交的 `build`。这个例子只承诺登记一份有效结果。如果脚本还要对外发布文件，外部写入也得有自己的条件检查。[扩展｜幂等与重试](/blog/firecracker-idempotency/) · [番外｜谁能覆盖工作区的文件](/blog/firecracker-workspace/)

<div id="related"></div>

## 7　相关工作（Related Work）

沿着刚才的 `head` 命令重新看几种系统。每次换掉图里的一部分，看看刚才的推理还有哪些成立。

### 7.1　保留 KVM，换掉实现系统调用的那一层

[Kivity 等人的 KVM 论文](https://www.kernel.org/doc/mirror/ols2007v1.pdf#page=226)（OLS 2007，第 3.1 节）描述了一种分工。Linux 内核提供执行虚机的能力，用户态程序通过文件描述符和 ioctl 创建、控制 VM 和 vCPU。今天的 [KVM API](https://docs.kernel.org/virt/kvm/api.html#general-description) 仍能看见这组对象。光知道一个系统用了 KVM，还不知道谁会接到 `head` 的系统调用。

在 Firecracker 里，客体 Linux 接住 `openat` 和 `read`，能在自己的页缓存里把活干完。换成 gVisor，由 Sentry 实现应用看到的 Linux 系统调用接口。甚至在 [gVisor 的 KVM 平台](https://gvisor.dev/docs/architecture_guide/platforms/#kvm)上，Sentry 也同时承担客体内核与 VMM 的角色，沙箱保留进程模型。遇到文件访问的兼容性问题，两边第一处该查的代码就不同。[gVisor 的隔离设计](https://gvisor.dev/docs/architecture_guide/intro/#how-does-gvisor-provide-isolation)

### 7.2　保留客体 Linux，换掉它看见的机器

Firecracker 团队最初从 crosvm 起步，删去了 USB、GPU 和 9p 文件系统协议等支持。拿掉 9p 后，本文选择把工作区做成块镜像，客体 Linux 负责解释里面的目录。这减轻了 VMM 的文件服务职责。代价也能从例子里看出来，用户修改一个文件，平台得安排好输入版本和发布方式。[Firecracker 论文第 3 节](https://www.usenix.org/system/files/nsdi20-paper-agache.pdf#page=6)

[QEMU 的系统模拟器](https://www.qemu.org/docs/master/system/introduction.html)可组合多种机器、设备和加速器。它的 [x86 `microvm` 机型](https://www.qemu.org/docs/master/system/i386/microvm.html)明确受 Firecracker 启发，也能搭配 KVM 和 virtio-mmio。因此要比较两者，先固定客体内核、设备集合、磁盘后端和启动终点。拿一台带完整 PC 外设的配置来计时，很难说差异有多少来自 VMM 本身。

### 7.3　保留隔离目标，换掉启动时才做的工作

Manco 等人在 [《My VM is Lighter (and Safer) than your Container》（SOSP 2017）](https://flosch.eu/papers/2017-sosp-lightvm.pdf#page=5)里介绍了 LightVM。他们从 Xen 的创建路径下手，改造设备发现，降低对 XenStore 的依赖，还把部分准备工作移到执行之前。论文同时研究了 unikernel 和裁剪的 Tinyx Linux。[实验部分](https://flosch.eu/papers/2017-sosp-lightvm.pdf#page=9)说明，客体里实际带了什么，会直接改变启动成本。

这给本系列留下一道很具体的实验设计题。如果比较冷启动和快照恢复，先约定两边都要读出同一份 `plan.md`，计时到宿主收到正确结果。另记准备镜像或快照的时间。这样，提前做掉的工作、推迟到第一次缺页的工作，都有地方记账。

### 7.4　保留 Firecracker，再加上容器生命周期

[Kata Containers](https://github.com/kata-containers/kata-containers/blob/main/docs/quick-start-guide.md) 的宿主 shim 接收容器管理请求，启动 VMM，再和客体内的 `kata-agent` 协作管理容器。这里的 VMM [可以选用 Firecracker](https://github.com/kata-containers/kata-containers/blob/main/docs/how-to/how-to-use-kata-containers-with-firecracker.md)。Kata 里的 Agent 负责容器生命周期，我们例子里的 Agent 负责读文件和报告 J7。它们甚至可以出现在同一个系统里。

一台 microVM 对应一个 Firecracker 进程，至于一台机器接几次任务，由上层决定。原论文描述的 Lambda 预热槽位可以串行处理同一个函数的多次调用。第十二课选择每轮新建一台，是为了让工作区和回收流程容易检查。[Agache 等，第 4.1.1 节](https://www.usenix.org/system/files/nsdi20-paper-agache.pdf#page=8)

## 8　把图合上，再答一次

面试时我会把题目改成这样。

> 同一个客体，两颗 vCPU，一条磁盘队列。昨天磁盘忙时暂停很慢，今天暂停很快，紧接着做快照却慢了。工程师说他只多填了一个数字。你会先看哪里？

先看 `num_queues` 昨天是不是省略了，今天是不是显式填了 1。对照两次的 I/O 引擎，再看宿主线程列表里有没有多出 `fc_q0_data`。如果两次都是 Sync，且差异确实来自一笔未完成的读，昨天主线程要先读完才能处理暂停，今天则轮到快照去等磁盘线程。最后用两只暂停计时器和同一轮快照的耗时检验推断。

再追问一句。快照也成功了，现在能向用户保证 J7 运行成功吗？

打开调度程序的结果表。只有那里知道，这五个字母有没有作为 J7 的结果存下来。

[回到运行时架构图](#overview) · [从第一课开始](/blog/firecracker/) · [十二课和概念扩展](/blog/firecracker-start/#roadmap)
