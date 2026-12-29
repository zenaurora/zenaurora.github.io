---
title: "Firecracker 第九课｜没配网卡，宿主怎么把任务交给 Agent？"
description: "宿主请求连接 5000 端口，Firecracker 却回了 OK 1073741825。追着这两个数字，看一条 Unix 字节流怎样接上客体的 VirtIO 队列。"
date: 2026-12-29T23:36:00+08:00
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
  <a href="/blog/firecracker-net/">第八课</a>
  <a href="#route">查连接</a>
  <a href="#lab">换方向</a>
  <a href="#credit">算字节</a>
  <a href="#epoll">追一次唤醒</a>
  <a href="#trait">谁持有队列</a>
  <a href="#quiz">自测</a>
  <a href="/blog/firecracker-jailer/">第十课</a>
</nav>

把[第八课](/blog/firecracker-net/)的虚拟网卡从配置里删掉。今天的 Agent 只读一次 `/work/plan.md`，把第一行回给宿主。文件在客体里，两边都不需要访问互联网。

我们另配一台 virtio-vsock 设备。客体里的 Agent 监听 5000 端口。宿主程序连上一个本地套接字，发出一行，收到一行。假设记录长这样，行尾的换行符省略了。

```text
→ CONNECT 5000
← OK 1073741825
```

我第一次读这个协议，最想改的就是第二行。既然连的是 5000，回个 `OK 5000` 多好，至少能核对一下。

可要是宿主又打开一条连接，也去找 5000 呢？等客体同时给两条连接回信，Firecracker 得知道哪封信该写进哪个套接字。

**这两个数字各是哪一端的端口？** 找到答案，就能画出 VMM 里的连接表。

## 先把两个套接字分开

沿用 [Firecracker 4c4355622](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/README.md)，采用 Linux/KVM、普通 Unix 后端和流式连接。假设客体内核支持 virtio-vsock，Agent 已装进客体。先让宿主的控制程序通过 **管理 API** 发 `PUT /vsock`，正文如下。

```json
{
  "guest_cid": 3,
  "uds_path": "/run/agent.sock"
}
```

配置里只有一边出现了文件名。客体使用 Linux 的 `AF_VSOCK` 地址，里面有一个 CID 和一个端口。CID 标出通信端点，例子里客体是 3，宿主用约定的 2。端口再把连接分给端点内的服务。[Linux vsock(7)](https://man7.org/linux/man-pages/man7/vsock.7.html)

另一边，宿主程序用 `AF_UNIX`，按路径连接。这条路径是 **Firecracker 进程看见的** `/run/agent.sock`。这一课先假设宿主客户端和 Firecracker 看到相同的路径。下一课引入 Jailer 后，得把这个假设改掉。

现在可以关掉刚才发 HTTP 请求的连接了。后面那句 `CONNECT 5000` 要写进 `/run/agent.sock`，千万别写回管理 API。[官方的两端接线图](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/vsock.md#L43-L69)

<details>
<summary>开机前，为什么就能看到 agent.sock？</summary>

从 [set_vsock_device](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/rpc_interface.rs#L652-L658) 顺着配置往下读。[VsockBuilder](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vmm_config/vsock.rs#L96-L127) 构建设备时先创建 `VsockUnixBackend`。这个名字是 [VsockMuxer 的别名](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/unix/mod.rs#L7-L14)，它在[构造函数](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/unix/muxer.rs#L343-L370)里就调用 `UnixListener::bind`。

等 [builder.rs](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/builder.rs#L310-L318) 把设备接进虚机，才有后续客体驱动和应用的事。所以在目录里看见一个文件名，连「客体已经开机」都推不出来。

这里还有一个与[第三课](/blog/firecracker-boot-source/#lab)不同的细节。重新配置启动源时可以先把新文件打开，再替换旧值。重新配置 vsock 时，新旧监听器可能想用同一个路径，所以 `insert` 先取出旧设备，移除原来的套接字路径，再创建新设备。如果后一步失败，旧配置也不会自动回来。

</details>

<div id="route"></div>

## 在 Rust 里追一封回信

从 [unix/muxer.rs 的 local_connect 测试辅助函数](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/unix/muxer.rs#L1091-L1141) 读起。测试代码能看到连接两边，可以先扮演宿主写一行文本，过几行又扮演客体发一个包。我们按这个顺序慢慢走。

### 第一步，先配一对端口

Firecracker 接到宿主连接的时候，还不知道它要找谁。[handle_event](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/unix/muxer.rs#L402-L456) 先把连进来的流记成 `LocalStream`。等流上有数据可读了，再解析 `CONNECT` 里的目标端口，分配本地端口，创建一条连接。

下面是这条连接在 [HashMap 里的键](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/unix/muxer.rs#L56-L62)。我把例子里的数字填了进去。

```rust
ConnMapKey {
    local_port: 1073741825,
    peer_port: 5000,
}
```

这段代码站在宿主一侧看，`local` 是宿主，`peer` 是客体。第一行里的大数是 Firecracker [从专门的一段端口中挑出来的](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/unix/muxer.rs#L689-L702)，这里只举一个可能的值。它与宿主 Unix 套接字的文件描述符无关。

第二条连接也去找 Agent，就可以配成 `(1073741826, 5000)`。客体回包时，源端口都是 5000，**目的端口却各不相同**。[send_pkt](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/unix/muxer.rs#L218-L261) 用它们查回对应的连接。

为什么键里没有客体 CID？看看[构造函数中的 cid 和 conn_map](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/unix/muxer.rs#L345-L369)，这张表属于一个具体的设备实例。要是我们在宿主控制程序里管理一百台虚机，就不能把一百张表的端口对直接混在一起用。至少还得知道这条连接属于哪个实例。

### 第二步，排好请求，等客体给一块地方

刚建好的连接处于 [LocalInit](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/csm/connection.rs#L551-L566)。里面有一项待办 `PendingRx::Request`。光把这项写进结构体，客体还看不到任何东西。

回忆第八课的接收队列，RX 的方向站在**客体**一边看。宿主发来的连接请求，也得由客体接收。

[device.rs 的 process_rx](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/device.rs#L170-L207) 从 RX 队列取出客体提供的缓冲区，交给后端填。轮到这条连接时，[连接状态机](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/csm/connection.rs#L191-L198) 才把待办变成一个 `VSOCK_OP_REQUEST` 包，并开始计时。若客体稍后才补上缓冲区，[RX 队列的事件处理函数](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/event_handler.rs#L48-L65) 会再检查后端有没有待发的包。

这让我读懂了为什么源码里同时有「想发什么」和「往哪里写」两套记录。宿主有事要通知，客体有空间能接，谁先到都有可能。把前一件事记在连接里，后一件事留给队列，任意一边到来都能继续工作。

### 第三步，看看谁写下了 OK

客体侧的 vsock 协议栈接受连接后，通过 TX 队列回一个 `VSOCK_OP_RESPONSE`。[process_tx](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/device.rs#L229-L253) 把包交回后端，[连接状态机](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/csm/connection.rs#L341-L347) 把 `LocalInit` 改成 `Established`。

真正写 `OK` 的地方在另一个文件里。[apply_conn_mutation](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/unix/muxer.rs#L795-L835) 先记住旧状态，调用传进来的操作，再看新状态。如果刚好经历了上面这次变化，就用 `key.local_port` 拼出应答行，写回宿主的 Unix 字节流。

<figure class="fc-source-map">
  <div>
    <small>宿主 → 客体</small>
    <span>CONNECT 5000</span>
    <span aria-hidden="true">↓</span>
    <a href="https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/unix/muxer.rs#L434-L453">LocalInit</a>
    <span aria-hidden="true">↓</span>
    <span>客体 RX 收到请求</span>
  </div>
  <div>
    <small>客体 → 宿主</small>
    <span>客体 TX 回应</span>
    <span aria-hidden="true">↓</span>
    <a href="https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/csm/connection.rs#L341-L347">Established</a>
    <span aria-hidden="true">↓</span>
    <span>OK 1073741825</span>
  </div>
  <div class="fc-common">
    <a href="https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/unix/muxer.rs#L1091-L1141">local_connect</a>
    <span>同一条连接里的往返</span>
  </div>
  <figcaption>先读左列，再读右列。到这里，还没有发送任何任务正文。</figcaption>
</figure>

这个分工很巧。让负责单条连接的代码处理协议状态，让管理所有连接的 muxer 处理宿主握手文本、监听哪些事件、下一轮要问哪条连接。代价是读到 `Established` 赋值时，还得往外找一层才能知道它触发了哪些动作。

<div id="lab"></div>

## 换个方向，5000 要写在哪里？

现在让客体主动找宿主取任务，同样用 5000 端口。先猜一猜，宿主服务该在哪个路径监听？

这次客体直接连接 CID 2、端口 5000。目标端口已经放在 vsock 请求包头里。[handle_peer_request_pkt](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/unix/muxer.rs#L765-L793) 取出它，拼出 `/run/agent.sock_5000`，然后主动去连这个路径。宿主上的服务负责监听带后缀的路径。

回看这个函数开头的范围判断。客体要主动找宿主，能用 1073741825 吗？它正好落进宿主主动连接时分配本地端口的保留区间 `[2³⁰, 2³¹)`，这类请求会收到 `RST`。两种方向共用一张连接表，先把本地端口的用途分开，就不必担心反向请求抢到正在分配的那个端口。

试着切换发起方。假设设备工作正常、连接数量没到上限，监听队列也有空位。这里的「监听」说的是最终接收连接的服务。

<div class="fc-lab" data-lab="vsock" hidden></div>

<noscript>宿主发起时连接 /run/agent.sock，写入 CONNECT 5000，成功收到 OK 和宿主端口，客体无人监听则流关闭。客体发起时连接 CID 2 的端口 5000，后端尝试连接 /run/agent.sock_5000，成功回 RESPONSE，失败回 RST。</noscript>

<script type="module" src="/static/firecracker/course.js"></script>

[客体发起的连接](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/vsock.md#L90-L118)没有前面那行文本 `CONNECT`。如果把两种发起方式画在一张图上，最方便的记法是问一句「谁执行了 Unix 端的 `listen`？」正向是 Firecracker 在等宿主，反向是宿主服务在等 Firecracker。

<details>
<summary>一个宿主服务忙不过来，为什么要测管理 API？</summary>

看[提交 b7081e20f](https://github.com/firecracker-microvm/firecracker/commit/b7081e20f23d99fecdf458601943b0f3672125cd)。当宿主服务还没来得及接收已排队的连接，队列满了，阻塞式连接可能让 VMM 的事件循环也跟着等。另一个毫不相干的状态查询，就会被拖住。

这次改动把连接操作改成非阻塞，失败走已有的重置路径。读[配套的集成测试](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/tests/integration_tests/functional/test_vsock.py#L119-L143)，别只看那个连接被拒绝的断言。紧接着，测试查了 `GET /`，要求它还能按时回答 `Running`。等宿主服务恢复接收能力，测试又传了一段真正的数据。

以后我给事件循环写测试，也会在验证一个操作失败之后，顺手选一个共用循环的无关操作，检查它还走不走得动。

</details>

<div id="credit"></div>

## 通了。能一口气写 4096 字节吗？

宿主这边的任务正文是一段字节。下一只客体 RX 缓冲区还能放 4096 字节的载荷。可是这条连接对应的客体套接字只剩 600 字节可用。一次最多从宿主流里取多少？

找到 [connection.rs 第 226 行](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/csm/connection.rs#L216-L230)。这里取了两个数中较小的那个。

```rust
let max_len = std::cmp::min(
    pkt.buf_size(),
    self.peer_avail_credit(),
);
```

答案是最多 600 字节。这两个数分别回答「这一包有多大地方」和「这一条连接的接收方还吃得下多少」。前者来自这次拿到的设备缓冲区，后者要靠对端报告的容量和转发进度来算。[可用额度的计算](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/csm/connection.rs#L675-L681)

把 600 算出来。假定连接刚建立不久，还没发生计数回绕。`rx_cnt` 是这条连接累计送往客体的载荷字节数。客体报告的接收容量叫 `peer_buf_alloc`，报告已经转交出去、腾出了地方的累计字节数叫 `peer_fwd_cnt`。后两项都在 [send_pkt 进入 match 之前](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/csm/connection.rs#L300-L306)从客体包头更新。

```text
已送出             rx_cnt = 5000
对端已转交    peer_fwd_cnt = 1504
还占着对端的空间              3496
对端容量    peer_buf_alloc = 4096
本次还可发送                  600
```

假设读足 600 字节。[成功分支](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/csm/connection.rs#L243-L256)填入 `OP_RW`，包头的 `len` 写 600，`rx_cnt` 加到 5600。到 [process_rx](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/device.rs#L175-L223)，完成环的 `len` 却写 **644**。因为设备还往这条链里写了 [44 字节包头](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/packet.rs#L176-L179)。流量额度只扣载荷。拿 `644` 去扣，光是多发几个小包，双方就会对剩余空间算出不同的数。

如果下一只 RX 缓冲已经就位，`peer_fwd_cnt` 还没动，下一次可用额度就是 0。此时[连接状态机](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/csm/connection.rs#L216-L230)可以只发一个 `CREDIT_REQUEST`，不从宿主流里读正文。包头里的长度为 0，正常交付给驱动的完成长度仍有 44。再收到客体把进度更新到 2528 的包，就重新腾出了 1024 字节。源码用 `Wrapping<u32>` 计算累计值之差，和[第七课算过的环索引](/blog/firecracker-block/#wrap)一样，计数可以绕回去。这里的 600 若换成第八课令牌桶里的余额，等一会儿就能补，连接的额度却要靠对端报告。[试着给两边的时钟都拨快一秒。](/blog/firecracker-rate-limiter/)

就算队列里还有很多缓冲区，也可能需要先发 `CREDIT_REQUEST` 问这条连接要进度。反过来，额度充足也不会凭空变出客体 RX 缓冲区。

这对应用协议有个直接影响。一次写出去的任务，接收方可能要读好几次。反过来，两条紧挨着的消息也可能一起读出来。用流式套接字时，消息怎么分段要由应用自己约定。[Linux socket(2)](https://man7.org/linux/man-pages/man2/socket.2.html)

<div id="epoll"></div>

## 一条连接不读数据，怎么会拖慢另一块磁盘？

现在反过来，额度很足，客体暂时一条 RX 链都没交。宿主写入四个字节。Firecracker 能知道流上有数据，却没有地方放。一直等到客体补缓冲就行了吧？

看 [VsockMuxer 的 AsRawFd 实现](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/unix/muxer.rs#L282-L318)。上一刻还在讨论几百条连接，这里怎么只交给 VMM 一个文件描述符？

<figure class="fc-source-map">
  <div class="fc-common">
    <span>VMM 线程的事件循环</span>
    <a href="https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/event_handler.rs#L137-L166">register_runtime_events</a>
  </div>
  <div class="fc-query">
    <span>客体交出新缓冲</span>
    <small>RX queue eventfd</small>
    <span aria-hidden="true">↓</span>
    <a href="https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/event_handler.rs#L48-L66">handle_rxq_event</a>
    <span>后端有待发包吗？</span>
  </div>
  <div class="fc-load">
    <span>宿主流上有动静</span>
    <small>muxer 的 epoll fd</small>
    <span aria-hidden="true">↓</span>
    <a href="https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/event_handler.rs#L121-L135">notify_backend</a>
    <span>具体是哪一条连接？</span>
  </div>
  <div class="fc-common">
    <a href="https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/device.rs#L170-L223">process_rx</a>
    <span>一条客体 RX 链，配一份后端待办</span>
  </div>
  <figcaption>内层 epoll 管 Unix 监听器和已连接的流。外层把内层的 epoll 文件描述符也当成一个事件源。两层等待都由同一条线程处理。</figcaption>
</figure>

右边那条路先走。外层醒来，muxer 用超时为 0 的 `wait` 取走一批就绪事件。连接把 `PendingRx::Rw` 记下来。此时有两个队列，名字里都有 RX。设备的 virtqueue 装着客体给的内存，此刻为空。[muxer 的 rxq](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/unix/muxer.rs#L141-L189) 却能存着一个键，让它下回找得到这条连接。四个字节还在 Unix 流里。

如果继续监听这条流的 `IN` 呢？和第八课的 TAP 不同，这里用[电平触发](/blog/firecracker-epoll/#lab)。流一直可读，内层一直报就绪，外层反复醒来。每次都发现没有客体缓冲区。和默认块设备共用一条 VMM 线程时，磁盘事件和管理请求也会受影响。[提交 dde124627](https://github.com/firecracker-microvm/firecracker/commit/dde124627a54dbc9eb420134662eb86f932bbd68)修的就是这段空转。

打开 [get_polled_evset](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/csm/connection.rs#L424-L455)，对照[回归测试里四个字节的去向](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/csm/connection.rs#L1073-L1101)。最难猜的是第三行。

| 时刻 | 还监听这条流的可读事件吗？ |
| --- | --- |
| 连接刚建立，额度足够 | 监听 |
| 宿主写入，已记下 `Rw`，缺 RX 链 | 暂停监听。左边那条补缓冲的路径仍然在 |
| 客体补了链，成功读出四个字节 | 继续暂停。刚才那次读成功了，流里说不定还有第五个字节 |
| 又给一条链，这次读得到 `WouldBlock` | 清掉待办，重新监听。若没有别的包，设备把没用上的链退回 |

这张表第三行可以拿[下一个测试](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/csm/connection.rs#L1103-L1134)来验。作者故意多写一个字节，只给一次可读通知。第一次读满一包，第二次取回那个多出来的字节。第三次才确认暂时读空。假如读成功就清掉待办，第二次取数据得再等一次可读通知。测试只给了一次，正好能区分这两种写法。

### 客体回传结果，宿主一时读不动呢？

让 Agent 给宿主回四个字节，这回卡在 Unix 流的写端。[send_bytes](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/csm/connection.rs#L621-L662)先尝试直接写。假设只写进去一个，`fwd_cnt` 增加 1，余下三个保存到这条连接自己的 `tx_buf`。这时[设备可以归还客体 TX 链](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/device.rs#L250-L259)，即使宿主程序还没读到完整结果。

再来一条结果，能直接写新字节吗？函数开头先看 `tx_buf`。有积压就接在后面，免得越过上一次留下的三个字节。[流重新可写时](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/csm/connection.rs#L465-L495)，连接收到 `OUT`，把缓冲送出去，再按真正写出的字节数增加 `fwd_cnt`。[test_tx_buffering](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/csm/connection.rs#L1370-L1399)把第一次能写的数量压到了零，最后检查了完整的四个字节。

这里藏着第十二课的一道题。哪怕 `tx_buf` 已经清空，宿主进程在读完以后、写数据库以前退出，Agent 又凭什么知道结果登记过了？

## OK 之后，才轮到 Agent

把任务换回第一课的「读出第一行」。我们约定客体服务准备好工作目录后，才发一条应用消息 `READY`。宿主读完握手的换行符，保留同一批读到的后续字节，继续解析这条消息。然后才发出带任务号的请求。

现在有三份证据了。

| 宿主看见什么 | 能据此作什么判断 |
| --- | --- |
| 连上 Unix 套接字 | 已经连到宿主这头的监听端，还没指定客体服务 |
| 读完 `OK 1073741825` | Firecracker 看到 vsock 连接建立。Agent 是否已经准备好读取工作目录，还不知道 |
| 收到约定的 `READY` | 在这个应用协议下，服务声明自己可以接任务。还要等带相应任务编号的结果，才知道这次读取发生了什么 |

`READY` 是我们给沙箱设计的消息。把 [Firecracker 的操作码](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/mod.rs#L64-L77) 翻到底，也找不到它。等到第十二课，我们还要处理一个更麻烦的时刻，客体已经给了结果，宿主来不及确认，连接就断了。

把 `OK` 和 `READY` 连起来，试着在不同位置切开。下面用同一串字节演示应用层读行，切口代表一次 `recv` 返回的位置。宿主每次都把尚未成行的字节留到下一次。

<div class="fc-lab" data-lab="vsock-stream" hidden></div>
<noscript>第一次收到 OK 行和 RE 时，只能确认连接建立。下一次收到 ADY 和换行符，才能拼出 READY。</noscript>

<div id="trait"></div>

## 三种设备都用队列，为什么接口里借不到一整排 Queue？

回头做一次代码评审。第六课的 MMIO 传输层要按队列号读写配置，还得拿到每条队列的 eventfd。要是由你来写公共接口，直接给它一个 `&[Queue]`，让它自己按下标取，行不行？

打开 [`VirtioDevice`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/device.rs#L144-L160)，作者把这几件事拆开了。

```rust wrap
fn num_queues(&self) -> usize;
fn queue_config(&self, index: usize) -> Option<&QueueConfig>;
fn queue_config_mut(&mut self, index: usize) -> Option<&mut QueueConfig>;
fn queue_event(&self, index: usize) -> Option<&EventFd>;
```

先看[网卡](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/net/device.rs#L976-L990)和 [vsock](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/device.rs#L332-L346)。两边的 `queue_config` 连变量名都一样。

```rust wrap
self.queues.get(index).map(|queue| &queue.config)
```

这两种设备手上确实有一整排队列。再看[磁盘的同一个方法](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/device.rs#L887-L926)。这回得先问磁盘正处在哪个阶段。

| 磁盘的状态 | 去哪儿取第 i 条队列的配置 |
| --- | --- |
| `Configuring`，还在配置 | 从第 i 份资源里的队列上借 |
| `Inline`，由 VMM 处理 | 唯一的队列在本地 worker 里，只认下标 0 |
| `Threaded`，每条队列由独立线程处理 | 查留下来的 `active.queue_configs`，要找 eventfd 就去问对应的线程句柄 |

盯着[激活时的两次遍历](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/device.rs#L1002-L1026)。第一遍用 `iter()`，逐条复制 `queue.config`。第二遍换成 `into_iter()`，把每份资源连同队列交给对应的工作线程。走完第二遍，磁盘还能回答「第 1 条队列配在什么地址」。要它借出一整排正在工作的 `Queue`，它上哪儿找去？

翻到改动这段接口的那次提交，看看作者碰到了什么问题。[提交 a56c1f0b7](https://github.com/firecracker-microvm/firecracker/commit/a56c1f0b72f41f98327233f5194069a4773e8997) 换掉的恰好就是返回切片的老接口。那个看起来很省事的签名，要求所有队列连续存放，还得由同一个对象持有。

<details>
<summary>如果第十一课要存快照，直接保存留下来的配置够吗？</summary>

不够。同一块盘刚启动时和做完七笔请求以后，环还在同一个地址，`next_used` 却已经变了。去读[磁盘的 save](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/persist.rs#L85-L100)，在 `Threaded` 分支里找 `WorkerHandle::get_queue_state`。谁拿走了会变的那部分状态，保存时就得找谁取回来。

</details>

<div id="quiz"></div>

## 合上源码，试两道题

**第一题。** 两个宿主客户端同时找客体的 5000 端口。假设客体回了一个包，源端口 5000，目的端口 1073741826。连接表该用哪个键？

<details>
<summary>看一眼 local 的含义</summary>

`local_port = 1073741826`，`peer_port = 5000`。这里的本地一端固定指宿主。包的源和目的却会随着传输方向交换位置。

</details>

**第二题。** 你想让宿主上两个不同的服务分别监听 5000 和 5001，客体主动找它们。需要两台 virtio-vsock 设备吗？

<details>
<summary>重新画出两条路径</summary>

一台就够。两个服务各自监听 `/run/agent.sock_5000` 和 `/run/agent.sock_5001`。客体指定同一个宿主 CID，连接不同端口。可以用仓库里的 [test_peer_connection](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/unix/muxer.rs#L1284-L1312) 对照推演。

</details>

回到电脑前，试着在本地找到那个唯一负责写出 `OK` 的地方，再往上看它是在哪两种状态之间做判断的。

```sh
cd ~/firecracker
git grep -n 'OK {}' \
  4c4355622 -- \
  '*vsock/unix/muxer.rs'
```

[第十课](/blog/firecracker-jailer/)再改一个条件。两台虚机都填了 `/run/agent.sock`，宿主却能分开连接，谁改变了它们眼里的根目录？

[再试一次连接](#lab) · [系列课程表](/blog/firecracker-start/#roadmap) · [全部课程](/tutor/)
