---
title: "cgroup v2｜给虚机加一颗 vCPU，为什么更早用完了 CPU？"
description: "两条线程同时跑 50 毫秒算多久？从 Jailer 写入的 cgroup.procs 找到整组线程，再读 cpu.max、cpu.stat 和父组的预算。"
date: 2026-12-30T01:13:03+08:00
authors:
  - maokaihe
tags:
  - Firecracker
  - Linux
  - Sandbox
  - fully AI
---

<link rel="stylesheet" href="/static/firecracker/reading.css">

<nav class="fc-skip" data-toc-scroll-padding aria-label="Firecracker 概念选读">
  <a href="/blog/firecracker-start/#concepts">概念选读</a>
  <a href="/blog/firecracker-jailer/">第十课</a>
  <a href="#lab">动手试</a>
  <a href="#followup">再问一步</a>
</nav>

假设有一台编译用的虚机。只有一个编译进程时，它能连着干活。你给它加了一颗 vCPU，改成两个编译进程，发现一个挺讨厌的现象。两个进程能一起跑一阵，随后又像约好了一样，一起停一阵。宿主上明明还有空闲 CPU。

同事给了你两行配置。

```text
Firecracker   vcpu_count = 2
宿主 cgroup   cpu.max    = 100000 100000
```

只看第二行，两个相等的数，似乎是百分之百。那这个百分之百是谁的？

## 先画两只秒表

把场景简化一下。编译进程一直有活，两条 vCPU 线程能同时占到两颗宿主逻辑 CPU，没有其他线程花时间。先看头 50 毫秒。

```text
墙上的钟       0             50             100 ms
               ├──────────────┼──────────────┤
vCPU 0         ███████████████                 50 ms
vCPU 1         ███████████████                 50 ms
这一组用掉的 CPU 时间                          100 ms
```

[`cpu.max` 的两个数](https://docs.kernel.org/admin-guide/cgroup-v2.html#cpu)单位是微秒。后一个 100000 给出周期，也就是墙上过 100 毫秒。前一个 100000 给出这一组在一个周期里的 CPU 时间预算。一颗跑 100 毫秒，和两颗同时跑 50 毫秒，花掉的预算相同。

于是上图右半段可以出现一次全组节流。即使有别的 CPU 空着，把线程挪到那里，组的余额也不会凭空变多。一个平均利用率数字足以把这个现象藏起来。

<div id="lab"></div>

## 同样一份预算，改成四条线程

下面只算一整个新周期。假设使用 Linux 的公平调度类，能同时跑的线程始终跑满，父级不额外限制，忽略突发额度、分配粒度和其他开销。

先固定 100 毫秒预算，把并行度从一改到四。再给两颗 CPU 的预算，只开一个线程。它能不能在一秒钟里跑出两秒的 CPU 时间？

<div class="fc-lab" data-lab="cgroup" hidden></div>
<noscript>一个周期 100 毫秒，100 毫秒预算可供两条线程一起跑约 50 毫秒，四条约 25 毫秒。200 毫秒预算配一条线程，一个周期仍最多跑 100 毫秒。</noscript>
<script type="module" src="/static/firecracker/systems.js"></script>

这个算式适合找嫌疑，不能拿来预报下一次停顿的精确起点。Linux 会把运行时间分批发给各颗 CPU，本地可能留有余额。父组的额度也可能先耗尽。[调度器文档里的两种节流和局部分配](https://docs.kernel.org/scheduler/sched-bwc.html)

## 预算到底记在谁名下？

回到 Firecracker 的[启动循环](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vm.rs#L299-L314)。每颗虚拟 CPU 都会启动一条宿主线程。客体看到两个处理器，宿主调度器看到两条可能同时运行的线程。连同 API、VMM 和可能存在的块设备工作线程，它们都有机会用到宿主 CPU。

Jailer 是怎么找到这么多条线程的？顺着它设置 cgroup 的代码走，会碰到一个时间上的矛盾。**设置的时候，那些线程还没出生。**

在配置了具体 cgroup 属性的路径上，[`Env::run` 先安排 cgroup](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/jailer/src/env.rs#L664-L695)，然后切换根目录。[`setup_cgroup_conf`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/jailer/src/cgroup.rs#L486-L496) 里有两个循环。先把属性都写好，再放进程进去。看看 [v2 的 `attach_pid`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/jailer/src/cgroup.rs#L452-L484) 取了谁的 PID。

```rust
let pid = process::id();
let location = &self.base.location.join("cgroup.procs");
```

它写自己的。接下来就算[第十课的启动分支](/blog/firecracker-jailer/#pid)又派生子进程，子进程出生时也继承父进程当时所属的 cgroup。换成 Firecracker 程序以后，在普通的进程分组下，新建的线程同样归在这组。这里假设没有别的管理程序再迁移它们。[cgroup v2 的进程归属规则](https://docs.kernel.org/admin-guide/cgroup-v2.html#processes)

这解释了一个容易忽略的故障。上图把 API 线程算作零开销，可它真要回答一次 `GET /` 时也需要运行。如果整组已经被节流，哪怕 API 线程一直闲着，也可能跟着等。只给客体减少一个编译任务，管理请求的尾延迟反而可能下降。这是一个待验证的猜想，下一步去找计数。

## 在宿主上读两遍，隔一秒

假设使用统一的 cgroup v2 层级，在宿主的初始 cgroup 命名空间里，根挂载点是 `/sys/fs/cgroup`。先确认 PID 对应目标 Firecracker，别拿已经退出的启动进程。下面以 3210 为例，只读已有文件。

```sh
pid=3210
cat "/proc/$pid/cgroup"
```

假如得到 `0::/sandbox/alpha`，就沿着这个路径查。相应控制器没启用时，有些文件或字段会缺席。

```sh
group=/sys/fs/cgroup/sandbox/alpha
cat "$group/cpu.max"
cat "$group/cpuset.cpus.effective"
cat "$group/cpu.stat"
sleep 1
cat "$group/cpu.stat"
```

比较两次 [`cpu.stat`](https://docs.kernel.org/admin-guide/cgroup-v2.html#cpu) 的差。假设 `usage_usec` 增加约一百万，`nr_periods` 增加 10，`nr_throttled` 增加 9。这一秒平均用了一颗 CPU 左右，还有反复节流的证据。要解释某次请求的延迟，再把采样区间对齐那次请求。直接把累计的 `throttled_usec` 填进单个请求的耗时里，算不出它究竟等了多久。

若两条线程始终只能排在一颗 CPU 上，先看 [`cpuset.cpus.effective`](https://docs.kernel.org/admin-guide/cgroup-v2.html#cpuset) 和线程亲和性。若只在有邻居抢 CPU 时份额变小，再看同级组的 `cpu.weight`。能去哪儿跑、忙时怎样分、到哪里封顶，这三件事可以同时生效。

<div id="followup"></div>

## 再问一步，给两台机器各写一个 max 呢？

甲乙各有自己的子组，`cpu.max` 都是 `max 100000`。共同的父组却是 `100000 100000`。两台机器各开一个忙线程，能稳定各用满一颗宿主 CPU 吗？

<details>
<summary>再沿路径往上走一级</summary>

不能。两组加起来还得遵守父组的上限。子组有余额，父组用完了，子组照样要等。先核对两台机器在 `/proc/PID/cgroup` 里的实际位置，再逐层读限额和统计。

还有一种情形会更早遇到共用预算。只给 Jailer 指定现有的 `--parent-cgroup`，选 v2 又没传具体 `--cgroup` 属性时，[这段分支](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/jailer/src/env.rs#L238-L251)会尝试直接把当前进程放进那个已存在的组。不能凭两个不同实例名推断一定有两个独立子组。

</details>
