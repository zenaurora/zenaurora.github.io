---
title: "Firecracker 第七课｜磁盘读完了，客体为什么还在等？"
description: "跟着一条 4 KiB 读请求穿过两套队列。看看 Firecracker 怎样把异步结果还给正确的客体缓冲区，队列满了谁负责重试，以及 BlockWorker 究竟跑在哪条线程上。"
date: 2026-12-29T23:34:00+08:00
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
  <a href="/blog/firecracker-mmio/">第六课</a>
  <a href="#map">两套队列</a>
  <a href="#wrap">算环回绕</a>
  <a href="#lab">试一次</a>
  <a href="#history">读提交</a>
  <a href="#quiz">自测</a>
  <a href="/blog/firecracker-net/">第八课</a>
</nav>

把[第一课](/blog/firecracker/)的 Agent 再叫回来。它要读 `/work/plan.md` 的第一行。我们让它等一等，在宿主上给 Firecracker 打一个断点。

停在哪儿呢？挑 [worker.rs 第 234 行](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/worker.rs#L226-L248)。假设此时从宿主内核拿到的读盘结果是 `Ok(4096)`，数据也已经出现在客体内存里。

假设只让 Firecracker 处理磁盘的那条线程停在断点上，让虚拟 CPU 继续跑。客体里的程序能用上刚读到的这 4096 字节吗？

**还得等。** 磁盘没有更多字节要读了。剩下的工作全和队列有关。Firecracker 得弄清楚「这是谁的缓冲区」，还得告诉客体「现在轮到你用它了」。

今天沿着这两个问题看 [Firecracker 4c4355622](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/README.md)。选一个普通的 raw 磁盘镜像，省略 `num_queues`，先用 `Async` 引擎讲这次等待，再切回默认的 `Sync` 作比较。这个版本把 Async 列为开发预览。[磁盘配置说明](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/block.md#L91-L116)

## 取出一条请求，先给三个数字起名字

假设文件数据没命中客体页缓存，文件系统已经找到要读的块。实际读一行可能引起元数据读取、预读，也可能根本不触发 I/O。这里挑出其中一条读请求，单独跟到底。

第六课为了算地址，把队列长度选成了 8。这次把它调到 16，否则连下面的 8 号描述符都放不下。沿用 [VirtIO 选读](/blog/firecracker-virtio/)的例子，驱动在客体里准备好三个描述符，从 **7 号**起。7 号指向读请求头，8 号指向可写的 4096 字节数据区，9 号指向一个可写的状态字节。驱动把链头 7 放入可用环，按需通知设备。

| 这次要记住的数 | 它回答的问题 |
| --- | --- |
| 链头 7 | 这是这条虚拟队列上的哪一个请求？ |
| 扇区 2048 | 从镜像的哪个位置读？每扇区 512 字节，起点正好是 1 MiB |
| 长度 4096 | 顺着镜像往后读多少字节？这里跨了 8 个扇区 |

读到这儿，已经找不到 `plan.md` 这个名字了。以后换个文件系统，只要它发来相同的块请求，下面的处理过程就一样。

[第六课](/blog/firecracker-mmio/)里，客体给队列发了一次通知。现在换到接通知的一端。块设备的 [event_handler.rs](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/event_handler.rs#L95-L102) 把队列事件交给 [VirtioBlock](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/device.rs#L686-L694)。在这套配置下，下一站是 `BlockWorker::process_queue_event`。

这里有个很实用的阅读顺序。先看 [worker.rs 第 113–140 行](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/worker.rs#L113-L140)，找到读一次事件、循环取链头的两行。再点进 [Request::parse](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/request.rs#L268-L358)，看 Rust 在哪里把通用的描述符链翻译成磁盘操作。

比如，`Queue` 知道下一条链从 7 号开始，却没有足够的信息判断磁盘能不能读第 2048 扇区。`Request::parse` 多拿了一个参数 `num_disk_sectors`，于是能检查长度是不是 512 的倍数，结尾有没有跑出磁盘，还能检查数据区、状态区的写入方向。下一课的网卡也会用同一个 `Queue`，它不需要知道扇区是什么。

### 7 号请求一定排在第 7 格吗？

把第六课那张地址表抄过来。假设设备的 `next_avail = 31`，驱动刚把 `avail.idx` 从 31 推到了 32。先只看 [Queue::len](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/queue.rs#L454-L457)，两数相减，恰好有一条新链。现在可以给调试器三个地址，沿着内存自己找出这条请求。

| 地址 | 到这里找什么 |
| --- | --- |
| `0x100101022` | 可用环前四字节是 `flags` 和 `idx`。跳过它们，再加 `(31 % 16) × 2`，来到第 15 格。读出一个 `u16`，值是 7 |
| `0x100100070` | 描述符表从 `0x100100000` 开始。每项 16 字节，第 7 项在表头加 `0x70` 的地方。读出 `addr`、`len`、`flags` 和 `next` |
| 7 号描述符里的 `addr` | 这是驱动另选的客体物理地址。到这里才读到请求头，里面有扇区号 2048 |

对应的两行代码藏在 [pop_unchecked](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/queue.rs#L526-L542) 末尾。先从可用环读 `desc_index`，再拿它去描述符表构造一条链。`Option::inspect` 里的自增只在构造出 `Some` 时执行。后面的 8 和 9 由各自前一项的 [`next` 字段](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/queue.rs#L60-L68) 指定，换成 3 和 5 一样可以工作。

再把磁盘容量改成 2056 个扇区。[解析器](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/request.rs#L322-L337)算出 `2048 + (4096 >> 9) = 2056`，比较用的是 `>`。最后一个读到的扇区明明是 2055，为什么拿 2056 比？因为算出来的是读完以后的第一个位置，恰好允许等于容量。到了[实际发起读取的地方](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/request.rs#L422-L449)，方向反过来了，`2048 << 9` 把起始扇区换回文件中的字节偏移。

<details>
<summary>源码里找不到刚才的 % 16，它去哪里了？</summary>

[ring_index](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/queue.rs#L314-L322) 用 `index & (size - 1)`。长度为 16，只取低四位。这里依赖第六课激活时对长度做的检查。假设允许长度为 6，`6 % 6` 得到 0，`6 & 5` 却得到 4。

[提交 3a76e3ff9](https://github.com/firecracker-microvm/firecracker/commit/3a76e3ff9f90e063bb45a577a213f2d1ba2f6345)还解释了为什么先转 `usize`。作者测的那版 x86 机器码里，直接用 `u16` 做掩码运算反而让读取变宽，与刚刚写入的 16 位范围部分重叠。换成现在的写法，编译器保留了 16 位读取。这个观察得连同编译结果一起读。

</details>

<div id="map"></div>

## 同一笔读盘，为什么出现了两套队列？

把 [FileEngine::read](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/io/mod.rs#L105-L136) 展开。同步分支调用 `engine.read`，异步分支调用 `engine.push_read`。只差一个 `push`，回来的路就变长了。

<figure class="fc-source-map">
  <div class="fc-common">
    <span>客体与 Firecracker 之间的 VirtIO 队列</span>
    <small>avail → head 7 → Request</small>
  </div>
  <div class="fc-query">
    <span>同步读取</span>
    <a href="https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/io/sync_io.rs#L169-L189">Sync · read</a>
    <span aria-hidden="true">↓</span>
    <span>当前线程等待读完</span>
    <small>pread</small>
    <span aria-hidden="true">↓</span>
    <span>直接拿到结果</span>
  </div>
  <div class="fc-load">
    <span>异步读取</span>
    <a href="https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/io/async_io.rs#L123-L155">Async · push_read</a>
    <span aria-hidden="true">↓</span>
    <span>提交给宿主内核</span>
    <small>io_uring · SQ</small>
    <span aria-hidden="true">↓</span>
    <span>从完成队列取结果</span>
    <small>io_uring · CQ</small>
  </div>
  <div class="fc-common">
    <a href="https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/request.rs#L134-L166">PendingRequest::finish</a>
    <span>写状态，归还链头 7，发布完成进度</span>
    <small>used → guest</small>
  </div>
  <figcaption>右边多出来的队列位于 Firecracker 与宿主 Linux 之间。两边最后都要由 worker 把结果发布给客体。</figcaption>
</figure>

同步读取把文件偏移和客体缓冲区交给 [FileAt](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/io/sync_io.rs#L83-L131)。它用 `pread` 从指定偏移读。假如这次读花了 8 毫秒，这条调用栈也要等上这段时间。读成功后，调用方就能处理结果。

异步读取把偏移、目标缓冲区和长度放进宿主的 io_uring 提交队列（SQ）。这时 [worker 拿到的分支](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/worker.rs#L174-L209) 只有一对空括号。

```rust
ProcessingResult::Submitted => {}
```

我读到这里会特意停一下。空分支意味着这一轮可以继续拿下一条请求，**链头 7 还欠着一次归还**。而且 `Submitted` 在这段代码里只说明操作排进了队列。要到循环后面的 [kick_submission_queue](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/io/async_io.rs#L206-L211)，才集中调用 `submit()`。

宿主内核办完一件事，就在自己的完成队列（CQ）里留下一个完成项（CQE）。客体驱动看的是 VirtIO 的已用环（used ring），它没法直接拿宿主的 CQE 当作读盘结果。[Linux io_uring 手册](https://www.man7.org/linux/man-pages/man7/io_uring.7.html)

那 Firecracker 怎么知道该去收结果了？[创建异步引擎时](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/io/async_io.rs#L72-L104)，它给 io_uring 另配了一个 `eventfd`。把这个文件描述符[交给事件循环监听](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/event_handler.rs#L27-L36)，图的右半边就接通了。客体发来的通知催它去可用环取请求，宿主发来的完成通知催它去 CQ 取结果。两个通知各管一头。

### 先提交 7，先回来 12

再加一条同样长的请求，链头是 12。两次读取都成功，返回值恰好都是 4096。假如 12 先完成，光凭字节数和先后顺序，怎么知道该填哪个状态字节？

Firecracker 在发起操作前，把稍后还会用到的东西放进 [PendingRequest](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/request.rs#L97-L103)。这里的四个字段很值得抄下来。

```rust
pub struct PendingRequest {
    r#type: RequestType,
    data_len: u32,
    status_addr: GuestAddress,
    desc_idx: u16,
}
```

读还是写、预期传多少、状态写到哪儿、最后交回哪个链头。和 [Request](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/request.rs#L259-L266) 对照，扇区号消失了，链头编号出现了。扇区号已经用来安排这次读，等结果回来，决定接下来该做什么的恰好是另一组信息。

异步引擎还会在外面[包一层 WrappedRequest](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/io/async_io.rs#L141-L150)，记住读入的目标地址，方便完成时[标记被写过的客体内存](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/io/async_io.rs#L241-L253)。先记住这个用途，第十一课做快照时会再遇到它。

宿主内核又怎样把这一包 Rust 数据交回来？打开 [io_uring/operation/mod.rs 第 149 行](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/io_uring/operation/mod.rs#L142-L152)。Firecracker 在自己进程内的 `Slab` 表里保存这包数据，把表项编号填进提交项的 `user_data`。等内核原样带回编号，再[按编号取出并移除表项](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/io_uring/queue/completion.rs#L88-L117)。

现在纸上有两个编号了。一个帮宿主找回 Rust 对象，另一个帮客体找回描述符链。取出 12 的完成项，就处理 12，完全可以让 7 继续等。

在 `12` 完成前打断点，还有机会看到一个奇怪的现象。两端队列都是空的，`push` 却返回 `FullCQueue`。[io_uring 选读里把这两笔读放在一张表里，试试什么时候才能接第三笔。](/blog/firecracker-io-uring/)

### 在断点上再往下走几行

[第 234 行之后](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/worker.rs#L233-L266)，worker 取回挂起的请求，调用 `pending.finish(...)`，写好状态字节。假设这次完整读到 4096 字节，状态也写成功了，接下来要交给客体的完成项是 `id = 7, len = 4097`。

有意思的是，[add_used](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/queue.rs#L596-L601) 只写入完成项、推进设备自己记的进度。等这一批处理完了，[advance_used_ring_idx](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/queue.rs#L576-L588) 才在一道释放栅栏后更新客体能读到的 `used.idx`。驱动按这个索引取回完成项，检查状态，上层才能继续用数据。是否还需要触发中断，要再问一次 [prepare_kick](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/queue.rs#L664-L680)。

这道释放栅栏约束的是先填记录，再发布索引。队列空了准备睡眠时，还有一道 `SeqCst` 栅栏，位置在一次写和一次读之间。[把这两处屏障放在一起读，找出它们各自要防的故障。](/blog/firecracker-barriers/)

断点上的 `Ok(4096)` 终于有了准确的含义。宿主完成了读盘。客体还在等 Firecracker 把属于它的那条记录发布出来。

<div id="wrap"></div>

## 进度从 65535 变成 1，少了多少份结果？

把刚才的 12 和 7 放到同一批完成项里，仍然让 12 先回来。这次假设队列已经跑了很久，开始时 `next_used` 和客体内存里的 `used.idx` 都等于 65535。这是两个不同的存储位置，调试器里请同时盯住它们。

| worker 刚做完的事 | 此刻去看两处进度 |
| --- | --- |
| `add_used(12, 4097)` 写第 15 格 | 内部 `next_used = 0`，客体仍读到 65535 |
| `add_used(7, 4097)` 写第 0 格 | 内部 `next_used = 1`，客体仍读到 65535 |
| `advance_used_ring_idx()` | 两边都变成 1。驱动从旧进度数到新进度，取回两条 |

纸上有两种绕回开头的计数。选哪一格，按环的容量 16 算。交了多少笔，用 [`Wrapping<u16>`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/queue.rs#L567-L588) 按 65536 算。否则环刚好写完一圈，光看槽位会误以为一笔都没交。

只让一个线程做这件事，按表里的顺序赋值就够了。现实中 vCPU 可能正在另一颗物理核心上轮询。哪怕这次完全不发中断，驱动一旦按协议读到了新索引，也得能读到对应的新记录。于是发布索引之前有 `Release` 栅栏。反方向看，Firecracker 在可用环看到新进度后，[先做 `Acquire` 再读链头](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/queue.rs#L526-L539)。这两行分属相反的数据流，各自要和客体驱动在同一方向上的操作配合。

### 多打一行日志，中断怎么没了？

假设协商了 `EVENT_IDX`，驱动把 `used_event` 设成 0。它希望设备交出序号 0 那一项时通知自己。点开 [prepare_kick 的最后七行](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/queue.rs#L657-L680)，先看判断式。

```rust
new - used_event - Wrapping(1) < new - old
```

右边是这一批新增的数量，等于 2。左边从最后一项的序号 `new - 1` 往回数，到目标序号有多远？目标为 0，距离 0。目标为 65535，距离 1。这两种都落在本批里。把目标换成 1，距离绕成 65535，下一批再说。

假如你想确认这次会不会通知，在原来的 `if queue.prepare_kick()` 之前加一行日志，里面也调用了一次 `queue.prepare_kick()`。会怎样？

<details>
<summary>先猜第二次返回值，再跑 Rust 实验</summary>

第一次返回 `true`，顺手把 `num_added` 清零。第二次没有新增记录，右边变成 0，返回 `false`。两条结果都还在，原本要触发的中断却被这行日志吃掉了。要观察它，保存一次调用的布尔值，让日志和分支共用。

[下载 used-ring.rs](/static/firecracker/used-ring.rs)。只用 Rust 标准库，在保存文件的目录执行下面两行。

```sh
rustc --edition 2021 used-ring.rs -o used-ring
./used-ring
```

程序依次把目标设成 65534、65535、0、1，每次从同一批已发布的记录重新开始。第一次判断依次得到 `false、true、true、false`，紧接着的第二次都得到 `false`。这是单线程算术实验，只验证槽位、两份索引和通知判定。想看真实队列怎样切换通知抑制，去读 [test_needs_kick](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/queue.rs#L1670-L1716)。关闭抑制时，第 667 行会直接返回真。

</details>

<div id="lab"></div>

## 赶在第 7 号请求之前，把队列塞满

仍然只盯着链头 7。请求合法，限流额度充足，磁盘本身也没故障。这回观察的时刻选在 worker 刚处理完这一轮可用环，尚未处理异步完成事件。把更早的一批请求插到它前面，恰好占满提交队列，猜猜客体会收到一个什么样的错误。

先把实验条件说清楚。这次从前面用来算地址的 16 项换回常规配置。块设备队列最多有 [256 个描述符](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/mod.rs#L34-L38)，128 条各用两段的刷盘请求就把它占满了，根本塞不下我们这条三段的读请求。这里借用[上游测试](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/device.rs#L2305-L2328)的做法，把描述符表放大到 512 项，再假设完成队列还有空间。这样才能单独看清提交队列满了会怎样。

<div class="fc-lab" data-lab="block" hidden></div>

<noscript>同步读已经可以归还缓冲区。异步队列有空位就等这次读的完成项，队列已满就退回这条请求，等前一批完成后重试。</noscript>
<script type="module" src="/static/firecracker/course.js"></script>

这题有点坏。这里提交队列满了，**客体连一条错误记录也收不到**。来看 [Request::process 最后十几行](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/request.rs#L481-L497)。读到函数返回值时，可以暂时忘掉成功和失败，给每个分支写上一句下一步要干的事。

- `Executed` 可以交回去了。一次普通的 I/O 错误也走这里，把错误状态一起交回。
- `Submitted` 已经接下了。记得等它的完成项，别再发一遍。
- `Throttled` 这次没接下。将来得有人把它再送来一遍。

谁来重送？看看 [worker 的处理](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/worker.rs#L174-L180)。它调用 [undo_pop](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/queue.rs#L545-L548)，把自己读可用环的游标往回退一格，记下 `is_io_engine_throttled = true`，停在这里。客体那边的可用环一笔都不用改。后面的请求也得排队等着，这就是背压传回去的地方。

还有半个问题。如果客体拿不到完成记录，一直干等，再也不发新请求怎么办？

去 [process_async_completion_event](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/worker.rs#L270-L283) 找刚才那个布尔值的另一半。前一批 I/O 完成，worker 先收走完成项，发现自己曾因队列拥挤停下来，就清掉标志，直接再进一次 `process_queue()`。现在轮到 7 了。

### 遮住测试的后半截

打开 [test_io_engine_throttling](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/device.rs#L2304-L2339)，手指盖住第 2331 行往下的代码。测试用的是一批刷盘请求，省去读写数据区的麻烦。把提交队列的容量记成 N。

第一回交给设备 N 条，刚好够装。第二回一口气给 N + 10 条。在纸上写下第二回收到第一次、第二次完成事件后，这批请求里应该各有多少条归还给客体。

<details>
<summary>核对这两次检查</summary>

测试在第一次完成事件后查到 N 条，这时候拥堵标记已经清掉了，余下的 10 条也重新进了提交队列。第二次完成事件后，才查到 N + 10 条。实际机器上每次收到的完成项数会变。值得盯住的是，两次完成事件之间，测试没有再模拟一次客体通知。

再往上翻一下，[限流器没给额度时](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/worker.rs#L140-L156)也会退回一格。那时候可能压根没有在途 I/O，等完成事件就等错了。这里靠的是[限流器自己的事件](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/device.rs#L705-L725)。

</details>

<div id="history"></div>

## 翻一次提交，找那条并不存在的工作线程

读到 `BlockWorker`，我很自然地想去找 `thread::spawn`。沿着这个名字去翻历史，找到 [43ba37d35](https://github.com/firecracker-microvm/firecracker/commit/43ba37d3512b3b023bc41e6804321489193402e8)。这次提交把处理队列和收割完成项的代码搬进了 worker，执行地点仍在 VMM 线程上。

那它究竟搬走了什么？看现在的[设备激活代码](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/device.rs#L985-L1026)。激活前，设备握着一组资源。激活时，每条队列连同处理它需要的磁盘资源交给一个 worker。没有专用线程，设备就把这个对象直接存在 `Inline` 里。有专用线程，就把对象交给对应的 `handle.start(...)`。两边造出来的都是刚才读过的那个 `BlockWorker`。

[后来的提交 18f7a83e8](https://github.com/firecracker-microvm/firecracker/commit/18f7a83e883a1d47438436f1275acfcfca2e0192) 又留下一个容易踩到的配置差异。照[这版文档](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/block.md#L101-L116)，省略 `num_queues` 和显式填 `1`，客体都看到一条队列。前者用共享的 VMM 线程，后者用一条专用线程。

回到那次花了 8 毫秒的同步读。换成专用线程，8 毫秒照样要等，VMM 线程却腾出来了。代价是宿主要为这条队列多养一条线程，还要处理启动和停用时的资源交接。反过来，保留共享线程也可以选 Async，让它在读盘期间去处理别的事件。

我想把这个拆法用在 Agent 的工具执行器上。先把一条任务队列需要独占的东西收进一个对象，写清楚它接下任务后保留什么、什么时候交回结果、遇到拥堵靠谁叫醒。即使第一版就放在主循环里跑，也能先把上面那道 N + 10 的题做完。将来要把耗时工作搬到独立线程，原来的测试仍然有用。

<div id="quiz"></div>

## 把 4096 改小一点

**第一题。** 还请求读 4096 字节，宿主只读到了 2048，返回 `Ok(2048)`。状态区能写。客体看到的长度和状态各是什么？

<details>
<summary>把状态和长度分开算</summary>

[Status::from_data](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/request.rs#L77-L94) 先留下实际写到客体的 2048，再比较预期长度，发现短读，选中 I/O 错误。[写状态的代码](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/request.rs#L112-L149) 写下 `VIRTIO_BLK_S_IOERR`，又算进一个字节。最后是 `len = 2049`，这条请求失败了。现在也知道 `PendingRequest` 为什么一直留着预期长度了。

</details>

**第二题。** 换成写盘，驱动只交来 511 字节数据。已经能取到链头，设备会一直等它补齐最后一个字节吗？

<details>
<summary>找一条长度为零的完成记录</summary>

[上游的 test_read_write](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/device.rs#L1810-L1859) 给两种引擎都出了这道题。请求本身就没通过解析，[worker 把它归入 Executed](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/worker.rs#L164-L172)，以零长度归还链头。测试既查了完成记录，又回头读了宿主文件，确认内容没变。多等一次磁盘事件也修不好这条请求。

</details>

这节课从一条客体主动发来的请求出发。下一课换个方向。外面的网络包先到了，客体还没腾出地方来，谁负责把这两件事凑到一起？

[第八课 · 跟一个包进客体](/blog/firecracker-net/) · [系列课程表](/blog/firecracker-start/#roadmap) · [全部课程](/tutor/)
