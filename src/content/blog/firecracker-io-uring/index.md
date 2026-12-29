---
title: "io_uring｜提交队列和完成队列都空了，为什么还塞不进第三笔读？"
description: "从 Firecracker 的 FullCQueue 分支看正在执行的 I/O。跟踪两笔乱序返回的读，分清提交、完成、收割和归还缓冲区。"
date: 2026-12-30T01:09:58+08:00
authors:
  - maokaihe
tags:
  - Firecracker
  - Linux
  - Rust
  - fully AI
---

<link rel="stylesheet" href="/static/firecracker/reading.css">

<nav class="fc-skip" data-toc-scroll-padding aria-label="Firecracker 概念选读">
  <a href="/blog/firecracker-start/#concepts">概念选读</a>
  <a href="/blog/firecracker-block/">第七课</a>
  <a href="#lab">动手试</a>
  <a href="#followup">再问一步</a>
</nav>

假设你把 Firecracker 的异步磁盘缩小到只能记两笔未收回的操作。客体连着要读三页，链头分别是 7、12 和 3。你在第三笔进来之前打了个断点。

```text
提交队列里待取的条目     0
完成队列里可读的条目     0
完成队列总容量           2
```

单步。`push` 返回 `FullCQueue`。

要是现场只有这三行，我会想去查环形队列的下标是不是算反了。再看一行就够了。

```text
num_ops                  2
```

两笔请求都被内核拿走，还没一笔交回来。两头的队列都空着，它们**正在路上**。

## 提交一笔读，借出去的是什么？

同步读文件时，调用 `pread`，等函数返回，再检查返回值和缓冲区。换成 io_uring，一次调用可以提交一批操作。用户态往提交队列 SQ 放操作，内核从这里取。内核把结果放进完成队列 CQ，用户态以后再来收。[Linux 的 io_uring 接口](https://man7.org/linux/man-pages/man7/io_uring.7.html)

我们只看 Firecracker 对普通磁盘读的用法，一笔对应一份最终完成记录。打开 [`push_read`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/io/async_io.rs#L123-L155)，盯住 `buf`。它从客体内存映射中找出一段地址，把指针、字节数和文件偏移放进了操作里。随后这个 Rust 函数就能返回。

假设这时把同一块缓冲区发给另一笔读。第一笔晚一步到，把第二笔的数据盖了。就算两份完成记录都写着 4096，你也不知道缓冲区里是哪一页。异步调用把一个原来很自然的约束摊开了。**内核还可能往这里写的时候，这段内存就得一直有效，并且还归这笔读用。**

顺着 `buf` 往下看还有一份 `wrapped_user_data`。它跟地址的用途不一样，等结果回来才轮到它。

## 只在两个地方改动的计数

去 [`IoUring::push`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/io_uring/mod.rs#L167-L202) 搜 `FullCQueue`。决定接不接第三笔的条件是

```rust
if self.num_ops >= self.cqueue.count() {
    return Err((IoUringError::FullCQueue, op.user_data));
}
```

往下看五行，成功入 SQ 就给 `num_ops` 加一。[`pop`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/io_uring/mod.rs#L205-L218) 真取到一份完成记录，才减一。中间内核什么时候开工、什么时候完工，都不用来改这个数。用两根手指分别指着最后两列，一行行往下走。

| 发生的事 | SQ 待取 | 执行中 | CQ 可取 | `num_ops` |
| --- | --- | --- | --- | --- |
| 放好 7 和 12 | 2 | 0 | 0 | 2 |
| 内核都取走 | 0 | 2 | 0 | 2 |
| 12 完成 | 0 | 1 | 1 | 2 |
| Firecracker 收走 12 | 0 | 1 | 0 | 1 |
| 现在放入 3 | 1 | 1 | 0 | 2 |

把中间三列相加，就能核对最右边。假设第二行允许再进一笔，三笔又恰好都在我们下次查看之前完成，原先留的两个位置就不够了。这道检查是 [Firecracker 自己采取的容量限制](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/io_uring/mod.rs#L247-L256)，换一个 io_uring 使用者，得看它怎样处理完成队列的容量和溢出。

还可以验证相反的情况。SQ 真满了怎么办？[`into_sqe`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/io_uring/operation/mod.rs#L142-L152) 已经把请求对象放进 Rust 的 `Slab` 表里，拿下标当 `user_data` 了。结果 SQ 没放进去，等不到内核回信。回头找 `push` 的 `map_err`，那一大段注释下面的 `slab.remove` 正是为了把这件事撤回来。

<div id="lab"></div>

## 12 先完成，只读到了一半

假设 7 和 12 各读 4096 字节。给它们分到的表项下标分别是 0 和 1。内核只把这两个下标原样带回，链头和状态地址都留在 Firecracker 的表里。

先切换先完成的是谁。再只改内核报告的 `res`，观察能否接第三笔，以及客体会收到什么。练习停在收走第一份结果、写好状态和完成项之后，假定 SQ 已空、写状态成功。

<div class="fc-lab" data-lab="io-uring" hidden></div>
<noscript>先收 12，返回 4096 时写入 OK 和长度 4097。只返回 2048 时写 IOERR 和长度 2049。两次都能腾出一个位置，7 仍在等待。</noscript>
<script type="module" src="/static/firecracker/systems.js"></script>

这里有三个地方值得下断点。

1. [读 CQE](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/io_uring/queue/completion.rs#L93-L116)。先取 `res`，再用 `user_data` 找回并移除表项。`user_data = 1` 才能找回链头 12。按提交顺序去取 7，会写错客体里的状态地址。
2. [检查结果](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/io_uring/operation/cqe.rs#L25-L39)。负数还原为系统错误，非负数拿到实际传输量。[单元测试](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/io_uring/operation/cqe.rs#L59-L77)分别喂了 `-22` 和 `128`。`Ok(2048)` 说明这次读到了 2048 字节，还没回答第 12 号请求要多少。
3. [对照期望长度](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/request.rs#L77-L93)。只完成一半，块设备报 `IOERR`。那 2048 字节已经写进去了，成功写回状态还得[再加一](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/request.rs#L134-L149)。所以完成记录会写 2049，驱动不能把这页当成一次完整的成功读取。

再去看[工作线程处理完成事件的顺序](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/worker.rs#L271-L283)。先取完成项，再解除标记，最后才回去取被挡住的第三笔。把后两步提到最前面，容量检查很可能再失败一次。

<div id="followup"></div>

## 再问一步，快照前让 SQ 清空够吗？

控制程序想把整台机器存下来。现在第一笔还在路上，客体 CPU 已经全部暂停。能把那块读缓冲区原样写进快照吗？

<details>
<summary>回到开头那两行 0</summary>

两行 0 仍然允许宿主内核稍后修改缓冲区。读 [`submit_and_wait_all`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/io_uring/mod.rs#L231-L245)，循环一直等到 CQ 里就绪的数量赶上 `num_ops`，还要应对部分提交和中断。之后，设备得[把完成结果反映进客体队列](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/worker.rs#L297-L328)。

如果关心写盘持久性，还要单独看 [`drain_and_flush`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/io/async_io.rs#L213-L235) 多做的 `sync_all`。等请求完成、让驱动看见结果、让写入落到持久介质，各有各的检查点。

</details>

[回第七课，看第三笔怎样退回可用环](/blog/firecracker-block/#lab) · [去第十一课，故意把快照顺序调反](/blog/firecracker-snapshot/#lab)
