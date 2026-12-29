---
title: "Firecracker 第二课｜同一条开机请求，为什么只成功一次？"
description: "开机三次，依次收到 400、204、400。沿着 InstanceStart 读几段 Rust，找出配置变成虚机的那一刻，再判断什么时候可以把任务交给 Agent。"
date: 2026-12-29T21:07:00+08:00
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
  <a href="/blog/firecracker/">第一课</a>
  <a href="#lab">动手开机</a>
  <a href="#source">读源码</a>
  <a href="#notes">自测</a>
  <a href="#roadmap">课程表</a>
  <a href="#concepts">概念选读</a>
  <a href="/blog/firecracker-boot-source/">第三课</a>
</nav>

假设你在给编程 Agent 写一个启动脚本。它向 Firecracker 发了开机请求，等了好一会儿，没收到回复。脚本又发了一遍。这回倒是很快，收到了 `400 Bad Request`。

你会把这次启动标成失败，再给 Agent 开一台吗？

先别急。**上一次开机可能已经成功了。**

[第一课](/blog/firecracker/#architecture)里，我们把 Firecracker 画成一个进程。这次把时间拨回到客体 Linux 启动之前。进程已经在听命令了，虚机还没造出来。给同一个进程发三次一模一样的开机请求，看看中间发生了什么。

<div id="lab"></div>

## 先把两次 400 都试出来

宿主机已经支持 KVM，虚机的 CPU、内存大小和根磁盘都配好了。唯独漏了一件事，没告诉 Firecracker 到哪里找 Linux 内核。每点一次「开机」，脚本都会发一条 `PUT /actions` 请求，正文是同一段 JSON。

```json
{
  "action_type": "InstanceStart"
}
```

先点**开机**，再点**查状态**。接着**补上启动源**，点两次**开机**，最后再查一次状态。这是浏览器模拟，假设两个 vCPU 都能正常运行，客体开机后不会自己关机。

<div class="fc-start" data-fc-start hidden>
  <div class="fc-trace"><span>最近三次开机</span><samp aria-live="polite">还没发过请求</samp><button type="button" data-action="reset">重置</button></div>
  <div class="fc-actions">
    <button type="button" data-action="start">开机</button>
    <button type="button" data-action="configure">补上启动源</button>
    <button type="button" data-action="query">查状态</button>
  </div>
  <div class="fc-reply" role="status" aria-atomic="true">
    <samp></samp>
    <strong></strong>
    <p></p>
  </div>
</div>

<script type="module" src="/static/firecracker/start.js"></script>

| 开机请求 | 响应 | 紧接着查 `GET /`，看 `state` |
| --- | --- | --- |
| 第一次，缺启动源 | 400 | `Not started`，还可以补配置 |
| 第二次，已补齐 | 204 | `Running`，虚机开始运行 |
| 第三次，原样重发 | 400 | `Running`，原来的虚机还在 |

只抄下两行 `400 Bad Request`，你就丢掉了这次排查最有用的信息。翻到 [Actions 文档](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/api_requests/actions.md#instancestart)，作者把限制写得很仔细。开机只能**成功**一次。第一次失败没用掉这次机会。

<div id="source"></div>

## 请求进了 Rust，换了个名字

直接在虚机管理器（VMM）里搜 `InstanceStart`，很容易跟丢。这个名字只跟到 HTTP 接口附近。在 [actions.rs](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/firecracker/src/api_server/request/actions.rs#L29-L56)，解析器把 `ActionType::InstanceStart` 翻译成了 `VmmAction::StartMicroVm`。三个请求走到这里，一模一样。

接下来在 [rpc_interface.rs](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/rpc_interface.rs#L468-L534) 里搜 `StartMicroVm`，你会找到两处处理它的代码。先留个书签。

API 线程把动作放进一条消息通道，向 `eventfd`（Linux 内核维护的一个事件计数器）写入 1，再从另一条通道等回复。把这两样东西分开记就够了。**消息里写着要做什么，计数器只用来通知有事要做。** 开机前，VMM 线程先取消息，再读掉相应的通知。[发送的一端](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/firecracker/src/api_server/mod.rs#L174-L179) · [接收的一端](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/rpc_interface.rs#L434-L453)

今天沿着 [4c4355622](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/README.md) 这版源码读，只看用 HTTP 逐项配置、通过 Linux/KVM 冷启动的情形。先把快照和从配置文件启动的分支折起来。

## 第一次，为什么还能补配置？

接请求的叫 `PrebootApiController`，开机前的控制器。它手边有两样东西。

- `vm_resources` 保留前几次请求准备好的资源，比如内存大小和根磁盘。
- `built_vmm` 用来交出组装完成的虚机管理器。这里用了 Rust 的 `Option`，没造好时是 `None`，造好后是 `Some(vmm)`。

[开机前的循环](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/rpc_interface.rs#L427-L464)有二十多行。把循环体暂时折起来，先看条件。

```rust wrap
while preboot_controller
    .built_vmm.is_none()
{
    // 收请求，处理，回信
}
```

只要手里还没拿到做好的 VMM，就继续接请求。循环里还留着一个遇到致命错误就提前退出的出口，稍后会用到。

第一次开机，控制器[调用 `start_microvm()`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/rpc_interface.rs#L531)，把现有资源交给组装函数。它很快在 [builder.rs](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/builder.rs#L183-L198) 遇到这个检查。为方便阅读，下面把错误名的 `StartMicrovmError::` 前缀省掉了。

```rust wrap
let boot_config =
    vm_resources.boot_source
        .builder.as_ref()
        .ok_or(
            MissingKernelConfig
        )?;
```

这里的 `.ok_or(...)` 把缺少配置的 `None` 变成一个具体的错误 `MissingKernelConfig`。紧接着的 `?` 让函数带着错误提前返回。这时连客体内存都还没分配。仓库里有个[小测试](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/firecracker/src/api_server/parsed_request.rs#L687-L695)，专门核对这个错误会变成 HTTP 400。

回到循环，`built_vmm` 仍然是 `None`，这次也没碰到致命错误。上一次配的根磁盘还在。于是脚本只需要补一条 `PUT /boot-source`，给出有效的内核路径和启动参数。

有个容易错过的细节。配置启动源时，Firecracker 已经在宿主上[打开了内核文件](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vmm_config/boot_source.rs#L96-L125)，并把打开的文件[留在资源里](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/resources.rs#L470-L480)。一会儿开机，读的就是这个文件。

## 第二次，虚机造好了，为什么先暂停？

再按一次开机键。这回有了内核，能往下走了。

[开机函数](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/builder.rs#L455-L472)很短。删去日志、参数和错误转换，剩下的意思大致是这样。

```rust wrap
let vmm =
    build_microvm_for_boot(
        /* 参数略 */
    )?;
vmm.lock().unwrap()
    .resume_vm()?;
Ok(vmm)
```

第一次开机，哪来的「恢复」？

展开第一步，沿着 [build_microvm_for_boot](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/builder.rs#L177-L411) 向下读。沿用刚才的两个 vCPU，先在纸上记四笔。

1. **给客体准备内存。** Firecracker 在宿主进程里分配客体内存，创建 KVM 虚机，把内存区域登记给 KVM。[第 196–217 行](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/builder.rs#L196-L217)
2. **放进内核。** 创建两个 KVM vCPU，再把刚才打开的内核文件里的程序装进客体内存，记下入口地址。这时还没有 vCPU 线程在跑客体代码。[第 249–264 行](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/builder.rs#L249-L264)
3. **接上设备。** 把配置好的根磁盘等设备接入虚机，布置启动时客体要看到的系统信息，组装出 `Vmm`。[第 288–394 行](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/builder.rs#L288-L394)
4. **启动两条宿主线程。** 一条管一个 vCPU。源码在 `start_vcpus` 上方留了句注释，明说线程的初始状态是 `Paused`。[第 401–411 行](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/builder.rs#L401-L411)

第 2 步有了虚拟 CPU，第 4 步才有了驱动它们的线程。即便线程都在了，它们也可以先等着。翻到[线程暂停时执行的函数](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vcpu.rs#L331-L351)，就能看到它在等一条消息。

现在读第二步 `resume_vm()`。Firecracker 给两条线程各发一个 `Resume`，等两边都回了 `Resumed`，才把实例状态写成 `Running`。[等两份回执](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vm.rs#L340-L360) · [改写状态](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/lib.rs#L527-L536)

这样，第一次开机和第一课里按下「继续运行」，就能用上同一段恢复逻辑。这里的 `Paused` 是组装过程中的内部状态，用脚本在开机请求前后各查一次，通常只会看到 `Not started` 和 `Running`。

### 哪一行让开机循环停下来？

前面的 `Ok(vmm)` 回到了[调用它的地方](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/rpc_interface.rs#L717-L736)。有四行值得完整地抄下来。

```rust
.map(|vmm| {
    self.built_vmm = Some(vmm);
    VmmData::Empty
})
```

这里的 [`Result::map`](https://doc.rust-lang.org/std/result/enum.Result.html#method.map) 只在成功时执行花括号里的代码。第一次缺少内核，整段跳过。这次执行了，结果分给两个收件人。

**给自己**，也就是 VMM 线程，留下 `Some(vmm)`。下一次检查 `while` 条件，循环结束，它把手里的 VMM 交给后面的运行逻辑。

**给 API 线程**，送回 `VmmData::Empty`。这表示操作成功、没有正文要回给客户端，HTTP 层把它翻译成 [204 No Content](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/firecracker/src/api_server/parsed_request.rs#L198-L208)。

把 `Some` 和 `Empty` 放在一起读，反而容易记。**宿主手里多了一台机器，客户端收到一封空回信。**

<details>
<summary>如果只等到一个 vCPU 的回执，还能像第一次那样重试吗？</summary>

假设另一个一直没回，等到超时，`resume_vm()` 返回了错误。这次 `built_vmm` 也没有变成 `Some`。光看循环条件，好像又能试一次。

但此时，线程已经创建，设备也已经注册，一条 vCPU 甚至可能已经开始执行客体代码。作者在 [`inspect_err` 里](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/rpc_interface.rs#L727-L735) 专门给这类 `Resume` 错误记下了 `fatal_error`。[循环末尾](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/rpc_interface.rs#L452-L463) 发现这个标记，就带着错误退出。这个进程不会再等你补发开机请求。

</details>

## 第三次，谁说「已经开过机了」？

沿着 [启动函数的返回值](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/firecracker/src/api_server_adapter.rs#L252-L282) 往下走。Firecracker 把刚拿到的 VMM 交给了 [`RuntimeApiController`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/firecracker/src/api_server_adapter.rs#L55-L68)，也就是运行期控制器。

现在对照同一个动作在文件里出现的两个位置。

| 谁收到了 `StartMicroVm` | 它做的事 |
| --- | --- |
| [开机前的控制器](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/rpc_interface.rs#L528-L533) | 调用 `self.start_microvm()`，试着组装并启动 |
| [运行期控制器](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/rpc_interface.rs#L966-L980) | 直接返回 `OperationNotSupportedPostBoot`，开机后不允许再做这件事 |

所以第三次请求连检查内核的机会都没有。HTTP 层照样回了 [400，并把原因放在响应正文里](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/firecracker/src/api_server/parsed_request.rs#L248-L259)。原来那台虚机照常运行。

回到开头。假如脚本把第一次响应弄丢了，随后又收到了 400，我会先保留错误正文里的 [`fault_message`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/firecracker/src/api_server/mod.rs#L197-L199)，再向同一个进程发 `GET /`。[开机前](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/rpc_interface.rs#L502-L505)和[运行期](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/rpc_interface.rs#L845-L847)都能查到状态。写脚本时留意[状态的拼写](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vmm_config/instance_info.rs#L7-L35)，例如 `Not started` 中间有个空格。

还有一步。假如回答是 `Running`，可以让 Agent 去读第一课的 `/work/plan.md` 了吗？

把刚才那两份回执找回来。签字的是两条 **vCPU 线程**。客体里的 Linux、SSH 服务和 Agent 都没有签字。官方示例在发完开机请求以后，还[单独等了两秒才连 SSH](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/getting-started.md#L369-L383)。两秒是示例选的等待时间，换个镜像就未必够。

如果实际任务是读文件，我会让客体里的 Agent 在挂载好工作目录后，先回一条带本次任务编号的就绪消息。宿主在限定时间内收到了，再下发读文件的命令。这样，即使上一次开机的回信丢了，我们也知道这台机器已经能干哪件事了。

<div id="notes"></div>

## 课后笔记与自测

合上源码，试着给下面三行各补一个主语。

- `Some(vmm)` —— **开机前的控制器**拿到了 VMM，可以结束收集配置的循环。
- `204 No Content` —— **管理 API** 告诉调用方，这次操作已成功，没有正文。
- `Running` —— **Firecracker** 记录的虚机状态。要知道客体里的服务能不能接活，还得去问那个服务。

**第一题。** 重置练习，只点「补上启动源」就得到 204。现在查状态会看到什么？回到[练习](#lab)试试。

<details>
<summary>对照源码看答案</summary>

会看到 `Not started`。配置成功也会返回 [`VmmData::Empty`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/rpc_interface.rs#L617-L623)。看到 204，先问问这是哪条请求的响应。

</details>

**第二题。** 已经开过机了，后来又暂停。此时发 `InstanceStart` 会让虚机继续跑吗？

<details>
<summary>查看提示与答案</summary>

想想谁还在接收请求。暂停后，[运行期控制器依然在工作](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/firecracker/src/api_server_adapter.rs#L65-L93)，它会拒绝再次开机。要继续跑，应向 `PATCH /vm` 发送 `{"state":"Resumed"}`。可以回到[第一课的分步演示](/blog/firecracker/#walkthrough)复习。

</details>

**回到电脑前，花一分钟找三行代码。** 下面的命令只读源码，不用启动 KVM。找到第 437、724、978 行，按顺序解释循环为什么能继续、为什么会结束、为什么回不去了。

```sh wrap
cd ~/firecracker
git grep -n -E \
  'built_vmm|StartMicroVm' \
  4c4355622 -- \
  src/vmm/src/rpc_interface.rs
```

<div id="roadmap"></div>

## Firecracker 十二课目录

想先看清整台机器，可以从[架构总览｜一台 microVM 里，谁在等谁？](/blog/firecracker-architecture/)开始。对照运行时架构图，在模拟实验里只改一个磁盘配置，看看七毫秒的等待去了哪里。

接着读 [第三课｜换掉了内核文件，为什么还启动旧版本？](/blog/firecracker-boot-source/) 试着沿一个文件句柄，找出 API、资源管理和内核加载各自做了什么决定。

从开机到回收，每三课画一张图。读到第十二课，再把这四张图拼起来，看看一条任务结束后，哪些东西必须留在虚机外面。

### 第一组｜一台虚机如何装配起来

画清楚配置从哪里来、谁持有资源、谁有权改变虚机状态。

1. [虚机暂停了，谁还在回答请求？](/blog/firecracker/)
2. [同一条开机请求，为什么只成功一次？](/blog/firecracker-start/)（本课）
3. [换掉了内核文件，为什么还启动旧版本？](/blog/firecracker-boot-source/)

### 第二组｜虚机如何执行指令

跟着一个地址穿过内存管理、KVM 和设备模型，区分谁建立映射、谁执行指令、谁处理退出。

4. [给了 4 GiB 内存，为什么能读到 4 GiB 以外的地址？](/blog/firecracker-memory/)
5. [KVM 已经返回了，为什么那条指令还没执行完？](/blog/firecracker-vcpu/)
6. [同一个设备，为什么读寄存器要回 Rust，通知队列却不用？](/blog/firecracker-mmio/)

### 第三组｜不同设备如何共用一套机制

把读盘、发包、传递任务画在一起，标出队列、通知和具体设备后端各自负责的部分。

7. [磁盘读完了，客体为什么还在等？](/blog/firecracker-block/)
8. [网卡已收包，客体怎么还没看见？](/blog/firecracker-net/)
9. [没配网卡，宿主怎么把任务交给 Agent？](/blog/firecracker-vsock/)

### 第四组｜把虚机放进沙箱系统

最后换到设计者的位置，给自己的 Agent 沙箱画出进程、权限、状态和资源回收流程，再把任务超时和结果到达的次序对调一次。

10. [Jailer 启动了 Firecracker，自己去哪了？](/blog/firecracker-jailer/)
11. [虚机已经暂停，快照怎么还会漏掉一次中断？](/blog/firecracker-snapshot/)
12. [Agent 已经做完了，宿主为什么又派了一次？](/blog/firecracker-sandbox/)

### 番外篇｜虚机之外的工作区

[工作区搬出虚机后，谁能覆盖 preview.png？](/blog/firecracker-workspace/) 用户删掉了台灯，旧任务却交回一张亮着灯的图。沿着 Firecracker 和 Bowl 的源码，试着给自己的 Agent 设计一条发布规则。

<div id="concepts"></div>

### 概念选读，换一个条件再答一遍

每篇都能单独读。挑一道你觉得自己会的题，先把答案写下来，再去做文中的实验。读到最后，试试不翻回去，能不能解释改了一个条件以后，结果为什么会变。

| 读到哪里 | 可以先试的题 | 关键词 |
| --- | --- | --- |
| 第一、三课 | [文件名没变，为什么两个程序各读到一个版本？](/blog/firecracker-vfs/) | Linux VFS |
| 第一、五课 | [两字节的程序怎样让虚拟 CPU 跑起来？](/blog/firecracker-kvm/) | KVM |
| 第一、七课 | [读了 4096 字节，为什么完成记录里写着 4097？](/blog/firecracker-virtio/) | VirtIO |
| 第五课 | [客体查四级页表，宿主也查四级，一共查几次？](/blog/firecracker-paging/) | 两阶段地址翻译 |
| 第六课 | [向 0 号队列写了三次 0，怎么读回一个 3？](/blog/firecracker-eventfd/) | eventfd |
| 第六、七课 | [队列里有活，为什么两头都睡了？](/blog/firecracker-barriers/) | 内存屏障 |
| 第七课 | [提交队列和完成队列都空了，为什么还塞不进第三笔读？](/blog/firecracker-io-uring/) | io_uring |
| 第八、九课 | [管道里还剩一个字节，为什么等不到下一次可读？](/blog/firecracker-epoll/) | epoll |
| 第八、九课 | [800 字节过不去，1001 字节反而能过？](/blog/firecracker-rate-limiter/) | 令牌桶与背压 |
| 第十课 | [给虚机加一颗 vCPU，为什么更早用完了 CPU？](/blog/firecracker-cgroup/) | cgroup v2 |
| 第十一课 | [从同一份快照开两台虚机，改一个字节会多占多少内存？](/blog/firecracker-cow/) | 写时复制 |
| 第十二课 | [数据库里只有一个结果，为什么用户收到了两条通知？](/blog/firecracker-idempotency/) | 幂等与重试 |

如果只想沿一条线往下读，我会从 [eventfd](/blog/firecracker-eventfd/) 开始。通知来了去哪里取请求？看完再读[内存屏障](/blog/firecracker-barriers/)，故意漏掉一次唤醒。最后读 [epoll](/blog/firecracker-epoll/)，把故障换成线程醒得太勤。

[再开一次机](#lab) · [回第一课看架构图](/blog/firecracker/#architecture) · [全部课程](/tutor/)
