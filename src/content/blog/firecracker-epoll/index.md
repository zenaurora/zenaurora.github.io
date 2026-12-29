---
title: "epoll｜管道里还剩一个字节，为什么等不到下一次可读？"
description: "写一次 build，只读四个字节。把 LT 换成 ET，再去 Firecracker 找两种相反的故障，一种收不到下一次提醒，一种停不下来。"
date: 2026-12-30T01:10:59+08:00
authors:
  - maokaihe
tags:
  - Firecracker
  - Linux
  - I/O
  - fully AI
---

<link rel="stylesheet" href="/static/firecracker/reading.css">

<nav class="fc-skip" data-toc-scroll-padding aria-label="Firecracker 概念选读">
  <a href="/blog/firecracker-start/#concepts">概念选读</a>
  <a href="/blog/firecracker-net/">第八课</a>
  <a href="#lab">动手试</a>
  <a href="#followup">再问一步</a>
</nav>

程序一共只写一次。

```text
b u i l d
```

接收端有个四字节缓冲区。第一次等到可读，取走 `buil`。发送端没关，也没再发。过了一秒钟，接收端还在等最后那个 `d`。

你在日志里加了一行，把每次调用 `read` 的返回值打出来。只有一个 4。**第二次读去哪儿了？**

## 先让程序卡住，不过只卡零秒

在 Linux 上运行下面的 Python。用一根管道，只有一个读者。`poll(0)` 的 0 是说立刻回来，哪怕没有事件，省得我们真的等下去。

```python
import os
import select

def last_byte(flags):
    r, w = os.pipe2(os.O_NONBLOCK)
    try:
        with select.epoll() as ep:
            ep.register(r, select.EPOLLIN | flags)
            os.write(w, b"build")
            ready = ep.poll(0)
            assert ready
            first = os.read(r, 4)
            again = bool(ep.poll(0))
            last = os.read(r, 4)
            print(first, again, last)
    finally:
        os.close(r)
        os.close(w)

last_byte(0)
last_byte(select.EPOLLET)
```

看中间那个布尔值。两次都去读最后一个字节，**无论有没有再收到提醒**。按 [Linux 手册中管道的例子](https://man7.org/linux/man-pages/man7/epoll.7.html)，在上面这组条件下，预期是

```text
b'buil' True  b'd'
b'buil' False b'd'
```

第二行很适合拿来做故障复现。把最后一次读改成 `last = os.read(r, 4) if again else None`。第二行的最后一项就成了 `None`，直到读端关闭也没取走那个 `d`。日志里少了一次读，因为程序在决定要不要读的那一步就停了。

## epoll 替我记了哪两件事？

你用 `epoll_ctl` 把一批文件描述符和关心的事件登记进去。内核维护一份关注列表，另有一份就绪列表。`epoll_wait` 从就绪列表取一批事件。Python 的 `register` 和 `poll` 在这里分别扮演登记和取事件的角色。[epoll 接口](https://man7.org/linux/man-pages/man7/epoll.7.html) · [Python select](https://docs.python.org/3/library/select.html#epoll-objects)

默认的**电平触发，LT**，只要读端还有数据，就有理由在下次等待时继续报告可读。上面那根管道剩一个字节，所以又见到 `True`。

加上 `EPOLLET` 以后用**边沿触发，ET**。刚才那次写带来的提醒已经取过了。只凭读缓冲里还剩一个字节，不能指望内核再发一次。可你现在就去读，明明读得到。

常见的写法是把 fd 设成非阻塞，有事件就接着读，直到 `EAGAIN` 再去等。读到 0 要另作处理，在这里意味着所有写端都已关闭且管道已读空。把 0 当成「暂时没数据」继续循环，又会造出一种空转。

<div id="lab"></div>

## 读不动时，还能照着「读到 EAGAIN」写吗？

这次把四字节缓冲交给下游用，它用完才归还。管道里还剩一个 `d`，但我们暂时连一个字节都放不下。

试着只改一件事。下游归还缓冲时，直接调用一次读取函数，还是先回去等管道？下方只推演上面那次写，写端一直开着，没有新写入，也没人抢读。

<div class="fc-lab" data-lab="epoll" hidden></div>
<noscript>等管道时，LT 会继续报告可读，但没缓冲时可能反复空转。ET 可能一直等不到。缓冲归还时主动读，两种模式都能拿到 d。</noscript>
<script type="module" src="/static/firecracker/systems.js"></script>

一个事件循环至少得关心两件事。上游有数据，下游有位置。先到的那个条件，需要有人记住。现在去看 Firecracker，你会碰到两个正好对称的例子。

## 网卡要多读一次，vsock 要少听一会儿

**先看网卡。** 搜 [`PROCESS_TAP_RX`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/net/event_handler.rs#L35-L55)，旁边有 `EDGE_TRIGGERED`。当可用的接收缓冲不够时，Firecracker [连 TAP 都还没有读](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/net/device.rs#L595-L609)就退出来了。刚才的管道还剩一个字节，这里可能剩着一整帧。

客体后来交了新缓冲。假如只把新地址存起来，回去继续等 TAP 呢？正好回到开头那份日志。去看 [`process_rx_queue_event`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/net/device.rs#L844-L865) 的最后几行。只要没被限流，它会主动调 `resume_rx`。你可以用手指沿着[这个调用](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/net/device.rs#L699-L710)一路走到下一次读，途中无需再来一个网络包。

**再看 vsock。** 内层 epoll 用 LT。宿主流里已经有数据，客体暂时没给接收缓冲。假如一直监听，这条流会反复把处理线程叫醒，线程每回都只能空手而归。[一次真实的修复](https://github.com/firecracker-microvm/firecracker/commit/dde124627a54dbc9eb420134662eb86f932bbd68) 就针对这个现象。

在 [`get_polled_evset`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/csm/connection.rs#L434-L464) 里，连接用 `PendingRx::Rw` 记下这份待办，有待办时暂时不订阅 `IN`。还可以独立订阅 `OUT`，让另一方向攒下的字节接着发。客体补来缓冲，先处理待办。看[成功读和 WouldBlock 两条分支](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/csm/connection.rs#L243-L263)，只有后者能告诉我们暂时读空了。

这两个决定可以用同一个问题检查。**我现在从处理函数返回，下一次靠什么再进来？**

<div id="followup"></div>

## 再问一步，来的是一条永远读不完的流呢？

你有一万条连接，只有一条一直灌数据。每次都要等它读到 `EAGAIN`，其他连接会怎样？如果只许每次最多读 64 KiB，换成 ET 又会怎样？

<details>
<summary>把轮流服务和等待新事件分开想</summary>

一直读一条，别的连接可能迟迟得不到处理。读到 64 KiB 就把仍可能有数据的连接放回本地待办队列尾部，先让别人跑一轮。有待办时不能无限期阻塞在 `epoll_wait` 里。若暂时缺缓冲，则等缓冲归还来恢复，别在本地队列里反复重试。Linux 手册的 [Starvation 一节](https://man7.org/linux/man-pages/man7/epoll.7.html)也讨论了这个办法。

</details>

[第八课里还会卡在令牌不足](/blog/firecracker-net/#lab) · [第九课把两层 epoll 画在了一起](/blog/firecracker-vsock/#epoll)
