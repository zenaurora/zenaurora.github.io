---
title: "内存屏障｜队列里有活，为什么两头都睡了？"
description: "把 Firecracker 和 Linux 驱动各缩成两次读写。试一遍六种交错，看看重复读取、内存屏障和通知分别防住了什么。"
date: 2026-12-30T01:09:01+08:00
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
  <a href="/blog/firecracker-block/">第七课</a>
  <a href="#lab">动手试</a>
  <a href="#followup">再问一步</a>
</nav>

给你一段能跑很久的设备代码。每次有通知就醒来，把队列里的请求做完，没活就去睡。为了少打扰正在干活的设备，驱动还会看一眼设备留的字条，决定要不要通知。

有一天它卡住了。你把最后一秒的日志排好。

```text
设备   刚做完第七笔，队列空了
驱动   放入第八笔，设备还在忙，省一次通知
设备   留言说下次记得通知我，睡了
```

驱动等结果，设备等通知。第八笔好好地待在内存里。假如这时又来一笔请求，两笔都可能突然做完。

接到这样的故障报告，你会在什么地方多读一次？

## 把「下次」换成具体的数

我们跟的是 VirtIO 的分离式队列，双方谈好了 `EVENT_IDX`。一轮只加一笔，计数从 7 到 8，暂时离绕回还远。纸上只记两格共享内存。

| 变量 | 谁写 | 眼下的值 |
| --- | --- | --- |
| `avail.idx` | 驱动写，告诉设备已经放进几笔 | 7 |
| `avail_event` | 设备写，告诉驱动该在哪一步通知 | 6，上一次留下的 |

设备自己也有个 `next_avail = 7`。它刚追平驱动。现在准备把 `avail_event` 从 6 改成 7，意思是「下次从 7 往前走的时候叫我」。

为什么写 7，不写 8？看 [Linux 的 `vring_need_event`](https://github.com/torvalds/linux/blob/v6.18/include/uapi/linux/virtio_ring.h#L218-L230)。这一小步里，驱动要判断门槛是否落在左闭右开的区间 `[7, 8)`。读到 6 就省，读到 7 就发。沿用源码里的无符号减法也能算。

```text
读到 6      8 - 6 - 1 < 8 - 7      1 < 1，不发
读到 7      8 - 7 - 1 < 8 - 7      0 < 1，发
```

## 写完「叫我」，回头看一眼

[Firecracker 的 `try_enable_notification`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/queue.rs#L607-L636) 先看队列长度。还有工作就继续干。真正有意思的是长度已经为零之后的三行。

```rust wrap
self.used_ring_avail_event_set(self.next_avail.0);
fence(Ordering::SeqCst);
Ok(self.next_avail.0 == self.avail_ring_idx_get())
```

第一行写 7。最后一行**再读一次**驱动的进度。把这行塞回开头的日志，它会看到 8。函数返回 `false`，[调用者](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/queue.rs#L507-L519)就去取第八笔。

现在让驱动晚一点，等设备连第二次检查都做完才放请求。两次都只读到 7，设备睡了。这回怎么办？

这次轮到驱动看见新值。打开 [Linux 的 `virtqueue_kick_prepare_split`](https://github.com/torvalds/linux/blob/v6.18/drivers/virtio/virtio_ring.c#L720-L745)，它在公布新进度后也放了一道 `virtio_mb`，随后读 `avail_event`。读到 7，就该通知。通知先于线程真正睡着也没关系，[普通 eventfd 会保留计数](/blog/firecracker-eventfd/)。

<div id="lab"></div>

## 试着排出两边都读到旧值的顺序

给四个动作取四个短名字。设备写门槛 **A**，复查进度 **B**。驱动发请求 **C**，查门槛 **D**。从设备第一次看到空队列之后开始，假设有一条双方都认可的时间线，A 在 B 前，C 在 D 前。一共只有六种排法。

先找 `CDAB`，再去掉复查。这次哪一笔被落下了？换到 `ACBD`，看双方会不会同时做出反应。去掉 B 时，字母仍留在原位供对照。

<div class="fc-lab" data-lab="barriers" hidden></div>
<noscript>CDAB 时驱动不发通知，设备复查看到 8。删掉 B 就漏掉第八笔。ABCD 时设备复查仍见 7，驱动发通知。ACBD 时双方都看到了新值。</noscript>
<script type="module" src="/static/firecracker/systems.js"></script>

能不能把 B 放在 C 前面，让设备以为没活，同时把 D 放在 A 前面，让驱动认为不用通知？

顺着你刚才提的要求写，就会得到 `A → B → C → D → A`。绕了一圈。任何一条从左到右的时间线都办不到。多发一次通知倒有可能，下一轮醒来发现队列空了，照常处理就好。

### 既然排不出来，为什么还要那行 fence？

因为刚才悄悄给了自己一个很强的条件。我们把两个 CPU 的操作排在同一条线上，默认写完自己的格子，再读另一格时，能按这个顺序谈论双方看到了什么。源码中写在前面，本身并不能给出这项保证。比如一次写还留在本核的写缓冲里，后面一次对别处的读就可能先拿到值。两边都这么做，就有机会各自读到旧值。[Linux 对内存访问排序的说明](https://docs.kernel.org/core-api/wrappers/memory-barriers.html)

回头看刚才两侧各自的屏障。这里要约束的是**先写自己的进度，再读对方的进度**。网页排的是遵守顺序的交错，没在浏览器里模拟硬件重排。把复查删掉，哪怕每一步都严格按顺序发生，开头那份日志仍然成立。

还有一组更容易混淆的屏障。[驱动填好槽位再更新索引](https://github.com/torvalds/linux/blob/v6.18/drivers/virtio/virtio_ring.c#L675-L686)，[设备看到进度再读链头](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/queue.rs#L526-L542)。这两处关心的是看见 8 之后，能不能读到第八笔的内容。上面那场比赛关心的是有没有人醒着去读。排查时，可以先问一句，卡住的时候处理线程在睡觉，还是已经取到了一个奇怪的链头？

<div id="followup"></div>

## 再问一步，能把两套函数合并吗？

同一份文件里还有个 [`enable_notification`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/queue.rs#L643-L655)。它只写了一次，再放一道 `Release` 屏障。没有复查。能拿它替掉上面那三行吗？

<details>
<summary>先读第 646 行写的前提</summary>

只有在驱动得先看到设备的完成更新，才能继续添加描述符时，才可以利用这个额外顺序。一般队列允许驱动趁设备忙的时候添活，开头那条时间线仍有机会发生。

[上游单元测试](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/queue.rs#L1718-L1747)能核对有活时返回 `false`、消费之后写入新门槛这两个分支。它顺序地改一条队列，不会替我们跑遍两个 CPU 的交错。

</details>

[回第七课](/blog/firecracker-block/#wrap)把方向反过来，试试由设备发布两份结果，驱动决定什么时候希望收到中断。
