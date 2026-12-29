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

沿用 [VirtIO 选读](/blog/firecracker-virtio/)的例子，驱动在客体里准备好三个描述符，从 **7 号**起。7 号指向读请求头，8 号指向可写的 4096 字节数据区，9 号指向一个可写的状态字节。驱动把链头 7 放入可用环，按需通知设备。

| 这次要记住的数 | 它回答的问题 |
| --- | --- |
| 链头 7 | 这是这条虚拟队列上的哪一个请求？ |
| 扇区 2048 | 从镜像的哪个位置读？每扇区 512 字节，起点正好是 1 MiB |
| 长度 4096 | 顺着镜像往后读多少字节？这里跨了 8 个扇区 |

读到这儿，已经找不到 `plan.md` 这个名字了。以后换个文件系统，只要它发来相同的块请求，下面的处理过程就一样。

[第六课](/blog/firecracker-mmio/)里，客体给队列发了一次通知。现在换到接通知的一端。块设备的 [event_handler.rs](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/event_handler.rs#L95-L102) 把队列事件交给 [VirtioBlock](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/device.rs#L686-L694)。在这套配置下，下一站是 `BlockWorker::process_queue_event`。

这里有个很实用的阅读顺序。先看 [worker.rs 第 113–140 行](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/worker.rs#L113-L140)，找到读一次事件、循环取链头的两行。再点进 [Request::parse](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/request.rs#L268-L358)，看 Rust 在哪里把通用的描述符链翻译成磁盘操作。

比如，`Queue` 知道下一条链从 7 号开始，却没有足够的信息判断磁盘能不能读第 2048 扇区。`Request::parse` 多拿了一个参数 `num_disk_sectors`，于是能检查长度是不是 512 的倍数，结尾有没有跑出磁盘，还能检查数据区、状态区的写入方向。下一课的网卡也会用同一个 `Queue`，它不需要知道扇区是什么。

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

### 在断点上再往下走几行

[第 234 行之后](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/worker.rs#L233-L266)，worker 取回挂起的请求，调用 `pending.finish(...)`，写好状态字节。假设这次完整读到 4096 字节，状态也写成功了，接下来要交给客体的完成项是 `id = 7, len = 4097`。

有意思的是，[add_used](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/queue.rs#L596-L601) 只写入完成项、推进设备自己记的进度。等这一批处理完了，[advance_used_ring_idx](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/queue.rs#L576-L588) 才在一道释放栅栏后更新客体能读到的 `used.idx`。驱动按这个索引取回完成项，检查状态，上层才能继续用数据。是否还需要触发中断，要再问一次 [prepare_kick](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/queue.rs#L664-L680)。

断点上的 `Ok(4096)` 终于有了准确的含义。宿主完成了读盘。客体还在等 Firecracker 把属于它的那条记录发布出来。

<div id="lab"></div>

## 赶在第 7 号请求之前，把队列塞满

仍然只盯着链头 7。请求合法，限流额度充足，磁盘本身也没故障。这回观察的时刻选在 worker 刚处理完这一轮可用环，尚未处理异步完成事件。把更早的一批请求插到它前面，恰好占满提交队列，猜猜客体会收到一个什么样的错误。

先把实验条件说清楚。常规块设备队列只有 [256 个描述符](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/mod.rs#L34-L38)，128 条各用两段的刷盘请求就把它占满了，根本塞不下我们这条三段的读请求。这里借用[上游测试](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/device.rs#L2305-L2328)的做法，把描述符表放大到 512 项，再假设完成队列还有空间。这样才能单独看清提交队列满了会怎样。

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
