---
title: "Firecracker 第十课｜Jailer 启动了 Firecracker，自己去哪了？"
description: "两台虚机的配置都写着 /run/agent.sock。沿着一行只返回 Err 的 Rust 代码，看宿主怎样交接文件、身份、CPU 预算和系统调用权限。"
date: 2026-12-29T23:37:00+08:00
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
  <a href="/blog/firecracker-vsock/">第九课</a>
  <a href="#root">找路径</a>
  <a href="#mount">读测试</a>
  <a href="#lab">分职责</a>
  <a href="#quiz">自测</a>
  <a href="/blog/firecracker-snapshot/">第十一课</a>
</nav>

把[上节课](/blog/firecracker-vsock/)的虚机再开一台。调度程序给它们取名 `alpha` 和 `beta`，各用一次 Jailer。两份 vsock 配置一字不差。

```json
{
  "guest_cid": 3,
  "uds_path": "/run/agent.sock"
}
```

两边都能接任务。你去宿主的 `/run` 里找，连一个 `agent.sock` 都没找到。再看进程列表，两个 Firecracker 都在跑，负责隔离它们的 Jailer 却一个都不在。

先找进程。请直接翻到 [Env::run 的末尾](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/jailer/src/env.rs#L790-L795)，看普通启动分支的最后一行。

```rust
Err(JailerError::Exec(self.exec_command(chroot_exec_file)))
```

读 Rust 时习惯了满屏的 `?`，突然见到一个函数走到最后，连个 `Ok(())` 都不给。**成功的那条路去哪了？**

## 同一个 PID，换了一段程序

本课读 [Firecracker 4c4355622](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/README.md)，用 Linux x86_64，先不加 [后台运行和新建 PID 命名空间的选项](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/jailer/src/env.rs#L737-L795)。这两个选项会改变进程关系。

往上翻到 [exec_command](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/jailer/src/env.rs#L567-L583)。它的返回类型是 `io::Error`，末尾调用 `.exec()`。Linux 执行 [execve](https://man7.org/linux/man-pages/man2/execve.2.html) 成功时，当前进程装入新的程序，PID 保持不变。下一段运行的代码已经属于新程序，旧程序再也没有机会返回一个成功值。

所以，如果调度程序看到启动时的 PID 是 8124，稍后看到 8124 在运行 Firecracker，这两次观察可以同时成立。Jailer 把自己换成了 Firecracker。

再往前一行，Jailer 会先把 PID 记进文件。这个顺序很有意思。即使文件写成功了，接下来的 `exec` 仍可能失败。拿到 PID、能连管理 API、能把任务交给 Agent，分别要靠三次不同的观察。

进程换了程序，已经生效的挂载视图、资源限制、所属的 cgroup 都还在。**让内核继续执行限制，启动程序就可以结束自己的工作。** 现在我们来找那两个套接字。

<div id="root"></div>

## 在路径左边写上「谁在看」

假设可执行文件名为 `firecracker`，Jailer 使用[默认基础目录](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/jailer/src/main.rs#L188-L191)。[Env::new](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/jailer/src/env.rs#L173-L196) 检查实例 ID，随后往基础目录上依次拼接可执行文件名、实例 ID 和 `root`。

宿主上的调度程序看到这样一棵树。图中省略了其他文件。

```text
/srv/jailer/firecracker/
├── alpha/root/
│   └── run/agent.sock
└── beta/root/
    └── run/agent.sock
```

对 `alpha` 的 Firecracker 进程来说，第一处 `root` 就是 `/`。对 `beta` 来说，第二处才是。两份配置一样，两次绑定的套接字却在两个目录下。宿主想找第一台，让有权限的客户端连接 `/srv/jailer/firecracker/alpha/root/run/agent.sock`。

这时最容易多画一个文件。还记得第一课 Agent 要读的 `/work/plan.md` 吗？假设它存在客体的根盘里，如果把它画在 `alpha/root/work/` 下面，图就画错了。

- 宿主调度程序准备盘镜像，放到约定的位置。
- Firecracker 进程可能用 `/rootfs.img` 打开它，把它接给虚拟块设备。
- 客体 Linux 识别盘上的文件系统，挂载后，Agent 才能按 `/work/plan.md` 找到文件。

前两个进程可以用不同的路径指向同一份镜像。走到第三步，连负责解释文件名的内核都换了。

## 先做哪一步，取决于下一步还看得见什么

从 [main_exec](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/jailer/src/main.rs#L327-L359) 开始读，试着给每次操作标上它最后还能完成的时刻。

**先处理继承来的东西。** [sanitize_process](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/jailer/src/main.rs#L259-L301) 在解析参数前就清理了环境变量，关掉从 3 开始的继承文件描述符。为什么换了根目录还要关文件？[第三课](/blog/firecracker-boot-source/)讲过，打开的文件可以在原路径发生变化之后继续使用。只检查新目录里有些什么，会漏掉进程已经拿在手里的东西。这里还留着标准输入、输出和错误输出，调度程序得知道这三处接到了哪里。

**趁宿主路径仍然可达，处理外部资源。** [Env::run 的前半段](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/jailer/src/env.rs#L660-L675) 复制可执行文件，按需加入指定的网络命名空间，安装[文件描述符上限和可选的文件大小限制](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/jailer/src/resource_limits.rs#L93-L102)，再按配置设置 cgroup。把设置 cgroup 的代码挪到切换根目录之后试想一下，原先能访问的宿主控制文件，到那时还找得到吗？

**换根，准备设备，最后降权。** [后半段](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/jailer/src/env.rs#L691-L709) 切换根目录，设置 [`/run` 等目录](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/jailer/src/env.rs#L66-L71)的属主，准备 `/dev/kvm`、`/dev/net/tun` 等设备节点。最后回到开头那个 [Command](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/jailer/src/env.rs#L567-L583)，按指定的 UID 和 GID 执行 Firecracker。

看到 `/dev/net/tun` 了？上节课明明没给客体配网卡。这里准备的是宿主进程可用的设备入口。要在客体里看见 virtio-net，还得走[第八课](/blog/firecracker-net/)的设备配置。

<div id="mount"></div>

## 一份很会选测试数据的回归测试

刚才「换根」两个字，略过了这课里最有意思的一次修改。

设想内核文件在另一块文件系统上。硬链接跨不过去，复制一份大镜像又有开销。Linux 允许把一个已有文件挂到另一个路径上，让同一份内容从两处可见。这叫绑定挂载，bind mount。

现在调度程序把真正的内核挂在 `alpha/root/vmlinux.bin` 上。Jailer 换根之后，Firecracker 打开 `/vmlinux.bin`，读到的是挂上去的内核，还是原来那个被盖住的文件？

到 [chroot.rs](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/jailer/src/chroot.rs#L19-L62) 找答案。虽然函数叫 `chroot`，里面做了好几件独立的事。

1. `unshare(CLONE_NEWNS)` 让进程有自己的[挂载命名空间](https://man7.org/linux/man-pages/man7/mount_namespaces.7.html)。起点是原有挂载列表的一份副本。它还递归调整挂载传播关系，限制这边发生的挂载变动向外传播。
2. 把准备好的目录绑定挂载到它自身，让它成为挂载点。这里用了 `MS_BIND | MS_REC`。关键是递归，把目录下已经存在的子挂载也带过来。
3. 用 [pivot_root](https://man7.org/linux/man-pages/man2/pivot_root.2.html) 切换根挂载，显式回到新的 `/`，随后[分离旧根挂载并清理临时目录](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/jailer/src/chroot.rs#L64-L100)。

[2019 年的修复 bfaf26c](https://github.com/firecracker-microvm/firecracker/commit/bfaf26c7f68fec9fdccbd7ef65971a280d28a91f) 同时改了传播方式和第 2 步的递归标志。两处看上去都在调 `mount` 的参数。读代码时可以分开问，**切换当时，哪些挂载要跟过来？此后，一边的变动可以往哪边传？**

[后来补的回归测试 e04e55f](https://github.com/firecracker-microvm/firecracker/commit/e04e55f53a25c7cf878a21b0f635a9d22cb4f3c5) 专门检验了第一个问题。它把 `vmlinux.bin` 和 `rootfs.img` 的底层文件都做成空的，启动 Jailer 之前把真文件挂上去，再通过 API 配置虚机，最后验收客体能否启动并通过 SSH 执行一条命令。

我最喜欢[测试中间的两行注释](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/tests/integration_tests/security/test_jail.py#L245-L278)。仓库里原本有现成的 `basic_config()`，作者偏要手动发几次请求。原来那个方便的函数会帮忙把真文件硬链接进去，恰好有可能掩盖挂载丢失的问题。

下次测试「程序有没有读到指定的配置」时，也可以这么选数据。让默认位置和指定位置的内容产生明显不同的结果。再查一遍测试框架，看它会不会好心把两份内容填成一样。

<div id="lab"></div>

## 限制 Firecracker，应该改哪里？

调度程序里有人提出，既然已经给各台虚机分开了根目录，能不能顺便让 `alpha` 少用一点 CPU？

先选一个你要解决的问题，看看相关的代码归谁管。

<div class="fc-lab" data-lab="jailer" hidden></div>

<noscript>读取 /kernel 失败，先查新根下的文件和运行身份。限制 CPU 时间，查宿主 cgroup。分开网络栈，要预备网络命名空间并传给 Jailer。按线程限制系统调用，读 Firecracker 的 seccomp 安装点。</noscript>

<script type="module" src="/static/firecracker/course.js"></script>

**看得见，还要读得了。** 在 `alpha/root` 下看见 `kernel`，只能证明你当前使用的宿主账号可以找到它。核对一次 Firecracker 降权后的身份，以及这个身份对目录的搜索权限和对文件的读权限。遇到可写块设备，后端还需要相应的写权限。[生产环境指南](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/prod-host-setup.md#L109-L133)建议每个实例使用单独的非特权 UID 和 GID。Jailer 信任调用者提供的输入。可执行文件、基础目录、命名空间路径及其父目录的可信性，都要由运行平台保证。

**分开根目录，网络栈仍可能共用。** 这里的 `agent.sock` 是按文件路径寻址的 Unix 套接字。想把宿主侧的 TAP、路由和防火墙规则分开，还要给实例准备独立的[网络命名空间](https://man7.org/linux/man-pages/man7/network_namespaces.7.html)。[join_netns](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/jailer/src/env.rs#L556-L565) 打开 `--netns` 指定的路径，用 `setns` 加入已有的命名空间。前面那一步 `CLONE_NEWNS` 名字很像，管的是挂载。

**两个 vCPU，也可以共用半个 CPU 的时间预算。** 假设宿主启用了相应控制器，调度程序明确[选择 cgroup v2](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/jailer.md#L39-L51)，把 `alpha` 放进专用组。这一版 Jailer 的参数默认值还是 v1。读 [setup_cgroup_conf](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/jailer/src/cgroup.rs#L476-L496) 会发现它把同一批配置遍历两遍，先写完所有控制值，再把进程加入组，免得入组时依赖的配置还没齐。

假设普通公平调度下，组里的 [cpu.max](https://docs.kernel.org/admin-guide/cgroup-v2.html) 是 `50000 100000`，并且没有额外突发额度。每 100 毫秒一个周期，整组共用 50 毫秒 CPU 时间。理想情况下，两个 vCPU 线程在两颗核上同时忙 25 毫秒就能用完。实际还有同组的 VMM 等线程也要用这份预算。观察到客体有两颗 CPU，推不出宿主承诺了多少算力。

**还有一件事得等 Jailer 消失以后再做。** 打开 [API 线程](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/firecracker/src/api_server/mod.rs#L75-L83)、[vCPU 线程](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vcpu.rs#L217-L238)和 [VMM 事件循环前](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/firecracker/src/api_server_adapter.rs#L267-L282)的代码，都能找到 `apply_filter`。Firecracker 知道各个线程接下来要做什么，可以在恰当的时刻[安装各自的 seccomp 过滤器](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/seccomp.rs#L95-L138)。

这里过滤的是宿主线程发给宿主内核的系统调用。客体 Agent 调用 `open` 时，先接手的是客体 Linux。若它需要读盘，沿着块设备请求走到宿主，后端线程涉及的宿主系统调用才会受相应过滤器约束。[Linux 的 seccomp 文档](https://docs.kernel.org/userspace-api/seccomp_filter.html)也专门提醒，系统调用过滤只能承担隔离工作的一部分。

## 还差一个没写进 Jailer 的函数

如果让你在 `Env::run` 后面补一个 `cleanup()`，等虚机结束时卸载镜像、回收临时目录，会发生什么？

回头看开篇的 `Err`。成功之后，那个调用点根本就没了。

所以我会在**调度程序**里给每个实例记一张小表。申请到一项资源就记一项，连启动到一半出错的实例也记。比如 `alpha` 的记录可以这样写。

| 资源 | 退出后谁处理 |
| --- | --- |
| 共享的只读内核 | 镜像库保留原件 |
| 本次建立的绑定挂载 | 调度程序先卸载 |
| 本次创建的可写临时盘 | 按任务的保留策略处理 |
| 专用目录、网络和 cgroup | 确认不再使用后分别回收 |

先确认实例已经停止，再按依赖关系清理。回看回归测试的 `finally`，它特意把卸载放在测试框架删除目录之前。若某一步没成功，保留记录，下一次只回收确认已停用、仍然存在且归这个实例管理的资源。[Jailer 的使用说明](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/jailer.md#L274-L294)把收尾工作明确留给了调用者。

这是一条能直接带回自己项目的经验。设计隔离环境时，在每个「创建」旁边补上「谁会活到可以把它收走的那一刻」。如果答案是马上就要被替换掉的启动程序，最好现在就改。

<div id="quiz"></div>

## 自测，调度程序中途重启了

它恢复后只找到两样东西，一份 `alpha` 的 PID 文件，以及宿主 `/srv/jailer/firecracker/alpha/root/run/agent.sock` 这个路径。现在可以把下一份任务发给 Agent 吗？能直接删掉整个目录重建吗？

<details>
<summary>先写下还想取得的三份证据</summary>

先通过进程管理器核对当前实例身份和存活状态，旧 PID 可能被复用。再确认管理 API 所见的虚机状态。最后验证任务通道和 Agent 的应用层就绪消息，路径仍在并不代表还有人监听。还得对照调度记录核实上一份任务的结果，决定下一步能否派发。

两样东西也都不能证明实例已经停止。回收前应检查实例及其资源归属、挂载和持久化要求，避免把仍在使用的资源或要保留的数据一起清理掉。

</details>

回到电脑前，可以用这两条只读查询，一条找交接点，一条找回归测试。试着给测试里的每一个准备动作找出对应的清理者。

```sh
cd ~/firecracker
git grep -n 'exec_command' \
  4c4355622 -- src/jailer/src/env.rs
git show --stat e04e55f53
```

假设你保留了客体的内存和设备状态，准备换一台宿主恢复。那份记录里会有宿主的挂载吗？恢复时还欠客体一次中断，谁来补？[第十一课](/blog/firecracker-snapshot/)接着找答案。

[再分一次职责](#lab) · [系列课程表](/blog/firecracker-start/#roadmap) · [全部课程](/tutor/)
