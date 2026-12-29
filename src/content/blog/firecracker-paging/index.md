---
title: "两阶段地址翻译｜客体查四级页表，宿主也查四级，一共查几次？"
description: "用 Firecracker 启动时的 0x9000 算一遍。数清 24 次访问从哪儿来，再换一张 2 MiB 大页，看省下的是哪几次。"
date: 2026-12-30T01:06:12+08:00
authors:
  - maokaihe
tags:
  - Firecracker
  - Linux
  - KVM
  - fully AI
---

<link rel="stylesheet" href="/static/firecracker/reading.css">

<nav class="fc-skip" data-toc-scroll-padding aria-label="Firecracker 概念选读">
  <a href="/blog/firecracker-start/#concepts">概念选读</a>
  <a href="/blog/firecracker-vcpu/">第五课</a>
  <a href="#lab">动手试</a>
  <a href="#followup">再问一步</a>
</nav>

这道题很容易在纸上写成 `4 + 4 = 8`。

在一台 x86 虚机里，程序想读一个字节。客体用四级页表，把虚拟地址翻译成客体物理地址。宿主还有四级页表，负责把客体物理地址翻译成机器上的物理地址。两边都用 4 KiB 页。

为了能在纸上算，先把翻译缓存都盖住，假设映射齐全、权限允许。只数**取页表项**的次数，最后取那个字节另算，更新访问位之类的写操作也先略去。

现在给你客体第一张表的地址 `0x9000`。请读出第一项。

等等。**这是谁的物理地址？**

## 拿到第一项之前，已经查了四次

[Firecracker 给 Linux 准备启动页表的地方](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/arch/x86_64/regs.rs#L258-L282)，用的正是 `0x9000`。它把这个数放进客体的 `CR3`。两台虚机完全可以同时这么干，各自写进去的内容也可以不一样。

假设两台机器用的都是普通私有内存。为了让你能一眼看出区别，我给宿主的页框编了两个号码。

| 哪台机器正在取第一项 | 客体给的地址 | 假设最终要去的宿主物理地址 |
| --- | --- | --- |
| 甲 | `0x9000` | `0x31009000` |
| 乙 | `0x9000` | `0x7a009000` |

CPU 得知道这会儿用哪台机器的第二阶段页表。Intel 管这套机制叫 EPT，AMD 叫 NPT。沿甲的第二阶段页表走四步，才找到 `0x31009000`。现在读一次，终于读到了**客体第一张表的第一项**。

拿 Firecracker 的启动代码举例，这一项是 `0xa003`。去掉低位的标志，下一张表在 `0xa000`。又一个客体物理地址。你知道接下来要算什么了。

## 把刚才那五步再画几遍

先继续算开头的四级小页题。让虚拟地址足够小，每层都取第 0 项。每一行从左往右读，留意最后一行为什么少了一个圆点。

```text
为了读到              查第二阶段页表      读客体页表
客体第 1 项             ○ ○ ○ ○              ●
客体第 2 项             ○ ○ ○ ○              ●
客体第 3 项             ○ ○ ○ ○              ●
客体第 4 项             ○ ○ ○ ○              ●
数据所在的宿主页         ○ ○ ○ ○
```

四个实心点，二十个空心点。合起来 **24 次**。这时才知道那个字节在哪里。要把读数据本身也算上，答案就成了 25。

原来那道加法漏掉了四张客体页表本身也放在客体内存里。要是想对着硬件论文核一遍，可以在 [Bhargava 等人的二维页表遍历图](https://www.cs.columbia.edu/~cdall/candidacy/pdf/Bhargava2008.pdf)里，从客体根表开始，沿着每次进入第二阶段的路径走一遍。

<div id="lab"></div>

## 把客体的最后一张表拿走

现在换回[第五课的实际启动代码](/blog/firecracker-vcpu/#entry)。读到第三级，`0xb000` 里放的是 `0x83`。其中一位告诉 CPU，已经找到了 2 MiB 大页，剩下的低 21 位直接用作偏移。

猜一猜，能省一次还是五次？先只换客体页大小。下面第二个开关会改变**所有**第二阶段遍历的深度，包括用来读客体页表的那几次。

<div class="fc-lab" data-lab="paging" hidden></div>
<noscript>两边都走四级时读 24 个表项。只把客体改为三级，剩 19 个。两边都改为三级，剩 15 个。</noscript>
<script type="module" src="/static/firecracker/systems.js"></script>

被划掉的是一整行。少读一个客体表项，也省去了找它的四次查询。若客体走 `g` 级，每次第二阶段都走 `h` 级，就有 `g × (h + 1) + h` 次。两边都用大页时，是 `3 × 4 + 3 = 15`。

### 那 Firecracker 交给 KVM 的宿主虚拟地址呢？

看[内存槽的四个字段](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/memory.rs#L426-L438)。有 `guest_phys_addr`，有 `userspace_addr`，还真找不到刚才编的 `0x31009000`。

宿主进程通过自己的虚拟地址访问这片内存。KVM 在建立或修补映射时，能根据内存槽找到对应的宿主虚拟地址，进而找到支撑它的物理页。等第二阶段映射建好，CPU 在上图里沿着硬件页表取数。每一行都再走一遍 Firecracker 进程的用户页表，会多算一套。[KVM 对 gva、gpa、hva、hpa 的说明](https://docs.kernel.org/virt/kvm/x86/mmu.html)

实际执行程序时，CPU 还可以在 TLB 里缓存翻译结果，也能复用遍历中间结果。即便真要读一个表项，也可能命中处理器缓存。拿 24 乘一次 DRAM 延迟去预测每条指令的耗时，误差可就大了。[Linux 的页表和翻译缓存说明](https://www.kernel.org/doc/html/latest/mm/page_tables.html)

### 这次没查到，该叫醒谁？

把开头「映射齐全」的条件拿掉。还是同一条读指令，试着分别在图里的实心点和空心点上打个叉。

- 客体自己的表项不允许这次访问。比如进程第一次读一段已经申请、还没实际分配的匿名内存。客体 Linux 可以收到缺页异常 `#PF`，为它建立映射。
- 客体表项允许读，目标也确实是分给虚机的 RAM，但第二阶段映射还没建好。以 Intel EPT 为例，访问可能触发 EPT violation。KVM 可以把映射补上，回去重试。客体程序未必收到缺页异常，Firecracker 的 `KVM_RUN` 也未必返回。
- 客体有意把一个设备寄存器映射进来。这个客体物理地址原本就没对应的普通 RAM 页。沿[第六课的读魔数路径](/blog/firecracker-mmio/#map)，要回到 Firecracker 的传输层拿四字节答复。

[Linux KVM 把这些原因分开列了](https://docs.kernel.org/virt/kvm/x86/mmu.html#reaction-to-events)。所以看见一次 VM exit，先弄清哪一步缺了什么。给设备寄存器补上一张零页，就算读指令能继续，驱动也读不到 `virt` 了。

<div id="followup"></div>

## 再问一步，只给数据换大页呢？

假设客体仍走四级。管理员保证数据那一页的第二阶段只走三级，可客体的四张页表仍在需要走四级的地方。仍用开头的计数方法，会得到 19 吗？

<details>
<summary>只改图的最后一行</summary>

是 **23**。前四行仍各要 5 次，最后一行只要 3 次。上面的第二个开关一次改了五行，这次只改了一行。以后听到「已经开了大页」，还得问一声，谁开的，覆盖了哪段地址？

</details>

再回到 [`0x201234` 那次取指](/blog/firecracker-vcpu/#entry)。如果你能在纸上圈出三个客体页表项，试着也给每一项补上左边那串空心点。
