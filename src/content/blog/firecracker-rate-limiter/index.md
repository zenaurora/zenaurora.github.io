---
title: "令牌桶与背压｜800 字节过不去，1001 字节反而能过？"
description: "给网卡的字节桶留 600 个令牌。跟着虚拟时钟看 Firecracker 怎样处理超大请求，再把这 600 换成 vsock 的可用额度。"
date: 2026-12-30T01:11:54+08:00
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
  <a href="/blog/firecracker-net/">第八课</a>
  <a href="#lab">动手试</a>
  <a href="#followup">再问一步</a>
</nav>

给虚拟网卡配个特别小的限流器。桶最多装 1000 个令牌，一秒补满。每收一个字节花一个令牌，操作次数不限，也没有额外的初始额度。

刚花掉 400，还剩 600。把时间停在这一刻，分别试着接收三帧。每次都从同一份状态开始，下面用的是交给限流器的完整长度。

| 这次要花多少 | 能马上交给驱动吗？ |
| --- | --- |
| 600 | 能 |
| 800 | 等等 |
| 1001 | 能 |

第三行很容易被当成笔误。还可以把第二行改成 1000，第三行只比它多一个字节，答案照旧。

要是你来写这段代码，拒绝第三行，然后让它等到额度够了再试。它得等多久？

## 这个桶永远装不下 1001

等一天也只有 1000。碰到一项无法拆开的工作，如果唯一的放行条件是 `余额 ≥ 本次开销`，排在它后面的每一帧都得陪它等。

可以拒绝这类配置，可以丢帧，还可以允许这一帧先走，让下一帧多等一会儿。Firecracker 在[这版 `TokenBucket::reduce`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/rate_limiter/mod.rs#L206-L250) 里选了最后一种。读到第 224 行，下面有两个长得很像的条件。把它们并排抄下来。

```rust
tokens > self.budget
tokens > self.size
```

`budget` 是现在能花多少，`size` 是装满以后有多少。第一次碰到余额不够，代码先[按经过的时间补充](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/rate_limiter/mod.rs#L164-L203)。实验里时间没走，仍是 600。

要 800，装得下，只是现在不够。返回 `Failure`，保留这 600。要 1001，连满桶都装不下，于是把余额用完，再算出还欠 `1001 - 600 = 401`。这个桶每毫秒补一个令牌，返回 `OverConsumption(401 ms)`。

打开上一层 [`RateLimiter::consume`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/rate_limiter/mod.rs#L445-L484)，重点看返回的布尔值。两个分支都设了定时器，其中一个却返回 `true`。现在可以解释第三行了。**这一次能过，接下来的请求要等。**

<div id="lab"></div>

## 把时间往后拨 100 毫秒

把两只桶都放回初始状态。操作次数的桶先关着，字节桶没有 [`one_time_burst`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/rate_limiter/mod.rs#L87-L103)。下面每次选择都独立计算，只显示做出本次决定后安排的第一次唤醒。

先把请求从 1000 改成 1001，再固定请求、改变余额。观察定时器的等待时间究竟从哪个数减起。

<div class="fc-lab" data-lab="rate-limiter" hidden></div>
<noscript>余额 600 时，要 1000 会失败，100 毫秒后重试。要 1001 会成功，后续操作先被挡 401 毫秒。满桶时要 1001 只需挡后续操作 1 毫秒。</noscript>
<script type="module" src="/static/firecracker/systems.js"></script>

回到 800。普通失败用的是[固定的 100 毫秒](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/rate_limiter/mod.rs#L20-L26)。假设计时和调度都很准，每次只有这一帧在等。

| 时间 | 做什么 | 看见的预算 |
| --- | --- | --- |
| 0 ms | 第一次试，等 | 600 |
| 100 ms | 处理定时器，再试，仍得等 | 700 |
| 200 ms | 再试，终于可以交付 | 800，花完剩 0 |

有人会把第二行写成 1000。点开[定时器处理函数](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/rate_limiter/mod.rs#L521-L535)，它读出事件，清掉 `timer_active`，根本没给桶加令牌。下一次尝试消费时，才按真实过去的时间计算。若事件循环忙到第 230 毫秒才来，第一次重试就有机会成功。

上游[用假时钟做了个更夸张的实验](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/rate_limiter/mod.rs#L1147-L1167)。满桶时一口气申请 2500。调用成功，过了一秒，处理定时器仍然失败。再拨快半秒才解除阻塞。你能从 `2500 - 1000` 算出两次断言之间为什么恰好差这半秒。

## 还得买一张按次收费的票

现在把操作次数也限制起来。只有一次机会，字节还剩 600。来一帧 800。

[网卡先扣一次操作，再扣字节](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/net/device.rs#L404-L436)。第二次扣不成，代码把第一次退回来。把 `manual_replenish` 遮住，想想第 200 毫秒会怎样。字节够了，操作次数可能还没补上。明明一帧都没交出去，机会却白白用掉了。

在接收路径上，这一帧可能已经从 TAP 读进客体缓冲区。它留在那里，`used_bytes` 记着长度。等[定时器叫醒网卡](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/net/device.rs#L901-L917)，[`resume_rx`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/net/device.rs#L699-L710) 先处理留下的那一帧。再读一次 TAP 就要读到别的帧了。

## 换成连接的额度，也能借 401 吗？

[第九课](/blog/firecracker-vsock/#credit)也会算出一个 600。那是接收端报告的缓冲空间扣掉还没消化的字节。假设宿主想给客体发 1001 字节，包里装得下，连接却只剩 600 字节额度。

看看 [vsock 真正发起读取的那一行](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/csm/connection.rs#L216-L230)。

```rust wrap
let max_len = std::cmp::min(pkt.buf_size(), self.peer_avail_credit());
```

最多读 600。剩下的 401 字节可以留在流里。过了一秒钟，若接收端报告的容量和[转发进度](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/csm/connection.rs#L672-L681)都没变，这一秒不会给连接多腾出一个字节。

这就是背压在这里起的作用。接收方消化得慢，发送方也得慢下来。刚才的限流器则按本地设定的速率分配机会。诊断卡顿时，我会先问该等哪只钟。要是得等对端读走数据，单把重试定时器调快，多半只会多跑几次空循环。

<div id="followup"></div>

## 再问一步，原来那帧 1001，换一个更大的桶呢？

容量改成 2000，两秒补满。速率没变，当前余额仍为 600。现在能立刻过吗？

<details>
<summary>按同样顺序比较两次</summary>

不能。1001 大于余额，却小于容量，走普通失败分支。在理想的 100 毫秒一次重试下，第 400 毫秒还只有 1000，第 500 毫秒才够。同样的每秒速率，只改容量，就能改变这一次的放行顺序。读别的令牌桶实现时，记得单独找它如何处理单次开销超过容量的情况。

</details>
