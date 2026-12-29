---
title: "Firecracker 第十二课｜Agent 已经做完了，宿主为什么又派了一次？"
description: "让 Agent 读完第一课的那行文件，故意丢掉最后一封回信。用两次消息重放、一个 SQLite 小实验和一段真实的回收代码，设计一次可以中途失败的沙箱任务。"
date: 2026-12-29T23:39:00+08:00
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
  <a href="/blog/firecracker-snapshot/">第十一课</a>
  <a href="#map">全图</a>
  <a href="#trace">跟一轮请求</a>
  <a href="#lab">丢一次回信</a>
  <a href="#crash">中断提交</a>
  <a href="#review">自测</a>
  <a href="/blog/firecracker-start/#roadmap">课程表</a>
</nav>

[第一课](/blog/firecracker/)交给 Agent 的活儿很简单。读出 `/work/plan.md` 的第一行。

现在文件读完了，第一行只有五个字母。

```text
build
```

Agent 把这五个字母发回去，等宿主回一句「收到了」。连接断了。

你值班时看到两份日志。一份在客体里，最后一行是「结果已发出」。另一份在宿主的调度程序里，最后一行是「任务 J7 超时」。盯着这两行看多久，都有两种解释。

1. 宿主还没存下结果就崩了。
2. 宿主存好了结果，崩在发确认之前。

你会再开一台虚机吗？

先记住这个问题。今天我们从头搭一遍这套系统，走到断线的地方，再把这两种情况都演一遍。Firecracker 的部分沿用 [4c4355622](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/README.md) 的 x86_64、Linux/KVM 路径。**任务号、重试协议和结果表是这一课自己设计的**。在 Firecracker 的 API 里找不到它们。

<div id="map"></div>

## 先找个地方，存下这五个字母

我希望虚机一用完就能扔掉。于是，唯一一份结果不能放在客体磁盘里。再想一步，Firecracker 进程也会随虚机一起退出。我们得把结果再往外挪一层。

<figure class="fc-source-map" aria-label="宿主通过两条独立连接管理同一台 microVM">
  <div class="fc-common">
    <strong>宿主调度程序</strong>
    <span>保存任务 J7、输入版本、当前轮次、结果和资源清单</span>
  </div>
  <div class="fc-query">
    <span aria-hidden="true">↕</span>
    <strong>管理套接字</strong>
    <small>InstanceStart · GET /</small>
    <span>配置机器、查询状态</span>
    <span aria-hidden="true">↕</span>
  </div>
  <div class="fc-load">
    <span aria-hidden="true">↕</span>
    <strong>任务套接字</strong>
    <small>CONNECT 5000</small>
    <span>交付任务、接收结果</span>
    <span aria-hidden="true">↕</span>
  </div>
  <div class="fc-common">
    <strong>Firecracker 进程</strong>
    <span>API 线程、VMM、vCPU 线程和设备后端</span>
  </div>
  <div class="fc-query">
    <span aria-hidden="true">↕</span>
    <strong>KVM 与客体内存</strong>
    <span>让客体执行指令</span>
  </div>
  <div class="fc-load">
    <span aria-hidden="true">↕</span>
    <strong>VirtIO 块设备和 vsock</strong>
    <span>读盘、传字节</span>
  </div>
  <div class="fc-common">
    <strong>客体 Linux 里的 Agent</strong>
    <span>挂载 /work，打开 plan.md，交回第一行</span>
  </div>
  <figcaption>假设删掉下方这台机器，只剩最上面一行。你还能说出哪轮提交了结果、哪轮的目录还没清理吗？</figcaption>
</figure>

这次把输入单独装盘。第一课把文件放在根盘里，换一份作业要连系统一起打包。现在准备一份可信的只读系统盘，装好 Agent。再把这次作业做成独立的只读镜像，记下版本 `v17`。客体把它挂到 `/work`，临时写入留在自己的 tmpfs。两次执行都读同一版，免得重试时碰巧读到刚改过的文件。

[第三课](/blog/firecracker-boot-source/)还提醒了我们一件事。叫作 `work-v17.ext4` 的文件，里面的字节照样可能变。宿主发布镜像时得核对内容、固定版本并阻止后续写入。只给客体配一个只读块设备，管不到宿主上的其他写入者。

## 开机这件事，得等几次？

先给任务 `J7` 记一笔。输入是 `v17`，当前第 1 轮，结果为空。给这轮分配独立的实例标识，先登记将要使用的资源，再去创建。这样即使进程半路退出，下次还能按登记表查到一座建了一半的沙箱。

**第一次等 Firecracker。** 宿主准备独立的 jail 目录和受限身份，配置 CPU、内存等资源预算，启动并监督进程。镜像、可执行文件、路径和权限都由宿主管理，客体不能指定宿主该打开哪个文件。部署时还要逐项检查[官方对受信输入、UID 和 GID 的要求](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/prod-host-setup.md#L99-L126)。这里每轮都冷启动，避开[第十一课](/blog/firecracker-snapshot/)里复制旧会话的问题。

管理套接字能接收请求后，宿主依次配置 `/machine-config`、`/boot-source`、两块 `/drives/{drive_id}` 和 `/vsock`，最后往 `/actions` 发 `InstanceStart`。这个任务用不着外网，[第八课](/blog/firecracker-net/)里的网卡和 TAP 都省了。

在 [builder.rs](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/builder.rs#L196-L265) 里能认出[第四课](/blog/firecracker-memory/)的内存注册和内核加载。等 [vCPU 恢复执行](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/lib.rs#L527-L536)，[启动请求成功返回](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/rpc_interface.rs#L717-L736)，才有了[第二课](/blog/firecracker-start/)的 `204`。这时客体 Linux 也许连根盘都没挂好。

上游[测试框架里的 start()](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/tests/framework/microvm.py#L1050-L1062) 把这个区别写得很直白。先断言机器是 `Running`，有网卡时再等 SSH。我们要等的服务换成了 Agent。

**第二次等通道。** 宿主连的是这一轮 jail 根目录下的 `run/agent.sock`。在 [Jailer 给进程安排的根目录](/blog/firecracker-jailer/)里，Firecracker 看到的路径是 `/run/agent.sock`。把下面两行写在纸上，每行末尾都有一个换行符。

```text
→ CONNECT 5000
← OK 1073741825
```

[第九课](/blog/firecracker-vsock/)讲过，前一个数是客体监听端口，后一个数是这次连接分到的宿主侧端口，下次可以不同。[Firecracker 规定的握手](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/vsock.md#L77-L88)到这里就结束了。要是客体还没开始监听，宿主可以在启动期限内重连，先别派活。

**第三次等工作区。** 假设 Agent 先开了监听端口，挂载 `/work` 却失败了。这时收到 `OK` 也没法读文件。我们给双方另定几句话。下表把消息字段摊开写，线上约定用一行一个 JSON 对象。

| 方向 | 消息 | 收到后能做什么 |
| --- | --- | --- |
| Agent → 宿主 | `READY v17` | Agent 报告挂载完成。宿主核对预期版本 |
| 宿主 → Agent | `RUN J7 1 v17` | 执行约定的只读操作 |
| Agent → 宿主 | `RESULT J7 1 v17 build` | 宿主尝试登记，仍可能拒绝 |
| 宿主 → Agent | `COMMITTED J7 1` | 这一轮的结果已存好，可以停止重发 |

每台机器只接一轮，只许读那个固定文件的第一行。这里把行长上限定为 4 KiB。传输层给的是字节流，半行要留到下次，两行一起来要分开解码，消息本身也要限制大小和等待时间。

宿主从自己建立的连接查出实例和轮次，再与消息比对。一个客体在消息里填上别人的任务号，不会就此取得提交资格。即使版本、格式全对，也只能说明收到了合乎约定的数据。要证明它真的读过文件，还得另做验证。

<div id="trace"></div>

## 给 J7 开三个窗口，同时盯住它们

宿主刚发完 `RUN`。第一个窗口能看见 `GET /`，第二个窗口追踪 vsock，第三个窗口看块设备。让客体只读一行，先假定缓存未命中，工作盘用默认的单队列同步引擎，传输选 MMIO。把三个窗口里接下来可能出现的动作按顺序排一遍。

| 断点 | 到这里，有什么东西换了人保管？ |
| --- | --- |
| [vsock 的 process_rx](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/device.rs#L170-L223) | 宿主流里的任务字节进入客体给的缓冲区。驱动看到完成进度后才能收走，Agent 还得读完一整行 |
| [磁盘的 process_queue_event](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/worker.rs#L113-L139) | 客体内核解析了路径，驱动交出一条读请求。第六课的 `ioeventfd` 叫醒 VMM 线程，队列里已经只剩扇区、地址等信息 |
| [同步引擎的 read](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/io/sync_io.rs#L169-L189) | VMM 线程请宿主内核把镜像里的字节读进客体内存。完成环还没发布 |
| [块设备发布 used.idx](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/worker.rs#L181-L204) | 驱动可以取回数据。由客体内核满足文件读取，Agent 找到换行符，再编码 `RESULT` |
| [vsock 的 process_tx](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/vsock/device.rs#L229-L259) | 结果往宿主走。哪怕链已归还，仍可能有字节在第九课的 `tx_buf` 里 |
| 宿主调度程序读完一行 | 现在手里有一个候选结果。数据库里仍然可以是空的 |

刻意没有把 `GET /` 塞进这张表。它可以在读盘前来，也可以在读盘中间来。把它放在第三行，假设这次同步读恰好要等 8 毫秒，刚过去 1 毫秒。管理请求已经进了 API 线程，它能马上回答 `Running` 吗？

### 第一课的谜题，还有另一半答案

[解析器](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/firecracker/src/api_server/request/instance_info.rs#L9-L12)把 `GET /` 翻成 `GetVmInstanceInfo`。[API 线程](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/firecracker/src/api_server/mod.rs#L174-L179)发消息、写 eventfd，接着停在 `recv()`。能回答这条消息的[运行期控制器](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/rpc_interface.rs#L845-L847)，此刻和磁盘后端共用同一条 VMM 线程。只算这一次调用的等待，它就还要等大约 7 毫秒。这个数是按题设算的，没算调度和其他事件的耗时。

第一课里，**暂停的虚机能回答查询**。现在，**运行的虚机也可能迟迟不回答查询**。两者都能从 [ApiServerAdapter::run_microvm](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/firecracker/src/api_server_adapter.rs#L68-L107) 里那个 `if paused` 读出来。

- 暂停时，线程进入 [wait_for_request](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/firecracker/src/api_server_adapter.rs#L126-L136)，专门收管理消息，顺手读走这次配套的 eventfd 通知。
- 运行时，线程先跑 `event_manager.run()`。走到 [API 的事件回调](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/firecracker/src/api_server_adapter.rs#L138-L157)，它把消息放在 `self.request`。等事件循环这次调用返回，外面再用 `.take()` 拿走，交给 `handle_request`。

<details>
<summary>都是同一条线程，为什么还要给请求留一个 Option？</summary>

看[提交 7fda54626](https://github.com/firecracker-microvm/firecracker/commit/7fda546268ec103b3e8e01f5615d6cc1cd758e7a)。以前回调里直接处理请求。后来有些请求自己也要改事件管理器，可 `run` 还借着它。把请求先留下来，等这次可变借用结束，再把 `&mut EventManager` 交给[真正的处理函数](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/firecracker/src/api_server_adapter.rs#L111-L124)。多出来的这个槽，解决的是谁在什么时候能改同一个对象的问题。

回到刚才那 8 毫秒。只改第七课的 `num_queues`，显式写 1。同步读的等待移到专用工作线程，VMM 线程就有机会先处理查询。Agent 依旧要等读盘。再让它读一次，假设客体页缓存命中，这张表中间三行都可以划掉，两端的 vsock 和最后的登记仍然要做。

</details>

站在第一个窗口，`Running` 既可能对应还没开始读文件的机器，也可能对应已经在等确认的机器。现在可以关掉这个窗口，去查 J7 自己的那一行了。

## 超时和结果，谁先改掉那一行？

回到开头。假设调度程序重启后，收到一条迟到的 `RESULT`。同时，定时器也醒了，打算把任务发给第二台机器。先查一下数据库，有结果就返回，没有就重试，行不行？

试着在「查到没有结果」和「启动第二轮」之间，塞进一次成功提交。第一轮的结果已经存好了，第二台机器还是开了。

我会把两种决定都写成对**同一行**的有条件修改。结果处理程序想做的事是这样。

```sql
UPDATE jobs SET result = ?
WHERE job_id = ? AND attempt = ?
  AND version = ? AND result IS NULL
```

定时器则要把提交资格交给下一轮。

```sql
UPDATE jobs SET attempt = attempt + 1
WHERE job_id = ? AND attempt = ?
  AND result IS NULL
```

拿手盖住任意一段，假设另一段先更新了这一行并提交。再把手拿开，看剩下那段的 `WHERE` 还能不能成立。

- 结果先到。第一轮把空值改成了 `build`，定时器再来，`result IS NULL` 不成立。
- 超时先到。定时器把轮次改成了 2。第一轮再来，哪怕它交的答案完全正确，`attempt = 1` 也对不上了。

这里有个细节。更新了零行，可能只是第一轮没收到回信，把同一份结果又发了一遍。再读一眼记录。轮次、版本和结果都相同，补发 `COMMITTED`。同一轮却发来不同答案，报 `CONFLICT`，保留原值。任务不存在、轮次或版本对不上，回 `STALE`。

实验用 [SQLite 的写事务](https://www.sqlite.org/lang_transaction.html)，每次先执行 `BEGIN IMMEDIATE`，把[条件更新](https://www.sqlite.org/lang_update.html)和这一轮资源的状态变更放在同一个事务里。**要等提交成功才能往连接上写确认。** 看 Python 代码时，留意 `with transaction(path)` 里面的 `return`。调用者拿到返回值之前，先得走完上下文管理器退出时的那句 `COMMIT`。如果这一步失败，调用者拿到的是异常。

<div id="lab"></div>

## 故意丢一次回信

第一遍，点「提交第一轮」，接着点「第一轮超时」。现在把自己当成等不到回信的 Agent，再交一次。哪一个动作真的改过数据库里的结果？

<div class="fc-start fc-job" data-fc-job hidden>
  <div class="fc-trace"><span>任务 J7</span><samp>输入 v17</samp><button type="button" data-action="reset">重置</button></div>
  <div class="fc-actions">
    <button type="button" data-action="submit1">提交第一轮</button>
    <button type="button" data-action="timeout">第一轮超时</button>
    <button type="button" data-action="submit2" disabled>提交第二轮</button>
    <button type="button" data-action="cleanup" disabled>确认回收</button>
  </div>
  <div class="fc-reply" role="status" aria-atomic="true">
    <samp></samp>
    <strong></strong>
    <p></p>
    <dl>
      <dt>当前尝试</dt><dd></dd>
      <dt>已存结果</dt><dd></dd>
      <dt>待回收</dt><dd></dd>
    </dl>
  </div>
</div>

<noscript>第一轮先提交时，超时处理不会再开第二轮。若超时先把任务交给第二轮，迟到的第一轮结果就不能写入。回收状态另外记录。</noscript>

<script type="module" src="/static/firecracker/sandbox.js"></script>

第二遍，重置。先点「第一轮超时」，再点「提交第一轮」。此刻数据库里还没有答案，为什么连一个正确的 `build` 都要拒收？接着提交第二轮，数数一项已经做完的任务还留下几台机器要收拾。

这张小表只演示两轮。每次点击代表宿主处理一条消息，允许重放旧消息。点「确认回收」代表外部已经核实某一轮的资源都清理干净了。刷新页面会重置状态。

想让记录跨连接留下来，可以[下载 sandbox-job.py](/static/firecracker/sandbox-job.py)，在保存它的目录里运行。

```sh
python3 sandbox-job.py
```

程序只用 [Python 标准库](https://docs.python.org/3/library/sqlite3.html)，在临时目录里为每组实验单独建库，每处理一次消息都重新连接。它没有启动虚机。前三行验证以上两种顺序，再模拟一轮回收迟迟没成功的情形。先看圆括号里的轮次和答案，再看方括号里的资源。

```text
确认丢失 ((1, 'build'), ['pending'])
旧轮迟到 ((2, 'build'), ['pending', 'pending'])
清理重试 ((2, 'build'), ['released', 'released'])
```

试着删掉第一段 SQL 的 `attempt` 条件和对应的参数，再跑一遍。第二个例子里那条迟到的消息，会抢在新机器前面填上空格。**任务号说明大家在做同一件事，轮次决定现在听谁的。**

<div id="crash"></div>

### 让写数据库的进程真的退出两次

前面只丢了一句回复，调度程序还好好地跑着。刚才脚本的最后两行，才是开头那两份日志都解释得通的情形。翻到 [interrupt_worker](/static/firecracker/sandbox-job.py)，看两次退出的位置。

```python
with transaction(path) as db:
    reply = record_result(db, "J7", 1, "v17", "build")
    assert reply == "COMMITTED"
    if before_commit:
        os._exit(41)
os._exit(42)
```

这里特意把一个容易误导人的值留在了断言里。`record_result` 已经算出将来应该回 `COMMITTED`。**连这句断言都通过了，为什么第一份数据库里还是空的？**

`record_result` 改了两处，一处把答案填进 `jobs`，另一处让 `sandboxes` 里的第一轮进入 `pending`。这两笔还在同一个写事务里。第一个子进程用 [`os._exit`](https://docs.python.org/3/library/os.html#os._exit) 直接退出，来不及走出 `with`，连正常的异常清理都跳过。第二个子进程等到 `with` 外面才退出，这次 `COMMIT` 已经完成。两者都没有机会通知 Agent。

父进程等到子进程退出，核对退出码，重新开库看两张表，**记录此时的状态以后**才执行第一轮的超时处理。我在本机运行得到下面两行。

```text wrap
提交前退出 ((1, None), ['active']) RETRY
提交后退出 ((1, 'build'), ['pending']) NO_RETRY
```

仔细看第一行。`active` 是数据库里上一次登记的资源状态，不能据此推断虚机进程此刻还在运行。超时事务提交后，父进程再检查一次，第一轮变成 `pending`，第二轮变成 `active`。若只把结果表放进事务，把清理标记拖到发送确认以后，第二种退出就可能留下一份已完成的任务和一台没人负责回收的机器。

这个实验验证本地 SQLite 在进程退出时的[事务原子性](https://www.sqlite.org/atomiccommit.html)，没有模拟宿主掉电或磁盘故障。若写入者正忙，`BEGIN IMMEDIATE` 也[可能失败](https://www.sqlite.org/lang_transaction.html)。此时连决定都没做出来，应当重新核对记录、在预算内重试登记。把数据库忙解释成 Agent 执行失败，会重新引入开头那个问题。

在这份模型里，一份任务只登记一个结果。两台机器完全可能都读过文件。如果把读文件换成给别人发邮件，拒绝第一轮迟到的回执也收不回邮件。那就得让发送服务也能按稳定的业务标识去重，或者把结果不明的操作交给人核查。不能直接沿用这里的自动重试策略。

如果把结果送到另一个服务，任务表里明明只有一份 `build`，用户的通知栏里却出现了两条。[幂等与重试那篇选读](/blog/firecracker-idempotency/)把这次提交拆到两个 SQLite 文件里，让你能亲手重现这两条通知。

## 结果已经有了，为什么还不能删目录？

在[第五课](/blog/firecracker-vcpu/)里，我们跟着一条线程进出 KVM。现在倒过来看，结束一台机器时谁去等这些线程？

先限定一条正常走完 Rust 收尾代码的路径。假设一条 vCPU 线程已经走到 [Vcpu::exit](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vcpu.rs#L406-L425)。它写退出事件，向响应通道发 `Exited`。然后呢？第 420 行居然又在 `recv()`，只等一条 `Finish`。这里的 `Exited` 表示已经决定退出，这条宿主线程此刻仍然活着。

[VMM 处理退出事件](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/lib.rs#L956-L984)时检查响应通道，调用 [Vmm::stop](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/lib.rs#L792-L798) 记下退出码。去上面刚读过的 [run_microvm 循环末尾](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/firecracker/src/api_server_adapter.rs#L99-L109) 找这个字段的读者，就知道主循环在哪里结束。外层还会[通知 API 线程退出并等待它结束](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/firecracker/src/api_server_adapter.rs#L282-L290)。

那句 `Finish` 藏得更深。等最后一个持有者释放 [Vmm](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/lib.rs#L912-L926)，它调用 [shutdown_vcpus](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vm.rs#L435-L445)。给所有句柄发完 `Finish` 以后，最后只剩一行。

```rust
handles.clear();
```

这里清空向量会逐个调用 [VcpuHandle::drop](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vcpu.rs#L678-L703)。它先把没收完的回信读掉，等发送端随线程退出而断开，最后才 `join`。为什么不直接等 `join`？[提交 a6e2026d8](https://github.com/firecracker-microvm/firecracker/commit/a6e2026d81ee1a13266cd11468ceabdef31f2957)解释了旧实现的问题。一条线程要是始终没有收到 `Finish`，回收就可能永远停在这里。这版给每次接收设了[一秒超时](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vcpu.rs#L39)，超时会触发 panic。它没有承诺一秒内整台机器就能清完。

如果宿主强制结束了整个进程，不能指望这些析构代码都有机会执行。和前面让数据库子进程突然退出的实验一样，负责检查结果的人要活得更久。

这几处都没提我们给 J7 准备的目录。[Jailer 文档](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/jailer.md#L291-L294)把清理留给了调用者。

仓库里有个很好的反例。上游的测试框架一次会建好几台虚机。以前收尾时，假如第一台的 `kill()` 在检查阶段抛错，进程可能还活着，后面几台连清理的机会都没有。测试结束了，共用的 `/srv` 还在被占用。就算删了名字，活进程手里打开的文件仍可能占空间。[那次修复的提交说明](https://github.com/firecracker-microvm/firecracker/commit/e9783a0434caff3137159bc7206c76c8b06057d9)值得单独读一遍。

打开 [MicroVMFactory.kill](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/tests/framework/microvm.py#L1594-L1634)。遇到异常，它先记下来，继续尝试后面的步骤和别的机器，最后才把第一个异常抛出来。这个函数在测试目录里。我们借用它处理故障的顺序，再给自己的调度程序加上重启后还能继续的记录。

1. 一轮交完结果，或被下一轮取代，就把这一轮的资源标为 `pending`。先给正常回信留一个有上限的窗口，不能让不读回信的客体一直占着机器。
2. 宿主按自己保存的实例身份停止并等待进程退出。单独一个可能被复用的 PID，或客体发来的一串路径，都不足以证明资源归属。
3. 确认进程已退出，再清理这轮私有的套接字、挂载、目录和资源组。共享的只读镜像另管。未能核实的项目留在清单上，稍后重试，不耽误别的实例。
4. 核实清理完毕才记 `released`。如果上回删完目录，没来得及写回状态就断电，下次要能识别资源已经消失，也要防止误删同名的新资源。

所以看到 `(2, 'build')` 和两个 `pending`，我会通知调用方来取结果，同时让回收程序继续工作。再派一次任务解决不了磁盘占满的问题。

<div id="review"></div>

## 合上源码，试着找三个断点

**一。** 宿主发出 `InstanceStart` 后自己超时。还没见到 `204`，能直接再发一次吗？

<details>
<summary>先查哪条连接？</summary>

沿管理套接字查 [GET /](/blog/firecracker-start/)，核实原进程和实例。如果已经在运行，接下来等任务通道和应用就绪。查不到就按启动期限和资源清单核实原实例，别从管理请求超时推断机器一定不存在。

</details>

**二。** 第二次读 `plan.md`，五个字母照样回来，却没看到新的块请求。你会先去改哪个设备？

<details>
<summary>把路径、地址、队列分开画</summary>

先查客体页缓存。命中时，[VFS](/blog/firecracker-vfs/) 可以直接交回字节。未命中且需要读盘时，再沿[第六课的通知](/blog/firecracker-mmio/)和[第七课的块请求](/blog/firecracker-block/)追到完成队列。返回结果另走 vsock。能在一条队列上看见流量，不要求另一条队列也有流量。

</details>

**三。** 打算用快照加快下一轮启动。可以把任务表也搬进快照里，少连一次数据库吗？

<details>
<summary>把时钟拨回第一轮试试</summary>

恢复旧快照就可能让客体重新相信自己还在第一轮。决定谁有提交资格的记录必须留在回滚范围之外。恢复后重新建立连接，核对当下身份和输入，再决定是否派活。即便不使用快照，上一轮的进程也可能晚一点才退出，同一条规则仍然管用。

</details>

回到开头那两行日志。现在可以回答了。先查宿主上 J7 的记录。已经有了 `build`，就拿出来，哪怕原来的 Agent 永远听不到那句确认。还没有答案，就让超时处理和迟到的结果去争同一行。谁改成功，谁决定下一步。

第一课，我们把一台机器画在纸上。最后再画一遍，试着用橡皮把整台机器擦掉。纸上该留下的，恰好就是你要在 Firecracker 外面设计的那部分。

画完可以对照[整体架构｜一台 microVM 里，谁在等谁？](/blog/firecracker-architecture/) 把十二课放回一张图里，再沿着一次暂停，检查哪些线程还在改动客体内存。

接着读[番外篇｜工作区搬出虚机后，谁能覆盖 preview.png？](/blog/firecracker-workspace/) 这一次，J7 执行得完全正确。可在它交回结果之前，用户改了输入。

[回到第一课的架构图](/blog/firecracker/#architecture) · [系列课程表](/blog/firecracker-start/#roadmap) · [全部课程](/tutor/)
