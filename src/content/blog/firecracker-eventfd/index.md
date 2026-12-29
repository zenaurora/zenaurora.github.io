---
title: "eventfd｜向 0 号队列写了三次 0，怎么读回一个 3？"
description: "把写入值、事件计数和请求数分开。用十几行 Python 读一次 Linux 的 eventfd，再看 KVM 把哪一步接了过去。"
date: 2026-12-30T01:07:45+08:00
authors:
  - maokaihe
tags:
  - Firecracker
  - Linux
  - VirtIO
  - fully AI
---

<link rel="stylesheet" href="/static/firecracker/reading.css">

<nav class="fc-skip" data-toc-scroll-padding aria-label="Firecracker 概念选读">
  <a href="/blog/firecracker-start/#concepts">概念选读</a>
  <a href="/blog/firecracker-mmio/">第六课</a>
  <a href="#lab">动手试</a>
  <a href="#followup">再问一步</a>
</nav>

客体驱动往同一个寄存器写三次。为方便读，把寄存器写操作简写成这样。

```c
writel(0, notify);
writel(0, notify);
writel(0, notify);
```

宿主上的磁盘线程刚好很忙，等三次写都结束了才读自己的文件描述符。它读到了什么？

- 三个 0
- 一个 0
- 一个 3

这道题还差一个条件。Firecracker 开机时已经请 KVM 留意这个地址，遇到四字节的 0 就给 **0 号队列**发一次通知。三次都匹配，此前没有别的通知，中间也没人来读。

答案是一个 **3**。如果磁盘还有一条注册好的 **1 号队列**，把上面三个 0 全部改成 1，去读那条队列的计数器，也会得到 3。

## 暂时把虚机搬走

先在 Linux 上借一个文件描述符。给它写一个 2，再写一个 1。下面这段用 Python 3.10 以上的 [`os.eventfd`](https://docs.python.org/3/library/os.html#os.eventfd)，无需打开 `/dev/kvm`。

```python
import os

def drain(mode):
    fd = os.eventfd(0, os.EFD_NONBLOCK | mode)
    try:
        os.eventfd_write(fd, 2)
        os.eventfd_write(fd, 1)
        values = []
        while True:
            try:
                values.append(os.eventfd_read(fd))
            except BlockingIOError:
                return values
    finally:
        os.close(fd)

print(drain(0))
print(drain(os.EFD_SEMAPHORE))
```

先别猜第二行。第一行要是管道，写进来的两个数还可以按当时的字节格式拆回来。这里内核只替我们保留一个 64 位计数器。写 2 加二，写 1 加一，第一次读取走总数并清零。再试一次，非阻塞读取报 `EAGAIN`，Python 把它交给 `except`。

第二行只加了一个标志。计数器非零时，每次读返回 1，随后减一。两次运行的预期输出就差在这里。[Linux 的两种读取约定](https://man7.org/linux/man-pages/man2/eventfd.2.html)

```text
[3]
[1, 1, 1]
```

在 [Firecracker 创建队列资源的地方](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/device.rs#L538-L556)，搜 `EventFd::new`。传入的是 `libc::EFD_NONBLOCK`，没有 `EFD_SEMAPHORE`。所以我们要看第一行。

## 客体明明写的是零，谁加的一？

把程序里的两次 `eventfd_write` 擦掉，换回客体。现在有两种「写」，中间隔着一张登记表。

| 写发生在哪里 | 写进去的数 | 这个数用来干什么 |
| --- | --- | --- |
| 客体写设备寄存器 | 0 | 找匹配的登记项，选队列 0 |
| KVM 通知选中的 eventfd | 每次加 1 | 让等在宿主的线程有机会继续工作 |

[登记的循环](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/device_manager/mmio.rs#L215-L227)每走一遍，寄存器地址没变，`i` 和 `queue_evt` 一起换。再读 [Linux 的 ioeventfd 写路径](https://github.com/torvalds/linux/blob/v6.18/virt/kvm/eventfd.c#L758-L814)，先判断匹配，过了这关才调用 `eventfd_signal`。就算匹配的是 7 号队列，也只给它的计数器加一。[KVM_IOEVENTFD 文档](https://docs.kernel.org/virt/kvm/api.html#kvm-ioeventfd)

现在看[接收方](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/worker.rs#L112-L138)。假如后端要根据次数干活，这里应该能找到一个循环三次的 `for`。实际先碰上了这行。

```rust
if let Err(err) = self.resources.queue_evt.read() {
```

作者只取错误。成功时刚才算了半天的那个 3，被扔掉了。

<div id="lab"></div>

## 丢掉这个数，会少做几笔读盘吗？

取一条空队列。驱动准备了六笔合法的小请求，每发布一批就写一次通知寄存器。直到最后一批发布完，设备才来处理。假设没有限流、队列空间足够，所有请求都能取走。

先固定每批两笔，只改一次读取能拿走多少计数。再把六笔打成一批，看看哪些数仍是 6。

<div class="fc-lab" data-lab="eventfd" hidden></div>
<noscript>每批两笔，共通知三次。普通模式一次读回 3，信号量模式三次各读 1。把六笔合成一批，两种模式都只读一次。无论如何分批都有六笔请求。</noscript>
<script type="module" src="/static/firecracker/systems.js"></script>

练习里把计数器一直读到空，方便比较两种模式。Firecracker 的普通模式处理器读一次就去看可用环。驱动把请求留在那里，后端按自己的 `next_avail` 往前走。哪怕读到的计数是 1，它也能[接连取出六笔](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/worker.rs#L128-L151)。

这里还有个挺好用的排错办法。在同一段时间里，分别数 `queue_event_count` 和完成的读请求。前者在[处理器刚进门](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/worker.rs#L113-L125)就增加。读失败、被限流，甚至到了才发现无事可做，都已经算过这一次了。后者要等到[读满预期字节](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/request.rs#L152-L166)才能增加。

<div id="followup"></div>

## 再问一步，队列里还剩五笔，谁来叫醒我？

如果我把那个 `while` 改成 `if`，每次只做一笔，想给别的设备多留一点时间。六笔合在一批，之后驱动一直等结果。会怎样？

<details>
<summary>先把计数器的剩余值写下来</summary>

读完是 0。请求还剩五笔，普通 eventfd 却已经不再可读。假设没有别的唤醒来源，剩下五笔可以一直等下去。想限制单次工作量，可以把仍有积压的队列放回自己的待办列表，下一轮先处理待办，再决定能否睡眠。

换成信号量模式也救不了这一批。驱动一共只加过一次。

</details>

还有个更窄的时间窗口。设备刚看见空队列，正打算睡，驱动在这时候塞进一笔，恰好以为设备还在忙。[顺着两行内存屏障看这笔请求会不会被落下。](/blog/firecracker-barriers/)
