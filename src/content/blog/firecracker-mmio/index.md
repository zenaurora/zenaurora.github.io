---
title: "Firecracker 第六课｜同一个设备，为什么读寄存器要回 Rust，通知队列却不用？"
description: "跟着客体 Linux 的两行驱动代码，穿过 Firecracker 的 MMIO 总线、KVM 的 ioeventfd 和设备事件循环。最后拿一次真实改动检验，通知丢了，请求还在吗？"
date: 2026-12-29T23:33:00+08:00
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
  <a href="/blog/firecracker-vcpu/">第五课</a>
  <a href="#lab">试路径</a>
  <a href="#map">模块图</a>
  <a href="#history">读提交</a>
  <a href="#quiz">自测</a>
  <a href="/blog/firecracker-block/">第七课</a>
</nav>

假设你想给 Firecracker 加个计数器，看看客体往虚拟磁盘发了多少次队列通知。

[第五课](/blog/firecracker-vcpu/)刚读过 `handle_kvm_exit`。里面恰好有个 [MmioWrite 分支](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vcpu.rs#L470-L479)，连现成的写入计数器都有。只要再挑出磁盘地址，似乎就能交差了。

把这个想法记在纸上。待会儿会发现，磁盘一直在忙，这个位置却可能一次目标通知都没数到。

这次看 [Firecracker 4c4355622](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/README.md)，继续用 Linux/KVM 和 x86_64，选 **VirtIO MMIO** 传输方式，一块由 Firecracker 自己处理的单队列磁盘。先让它用事件循环内的 `Inline` 模式，设备工作线程和 PCI 留到需要比较时再看。

## 读两行客体代码

先去虚机里面看。客体 Linux 在发现设备时要确认它认得这套寄存器布局。后来，磁盘驱动往队列里放了请求，又要告诉设备这里有活了。

这两件事在 [Linux 的 virtio_mmio.c](https://github.com/torvalds/linux/blob/v6.18/drivers/virtio/virtio_mmio.c#L593-L599) 里各有一处很短的代码。把寄存器常量换成偏移量，把基址简写成 `base`，读起来就是这样。

```c
magic = readl(base + 0x00);
writel(0, base + 0x50);
```

第一行读 32 位，期待一串用来识别 VirtIO 的固定数字，叫魔数。第二行写 32 位，写入值 0 表示要通知第 0 条队列。两行之间可能隔着很久。第二行只在驱动决定需要通知设备时才会执行。[客体的 vm_notify](https://github.com/torvalds/linux/blob/v6.18/drivers/virtio/virtio_mmio.c#L264-L272) · [VirtIO 1.2 规范第 4.2 节](https://docs.oasis-open.org/virtio/virtio/v1.2/virtio-v1.2.html)

这里采用没有协商 `VIRTIO_F_NOTIFICATION_DATA` 的普通通知格式。有了这个条件，写进去的就是队列编号。注意它连要读的扇区号都没带。

[第四课](/blog/firecracker-memory/#map)里我们一直在区分地址。驱动里的 `base` 是客体内核用来访问设备的映射地址。为了跟宿主对照，下面把它对应的**客体物理地址**记为 D。于是两次访问落在 D 和 D 加 `0x50`。

<div id="lab"></div>

## 同一颗 vCPU，试三次访问

先加一条对照。驱动会把请求信息写进客体 RAM。假设那一页的转换已经建立，设备也已激活，通知匹配规则已经登记，期间没有无关中断。每次只问一个问题，单是这次访问，需要让 vCPU 线程从 `KVM_RUN` 回到 Firecracker 用户态吗？

<div class="fc-lab" data-lab="mmio" hidden></div>
<noscript>写普通 RAM 可以直接完成。读设备魔数需要 vCPU 线程返回用户态，回答 0x74726976。向通知寄存器写 32 位的队列号 0 时，KVM 可以直接通知对应的 eventfd。</noscript>
<script type="module" src="/static/firecracker/course.js"></script>

网页只演示路由。第三项里，设备端的 Rust 代码仍然要处理请求。省下来的是一次**要求 vCPU 线程回来转交通知**的往返。处理器仍可能离开客体执行环境，先到宿主内核处理这次写入。

<div id="map"></div>

## 开机时，同一块磁盘要向谁登记？

打开 [device_manager/mod.rs](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/device_manager/mod.rs#L297-L320)。同一个设备对象可以交给 MMIO 或 PCI 两种传输实现。沿 MMIO 这一支往下，Firecracker 给它包上 [MmioTransport](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/device_manager/mmio.rs#L165-L171)。磁盘负责读写块，传输层帮它跟驱动说好寄存器各自的含义。

[资源分配器](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/device_manager/mmio.rs#L174-L196) 在 32 位 MMIO 预留区找出一段空位，长度是 [0x1000 字节](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/device_manager/mmio.rs#L66)。在 x86_64 上，Firecracker 会[把设备资源写进启动参数和 ACPI 描述](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/device_manager/mmio.rs#L275-L295)。这解释了驱动怎么知道去哪里找它。实际分到的 D 随布局而定，不能把预留区的第一个地址当成磁盘地址。

接着看 [register_mmio_virtio](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/device_manager/mmio.rs#L199-L243)。同一小段函数里，作者把几种不同的查找方式都接好了。

<figure class="fc-source-map">
  <div class="fc-common">
    <a href="https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/device_manager/mmio.rs#L199-L243">register_mmio_virtio</a>
    <span>同一块磁盘的两种访问</span>
  </div>
  <div class="fc-query">
    <span aria-hidden="true">↙</span>
    <span>读 D 处的魔数</span>
    <small>KVM_EXIT_MMIO</small>
    <span aria-hidden="true">↓</span>
    <a href="https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/bus.rs#L248-L253">Bus::read</a>
    <span>按地址找设备</span>
    <span aria-hidden="true">↓</span>
    <a href="https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/transport/mmio.rs#L243-L251">MmioTransport</a>
    <span>填入四个字节</span>
  </div>
  <div class="fc-load">
    <span aria-hidden="true">↘</span>
    <span>写 D + 0x50</span>
    <small>KVM_IOEVENTFD</small>
    <span aria-hidden="true">↓</span>
    <a href="https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/device_manager/mmio.rs#L215-L225">queue_event(0)</a>
    <span>eventfd 可读</span>
    <span aria-hidden="true">↓</span>
    <a href="https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/event_handler.rs#L95-L102">EventManager</a>
    <span>请磁盘检查队列</span>
  </div>
  <figcaption>左边跟着正在执行客体指令的线程走。右边的匹配由宿主 KVM 完成，处理队列则交给另一个执行上下文。</figcaption>
</figure>

我们从图的两头各走一遍。先走左边，把第五课留空的总线补上。

### 读魔数，谁负责填那四个字节？

KVM 把读请求交回给当前 vCPU 线程。[handle_kvm_exit](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vcpu.rs#L459-L469) 把准备好的缓冲区传给 `mmio_bus.read(addr, data)`。这颗 vCPU 在[启动线程之前](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vm.rs#L299-L311)已经拿到同一条总线的共享引用。

总线查的是一段范围。它要知道数据从哪个地址开始，还得知道要读几个字节。找到设备后，它用 `addr - base` 算出设备内偏移，带着基址、偏移和缓冲区调用设备的 `read`。[查找与换算](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/bus.rs#L184-L216) · [交给设备](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/bus.rs#L248-L253)

这和第四课找 RAM 的算法很像。不同之处在于，RAM 查完落到一段内存，设备查完得到的是**一个可以调用的方法**。给磁盘换个基址，只要映射和登记跟着更新，魔数寄存器仍在偏移 0。

[传输层](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/transport/mmio.rs#L243-L254)看到偏移 0 和长度 4，就取出常量 [0x74726976](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/transport/mmio.rs#L32-L33)，按[小端顺序填入缓冲区](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/transport/mmio.rs#L287-L297)。试着把这四个字节按地址从低到高写出来。

```text
76 69 72 74
 v  i  r  t
```

光是确认「这是一个 VirtIO 设备」，连磁盘文件都不用读。真要问「这是哪类设备」，驱动会再读偏移 `0x08`，传输层才去问设备类型。和第五课一样，前面填好的答复还得等下一次进入 KVM，才会反映在客体执行结果里。

<details>
<summary>用两个小测试区分总线的职责和传输层的职责</summary>

[bus_read_write](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/bus.rs#L525-L543) 把一个假设备放在 `0x10` 到 `0x1f`。从 `0x1c` 读四字节成功，从 `0x1d` 开始就失败。后者的最后一个字节已经越界。[提交 753888ccb](https://github.com/firecracker-microvm/firecracker/commit/753888ccb11beb568cb0f7c8e404a4b92a3fdbc7) 把整段范围的检查放在总线里，省得每个设备重复做。

如果读五个字节，整个范围仍在设备里面呢？[test_bus_device_read](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/transport/mmio.rs#L685-L718) 直接调用传输层。它先给一个五字节缓冲区，检查前四字节保持原样，再缩回四个字节，正好读到了魔数。总线能判断归谁管。寄存器要求什么访问宽度，要由认识它的传输层判断。

</details>

### 通知队列，为什么搜不到处理 0x50 的写分支？

在 `transport/mmio.rs` 里搜 `0x50`，可能会怀疑自己找错了文件。顺着常量 [NOTIFY_REG_OFFSET](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/mod.rs#L51-L53) 找，才会回到[开机时登记设备的地方](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/device_manager/mmio.rs#L215-L225)。

把那段循环里队列编号为 0 的一轮单独拿出来，换成短变量名。

```rust
vm.fd().register_ioevent(
    queue_evt,
    &io_addr,
    0u32,
)?;
```

`io_addr` 指向 D 加 `0x50`。`queue_evt` 是队列 0 的 `eventfd`，Linux 提供的一种文件描述符，背后是内核维护的计数器。有人增加计数，等着读它的程序就有事做了。[eventfd(2)](https://man7.org/linux/man-pages/man2/eventfd.2.html)

如果只能选一处追到底，我会选最后那个不起眼的 `u32`。打开 [register_ioevent 的泛型实现](https://github.com/rust-vmm/rust-vmm/blob/100cf08527aeba423cd83da4104360d032da387c/kvm/kvm-ioctls/src/ioctls/vm.rs#L816-L844)，传进去的类型占几个字节，登记时的 `len` 就填几。这里会登记一条这样的规则。

> 向 D 加 `0x50` 写四字节，写入值恰好为 0 时，通知队列 0 的 eventfd。

要是把 `0u32` 改成 `0u64`，数值还是零，登记宽度却变成了八字节。客体照旧写四字节，就匹配不上这条规则。给第二条队列登记时，反过来只要换值和对应的 eventfd，地址仍可以相同。[KVM_IOEVENTFD 接口](https://docs.kernel.org/virt/kvm/api.html#kvm-ioeventfd) · [Linux 实际匹配的代码](https://github.com/torvalds/linux/blob/v6.18/virt/kvm/eventfd.c#L758-L814)

这条规则在宿主内核里就能处理。它已经知道要通知谁，写操作也不需要 Rust 当场算出四字节的答案。于是，客体的这次写可以完成，设备随后再工作。

### 数通知，还是数请求？

回到开头的计数器。把它从 `MmioWrite` 挪到设备端，能不能数准请求？

[磁盘事件处理器](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/event_handler.rs#L17-L26) 在运行期关注队列 0 的 eventfd。就绪后，[事件分派](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/event_handler.rs#L95-L102)找到 `process_queue_event()`，再把活交给[内联的 BlockWorker](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/device.rs#L686-L694)。

[worker.rs 第 113 行](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/worker.rs#L113-L141)开始，作者先读一次 eventfd。假设设备就绪、没被限流，接下来处理队列。看看循环到底拿什么当条件。

```rust
while let Some(head) = queue
    .pop_or_enable_notification()?
{
    // 解析这条描述符链
}
```

假设队列里已经排了三份普通请求，设备只收到一次通知。它可以连续取出三条描述符链。反过来，等它被叫醒时，队列也可能已经空了。处理函数被调用的次数、从队列取出请求的次数、最后成功完成的次数，都可以不同。

所以我会先改掉监控图的标题。关心「队列被唤醒几次」，在事件处理处观察。关心「磁盘完成几份请求」，就要等结果写回完成队列，并且考虑错误状态。至于客体驱动究竟执行过几次通知写，最直接的观察点在驱动的 `vm_notify`。换了问题，计数的位置也跟着换。

<div id="history"></div>

## 一次真实改动，设备刚准备好就自己通知自己

现在有个看起来很浪费的动作。设备激活成功后，[MmioTransport 又主动通知了一遍队列](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/transport/mmio.rs#L209-L231)。刚说了通知由客体来发，为什么设备自己还要补一次？

[0899ee515 的提交说明](https://github.com/firecracker-microvm/firecracker/commit/0899ee51538e2b486e8cb24f3c71ed5dc92518c8)写出了一段很窄的时间差。拿张纸，把客体驱动和设备端分两列，试着插入下面四件事。

1. 客体设置 `DRIVER_OK`，表明驱动已准备就绪。Firecracker 正在激活设备。
2. 客体把缓冲区交给队列，立刻通知设备。
3. 如果通知被一个还没进入激活状态的处理器当作多余事件读掉，eventfd 计数可能已经回到零，交给队列的缓冲区却还在。
4. 设备终于激活成功。客体一直等结果，如果它不再提交下一份工作，谁来提醒设备看一眼队列？

现在看[未激活时清理通知的分支](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/event_handler.rs#L103-L114)，再看[补通知的具体做法](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/device.rs#L277-L300)。激活完成时，把每条队列的 eventfd 加一就行。即使此前没有请求，处理器检查完空队列也可以回来。它没有凭空制造一份读盘任务。

<details>
<summary>上游测试里，提前发出的通知为什么有时还在？</summary>

[test_event_handler](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/event_handler.rs#L160-L221) 有意先写队列事件再激活。第一次等事件，得到 0。这时设备只订阅了激活事件，队列通知还在等待读取。激活以后再处理，完成队列的索引变成了 1。

分别画一下「还没人监听」和「有人已经把计数读走」的时间线。这个测试覆盖了前一种。提交里讨论的是后一种可能。读测试的时候，这个区别比看到最后一个断言通过更有用。

</details>

<div id="quiz"></div>

## 把这个设计借给自己的任务队列

假设你在写一个 Agent 调度器。数据库里已经有三份待执行任务，工作进程刚启动。它收到两次「有新任务」的通知，接下来应该领几份？

<details>
<summary>试着让任务数和通知数脱钩</summary>

如果工作进程还有容量，就从待执行队列里逐份认领，直到没有可领的工作或容量已满。通知只负责叫它去看。进程刚进入可工作状态时主动查一次，还能捡到启动期间留下的任务。

多个进程一起抢任务，还要由存储层保证同一份任务不会被同时领走。运行期间通知也可能丢失的系统，需要另外设计补查或可靠投递机制。Firecracker 的激活补通知只解决刚才那段时间差。

</details>

**再做一次源码练习。** 同一个通知偏移量，读和写会走同一条路吗？下面三次搜索，分别找到偏移定义、注册动作和处理队列的循环。

```sh
cd ~/firecracker
git grep -n NOTIFY_REG_OFFSET \
  4c4355622 -- src/vmm/src
git grep -n register_ioevent \
  4c4355622 -- \
  src/vmm/src/device_manager/mmio.rs
git grep -n pop_or_enable_notification \
  4c4355622 -- \
  src/vmm/src/devices/virtio/block
```

<details>
<summary>核对思路</summary>

`KVM_IOEVENTFD` 这条规则匹配写入。去读通知偏移时，不能指望它通知队列。就算两个操作的客体物理地址相同，读写方向、宽度和数据依然影响怎么分派。换成 [VirtIO PCI](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/transport/pci/device.rs#L727-L742)，还会看到另一种不按数据值匹配的登记方式。

</details>

第七课沿着刚才那个 `head` 往下走。队列里只有描述符，磁盘文件在宿主上，发起请求的程序却在客体里等着读出数据。[一次读盘怎样走完来回？](/blog/firecracker-block/)

[回看两条路径](#map) · [复习 VirtIO 队列](/blog/firecracker-virtio/) · [系列课程表](/blog/firecracker-start/#roadmap)
