---
title: "Firecracker 第八课｜网卡已收包，客体怎么还没看见？"
description: "沿着一个以太网帧从宿主 TAP 走到客体的接收队列。算算为什么要准备 43 段内存，看看数据和完成项都写好之后，Firecracker 在等谁叫醒它。"
date: 2026-12-29T23:35:00+08:00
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
  <a href="/blog/firecracker-block/">第七课</a>
  <a href="#map">收包路径</a>
  <a href="#lab">试一次</a>
  <a href="#history">读提交</a>
  <a href="#quiz">自测</a>
  <a href="/blog/firecracker-vsock/">第九课</a>
</nav>

在 [Firecracker 4c4355622](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/README.md) 里有一段[上游测试](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/net/device.rs#L2550-L2588)，读到末尾四行，我又翻回去看了一遍。

测试给虚拟网卡送来一个包。客体已经准备好一块足够大的缓冲区。网卡处理完这次事件，作者接连检查了三件事。

1. 网卡记得自己用掉了客体给的缓冲区。
2. 接收队列有一个待处理的中断。
3. 客体看到的完成进度 `used.idx` 仍然是 **0**。

在[第七课](/blog/firecracker-block/)里，我们把线程停在断点上，好看清数据写完和客体拿到数据之间的空当。这一次，测试让整个事件处理函数都跑完了。

如果你现在能让时钟快进一秒，或者再给网卡送一次「有包到了」的通知，你会选哪一个？

## 先弄清楚，谁在发，谁在收

假设客体里的 Agent 刚发出一次 HTTP 请求，宿主已经把响应中的一个以太网帧送到了名叫 `tap0` 的接口上。从这里接着走，先把路由、地址转换和上层协议放到一旁。

在宿主 Linux 看来，`tap0` 是一张可以往外发帧的虚拟网卡。帧往哪儿发了？打开它的用户进程能从一个文件描述符里读到。这个进程在我们这里就是 Firecracker。它把读到的帧交给客体，客体看见的是一次接收（RX）。所以测试里那个名字有点绕的 `inject_tap_tx_frame`，偏偏出现在测客体收包的地方。

[TUN/TAP 内核文档](https://docs.kernel.org/networking/tuntap.html)把两种接口的分工写得很清楚。TUN 交付 IP 包，TAP 交付以太网帧。打开 [Tap::open_named](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/net/tap.rs#L124-L154)，能看见 Firecracker 以非阻塞方式打开 `/dev/net/tun`，再通过 `TUNSETIFF` 指定名字和标志。

这里选了 `IFF_TAP`。再留意旁边的 `IFF_VNET_HDR`，读回来的数据前面还有一段[虚拟网卡用的头](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/net/device.rs#L49-L58)。待会儿我们算长度时把它算进去。这段头留给虚拟网卡和驱动看，不属于网线上的以太网帧。

<div id="map"></div>

## 包到了，地方呢？

磁盘请求有个很方便的性质。客体说「读 4096 字节」的时候，连写到哪儿都告诉了设备。网络上随时可能来一个包，发送方可没给客体留地方。

客体驱动会提前往接收队列里放一些可写的描述符链。每条链都表示一组愿意借给设备的缓冲区。现在我们有两个互相独立的消息了。

<figure class="fc-source-map">
  <div class="fc-query">
    <span>宿主有帧可读</span>
    <a href="https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/net/device.rs#L868-L880">process_tap_<wbr>rx_event</a>
    <small>TAP 变为可读</small>
  </div>
  <div class="fc-load">
    <span>客体补了接收缓冲区</span>
    <a href="https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/net/device.rs#L847-L866">process_rx_<wbr>queue_event</a>
    <small>先解析可用的描述符链</small>
  </div>
  <div class="fc-common">
    <span>限流器没阻塞，两边都可以往下走</span>
    <a href="https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/net/device.rs#L699-L710">resume_rx</a>
    <span>先处理上次没交出去的帧，再尝试读新帧</span>
    <small>process_rx → read_from_mmds_or_tap</small>
  </div>
  <figcaption>这一趟假设没有实例元数据服务（MMDS）的响应等着发送。<a href="https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/net/device.rs#L594-L633">如果有，Firecracker 会先取 MMDS 的帧。</a></figcaption>
</figure>

[这两个事件的处理函数](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/net/event_handler.rs#L99-L106)都要能重新开始收包。这个细节很容易漏掉。看[注册事件的地方](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/net/event_handler.rs#L20-L56)，TAP 多了个 `EDGE_TRIGGERED`，也就是边沿触发。按 [Linux 的 epoll 手册](https://man7.org/linux/man-pages/man7/epoll.7.html)，假如数据一直留在那里没读走，不能指望事件循环下一次还会提醒你同一件事。

把两个消息按最倒霉的顺序排一次。TAP 先可读，客体却还没有给缓冲区。Firecracker 只好先回去。过了一会儿客体给了缓冲区，从此再也没有新包到来。如果此时只把新地址记下来就返回，落下的第一个包可能还得继续等。让补缓冲区的路径主动再试一次读，就补上了这处缺口。

反过来，地方先腾出来，TAP 里还没有包，非阻塞读取会得到 `EAGAIN`。[process_rx 的循环](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/net/device.rs#L659-L696) 在这里停下，等 TAP 下次可读。

## 给一个 2000 字节的包找位置

假设驱动和设备谈好了 `VIRTIO_NET_F_MRG_RXBUF`，允许把一次接收分摊到多条链。驱动准备了一整队缓冲区，每条链只有一个描述符，每段长 1536 字节。排在最前面的两个链头还是上节课的老朋友，7 和 12。

[parse_rx_descriptors](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/net/device.rs#L455-L495) 挨个取出链，把能用的内存段加进一个列表。里面的每个 `iovec` 都给出一个宿主进程能访问的地址和一段长度。还记得[第四课的内存映射](/blog/firecracker-memory/)吗？这些地址指向的正是客体给设备用的那几段内存。

你我知道这次总共只会读到 2000 字节，算上虚拟网卡头在内。两段就够了。Firecracker 却会先检查可用总容量有没有达到 **65562 字节**。不够就再解析一次接收队列，仍然不够，就连 TAP 都不读。[容量检查](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/net/device.rs#L595-L609) · [MAX_BUFFER_SIZE 的定义](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/net/mod.rs#L8-L13)

原因很朴素。我们是看完结果才出的题，Firecracker 调用 `readv` 时还没看到结果。它得给自己支持的最大帧预留空间。

沿着 [readv_from](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/iovec.rs#L386-L428) 看，Firecracker 把一串地址和长度交给宿主内核。一次 [readv](https://man7.org/linux/man-pages/man2/readv.2.html) 按顺序填这些地方。第一个 1536 写满，再往 12 号里写 464。这里省掉了先读到一整块临时内存、再拆开拷到客体的那一步。函数拿到返回值后，还能按同样的顺序标记刚刚被写过的内存，没用上的那些段就放着。

### 写到这里，先别把进度往前拨

顺着 [mark_used](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/net/device.rs#L147-L174) 做一遍手算。假设刚开机，接收队列还没处理过任何包，所有链都合法。纸上写下四行。

```text
used[0]     id = 7,  len = 1536
used[1]     id = 12, len = 464
num_buffers = 2
used.idx    = 0
```

头两行是两条链各自的完成记录。第三行写在第一段里的虚拟网卡头上，告诉驱动这一帧一共占用了几条链。特意翻到第 167 行看注释，得**先填好头，再把用过的链从列表前面移走**。反过来，写的就成了下一帧的头。

第四行还是 0。网卡在自己这里另外记下 `used_bytes = 2000` 和 `used_descriptors = 2`。下一步，它要拿着刚刚才知道的准确长度，去问限流器。

<div id="lab"></div>

## 让它停两次，找出帧分别在哪儿

假设 TAP 里只有一个小帧，开始时限流器还没有进入阻塞状态。把接收容量调到不足，指的是把可用的链都解析完仍然不够。再把容量调回来，单独用尽这一帧的额度。

<div class="fc-lab" data-lab="net" hidden></div>

<noscript>接收容量不足时，帧还在 TAP，等客体补缓冲区。容量够但额度不够时，数据已经写进缓冲区，等限流器唤醒。两者都够，驱动才能按推进后的索引取回这帧。</noscript>
<script type="module" src="/static/firecracker/course.js"></script>

两次都看不到新进度，帧却已经换了地方。第二次如果照搬上一课的 `undo_pop`，下回重新去 TAP 读一遍，拿到的搞不好就是下一个包了。

于是 [rate_limited_rx_single_frame](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/net/device.rs#L404-L436) 把最后几步留到额度够了再做。它先试着扣一次操作，再扣这帧占用的字节。第二笔扣不成，还会退回第一笔。两笔都成功，才调用 [finish_frame](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/net/device.rs#L191-L197)，把队列内部的 `next_used` 推进两格，清掉那两个临时计数。

读到这里，可以解开开头那个中断之谜了。

[process_rx](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/net/device.rs#L666-L696) 在扣额度之前就已经把 `rx_packets_count` 加了 1。扣不到额度，循环退出，照样走到 [try_signal_queue](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/net/device.rs#L385-L402)。它把内部进度发布到 `used.idx`，这回是把 **0 又写成了 0**。随后轮到 [prepare_kick](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/queue.rs#L664-L680)。在没启用通知抑制的情形下，这个函数直接返回真。

所以测试里同时看到一个中断和零进度，完全说得通。中断请驱动去看一眼队列，这次看了一眼，没东西可拿。排查客体收不到包，光看宿主侧的收包计数和中断次数，会错过这段等待。

### 把开头的测试放完

[测试的后半段](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/net/device.rs#L2590-L2621) 两个办法都试了。再触发一次 TAP 事件，处理函数一看限流器已经阻塞，直接返回。然后让模拟时钟前进 1000 毫秒，走完这次测试设定的补充周期，再模拟一次限流器事件。

这第三条入口也通向 [resume_rx](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/net/device.rs#L699-L710)。[定时器的处理函数](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/net/device.rs#L901-L917) 唤醒它时，看到 `used_bytes` 还在，先用记下来的长度重新申请额度。上回的数据原地等着，这一回就能交给驱动了。然后才接着读下一个包。

测试只用了一条足够大的链，最后查到 `used.idx = 1`。换成我们纸上那两条，最后就该写 2。

<div id="history"></div>

## 有 256 段内存，为什么只递给内核 43 段？

现在回头看那个 65562。既然接收队列最多有 256 项，直接把准备好的 256 个地址一股脑交给内核，反正它也只写前两段，省得自己算，不是更方便吗？

[提交 100c9b6cb](https://github.com/firecracker-microvm/firecracker/commit/100c9b6cbb06144b2fdd39b9f197f89a1122a9b4) 记录了这笔账。原先在允许合并缓冲区时，Firecracker 确实会把解析好的整张表交给内核。问题在于内核每次都要复制并检查传进来的整张地址表，小包也按整张表付钱。

再算一次我们那队 1536 字节的缓冲区。

- 42 段有 64512 字节，装不下最大帧。
- 43 段有 66048 字节，够了。余下的 213 段这回都不用交过去。

于是 [net/device.rs](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/net/device.rs#L634-L655) 根据协商结果告诉 [iovec.rs](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/iovec.rs#L392-L402) 至少需要多大空间，后者从头累加，够了就停。网卡懂得协议允许几条链，后者只管从一串长短不一的内存段里截出够用的那一截。**43 是这道题的答案，代码里没有写死 43。**

作者在 m7g.metal 和 m7i.metal-24xl 上用 Linux 6.1 客体测了 256 字节的 UDP 收包。按提交说明，每帧在用户态多花约 55 个 CPU 周期，在内核态少花约 320 个周期，每秒收帧数提高了 8.6% 到 10.7%。同一份记录里，大流量 TCP 和 vsock 没有显著变化。

如果我在写一个批量读取文件的工具，会把这笔账也列上。除了问每次读了多少字节，还要问每次都让下一层检查了多少条记录，其中多少条根本用不到。

<div id="quiz"></div>

## 一帧，几条完成记录？

**第一题。** 取消允许合并缓冲区的特性，保留足够的总容量。没有协商分段卸载，第一条链够放普通帧。故意给 TAP 塞一个比第一条链还长一点的帧，第二条链会接着装吗？

<details>
<summary>找两处对容量的不同要求</summary>

不会。[每条链的最低长度](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/net/device.rs#L438-L453) 和读之前检查的总容量是两个条件。没谈好合并时，传给 `readv` 的范围只覆盖第一条链。[上游特意做了这个测试](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/net/device.rs#L1793-L1822)，过长的帧在这里被截断。旁边[另一条测试](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/net/device.rs#L1781-L1791) 则确认开了合并后，即使限制传给内核的地址数量，最大帧也能完整落下。

</details>

**第二题。** 打开 [rx_retry](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/net/device.rs#L1444-L1498)，读到第 1477 行就停。前三条链分别夹了只读段、长度太短、地址越界，第四条链合法且足够大。一次收包成功，`used.idx` 会从 0 走到几？

<details>
<summary>按链头逐笔核对</summary>

走到 4。前三条各留了一笔长度为零的记录，链头分别是 0、3、4。最后那条的链头是 5，只有它拿到了帧。把这组结果和刚才一帧占两条好链的例子放在一起看，就不容易把完成记录数当成包数了。

</details>

把第七、八课画到同一张纸上，每遇到一次提前返回，就在旁边写下两句话。东西现在归谁保管？哪一个事件能让它继续往前走？特别留意答案落在另一个函数里的地方。真要改动事件循环，那两个函数得放在一起读。

下一课，让宿主上的程序直接和客体里的 Agent 说句话。这回可以先把 `tap0` 放到一边。

[第九课 · vsock](/blog/firecracker-vsock/) · [系列课程表](/blog/firecracker-start/#roadmap) · [全部课程](/tutor/)
