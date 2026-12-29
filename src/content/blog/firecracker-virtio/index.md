---
title: "VirtIO｜读了 4096 字节，为什么完成记录里写着 4097？"
description: "顺着一次虚拟磁盘请求，看看驱动如何把内存交给设备，为什么读盘时要标记“可写”，以及那多出来的一个字节去了哪里。"
date: 2026-12-29
authors:
  - maokaihe
tags:
  - Firecracker
  - Linux
  - VirtIO
  - fully AI
---

<link rel="stylesheet" href="/static/firecracker/reading.css">

<nav class="fc-skip" data-toc-scroll-padding aria-label="Firecracker 系列">
  <a href="/blog/firecracker/">第一课</a>
  <a href="/blog/firecracker-vfs/">Linux VFS</a>
  <a href="/blog/firecracker-kvm/">KVM</a>
  <a href="#lab">动手试</a>
</nav>

Firecracker 有个叫 [test_end_of_region](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/device.rs#L1775-L1807) 的测试。它给一次磁盘读取准备了 `0x1000` 字节的缓冲区，也就是 4096 字节。模拟设备完成以后，测试检查了三件事。

- 完成的请求有 1 个。
- 完成的是从 0 号描述符开始的那个请求。
- 完成记录的长度等于缓冲区长度**加一**。

如果程序给了你一块正好 4096 字节的内存，你往里面写 4097 字节，那可就糟了。这个测试偏偏要看到多出来的那个 1 才算通过。

我们先把一条磁盘请求拆开放在桌上。数完它占了几块内存，再来看这个加法。

## 一块磁盘，两边各写一半

在[第一课](/blog/firecracker/)的客体里，我们运行过这样一条命令。

```sh
head -n 1 /work/plan.md
```

假设客体 Linux 已经找到了文件，第一行所在的数据页却还没读进来。为了看清一次往返，先忽略预读和请求合并，假设这次要从虚拟磁盘的第 2048 号扇区起读 4 KiB。

客体里负责跟这块磁盘打交道的是 **virtio-blk 驱动**。宿主上负责提供这块磁盘的是 **Firecracker 的块设备后端**。两边知道自己要配合虚拟化环境工作，约好怎么描述请求、把结果放回哪里、在什么时机通知对方。这一类约定叫 **VirtIO**。

同一套队列机制也能用来收发网络包。磁盘需要描述扇区，网卡关心的是包。设备的工作各有不同，交接缓冲区的办法却能共用。[Linux 的 VirtIO 说明](https://docs.kernel.org/driver-api/virtio/virtio.html)

现在回到文件名。客体里的 [VFS 和 ext4](/blog/firecracker-vfs/) 已经把「读这个文件」变成了对块设备的请求。后端需要知道镜像上的位置、字节数和目的地。即使把文件名换成 `todo.md`，只要读的是同一段磁盘数据，后端就能照旧处理。

## 读磁盘，为什么要给设备写权限？

从驱动的角度看，这次操作叫**读盘**。从设备的角度看，它得把读出来的数据**写进客体内存**。同一个动作，两句话里「读写」的对象变了。

先看这个例子里的三块内存。它们都在客体里。编号是描述符表里的位置，右栏的动作一律站在设备这边看。

| 描述符指向哪里 | 设备做什么 |
| --- | --- |
| **0 号，请求头，16 字节** | 读出操作类型、保留字段和起始扇区。这里是 `IN`，起点为 2048 |
| **1 号，数据缓冲区，4096 字节** | 把从磁盘读到的数据写入这块内存 |
| **2 号，状态，1 字节** | 单独写入结果。成功时写入 `VIRTIO_BLK_S_OK`，值为 0 |

**描述符**记录一段内存的地址、长度、访问方向，还可以指向下一项。这里用最简单的一条链，0 指向 1，1 指向 2。数据区的描述符设置了 `VIRTQ_DESC_F_WRITE`，意思是设备可以写这块内存。这个标记和虚拟磁盘本身是否只读是两回事。[块设备请求格式](https://docs.oasis-open.org/virtio/virtio/v1.2/virtio-v1.2.html#x1-2740002) · [Firecracker 如何检查方向](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/request.rs#L292-L356)

到这里可以回去重读开头。4096 个数据字节写到了 1 号描述符指向的地方。最后那个状态字节写到了 **2 号**描述符指向的地方。两块地方可以隔得很远。

## 一条队列，为什么要画两个环？

先约定本文跟踪的是 **split virtqueue**，也就是分离式队列。它用一张描述符表和两个环来管理请求。VirtIO 也定义了另一种紧凑布局，下面的两个环专指这里选的这一种。[VirtIO 1.2 第 2.7 节](https://docs.oasis-open.org/virtio/virtio/v1.2/virtio-v1.2.html#x1-350007)

想象你正在查看一条初始为空的队列。运行一次之后，内存里留下了这三行记录。

```text
desc          0 → 1 → 2
avail[0]      0
used[0]       id = 0, len = 4097
```

**提交时，驱动写 available ring。** 它先准备好缓冲区和描述符，再往可用环的第 0 个槽位放入链头编号 0，最后更新可用索引。后端看到有新请求，就能沿着编号找到整条链。[Firecracker 取出链头的代码](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/queue.rs#L526-L542)

**处理时，设备访问缓冲区。** Firecracker 从请求头取出扇区号。virtio-blk 请求里的扇区号以 512 字节为单位。这个例子用普通原始镜像，所以读取起点是 `2048 × 512 = 1,048,576` 字节，正好 1 MiB。同步后端拿着这个偏移和客体给出的内存范围，把数据读进去。[镜像偏移和请求方向](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/request.rs#L420-L454) · [同步读取](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/io/sync_io.rs#L169-L189)

**完成时，设备写 used ring。** 它先写好结果和状态，然后在已用环里留下链头编号和写回长度，发布完成进度。驱动看到完成记录，才知道哪些缓冲区可以取回和复用。一边提交，一边归还。两个环让双方各自发布自己的进度。[已用环的定义](https://docs.oasis-open.org/virtio/virtio/v1.2/virtio-v1.2.html#x1-540008) · [Firecracker 写入完成项](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/queue.rs#L550-L574)

上面的两个 0 恰好相同，很容易看串。方括号里的 0 是环上的位置，`id = 0` 指的是这条链从哪个描述符开始。假设描述符表足够大，第一条请求也完全可以从 7 号开始。

<details>
<summary>要是改用 7 → 8 → 9，第一条完成记录会怎样？</summary>

还是写在 `used[0]`，里面是 `id = 7, len = 4097`。可用环第一项也相应变成 `avail[0] = 7`。环走到末尾会绕回去复用槽位，链头编号由驱动另外挑选。

</details>

## 现在把「读」改成「写」

仍然传 4096 字节，仍然用三个描述符。客体这次要把一页数据写进磁盘。你觉得完成记录的长度会是多少？

<details>
<summary>先在心里数一遍设备写回的字节</summary>

成功时是 **1**。设备要从客体内存读出请求头和那 4096 字节数据，把数据交给宿主文件，最后只往客体的状态区写回 1 字节。数据区的 `WRITE` 标记也跟着消失了。

在这条 Firecracker 路径上，`used.len` 统计设备写到这一组缓冲区里的字节数。描述符表、环上的记账信息和设备从客体读走的字节都不计入。[从读写方向计算长度](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/request.rs#L77-L88) · [加上状态字节](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/request.rs#L134-L171)

</details>

<div id="lab"></div>

## 动手试，把一次读盘反过来

每次都从第 2048 号扇区开始，假设请求合法且完整成功。切换读写方向时，盯住**数据区的箭头**。再把请求缩到 512 字节，看看哪一项保持不变。

<div class="fc-lab" data-lab="virtio" hidden></div>
<noscript>读 4096 或 512 字节时，设备把数据和状态写回客体，完成长度分别为 4097 或 513。写同样大小的数据时，设备只写回状态，两次完成长度都是 1。</noscript>
<script type="module" src="/static/firecracker/concepts.js"></script>

有两个现成的测试可以核对。[4 KiB 读取](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/device.rs#L1775-L1807)检查数据长度加一，[512 字节写入](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/device.rs#L1895-L1914)检查长度为一。这里比较的是成功请求。遇到短读或错误，还要看状态码和实际完成情况。

## 队列已经在内存里，为什么还要通知？

现在把后端想成一个正在等事件的线程。驱动改好了内存，正在睡眠的线程怎么知道？

在 Firecracker 使用 MMIO 传输的一条常见路径里，驱动按需写一次通知寄存器。KVM 对匹配的写入触发已注册的 `eventfd`。它是一个能让宿主线程等待通知的文件描述符。VMM 可以用 `epoll` 同时等好几个这样的事件源。等到了，后端再去查看可用环。[注册通知](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/device_manager/mmio.rs#L215-L227) · [eventfd 的 Linux 手册](https://man7.org/linux/man-pages/man2/eventfd.2.html)

打开[块设备后端的这段代码](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/worker.rs#L113-L200)，只看两个动词。开头读一次通知，往下却是一个 **while** 循环，能接连取出多个请求。处理结束后，设备也会判断是否需要发出虚拟中断。这就是为什么**通知次数、请求数和中断次数可以互不相等**。

还记得那条 `head` 命令吗？终端上可能只出现了三个字母。应用关心第一行，块设备处理了 4096 字节，完成记录写着 4097。三个数都对，因为它们数的是三个不同的东西。

[回到第一课的读盘演示](/blog/firecracker/#walkthrough) · [VFS 怎样找文件](/blog/firecracker-vfs/) · [KVM 怎样交接控制权](/blog/firecracker-kvm/)
