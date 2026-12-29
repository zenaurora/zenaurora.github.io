---
title: "Firecracker 第四课｜给了 4 GiB 内存，为什么能读到 4 GiB 以外的地址？"
description: "把同一个字节交给内核加载器和 vCPU，看看它们怎样找到同一页内存。用 vm-memory 做一次跨边界写入，再从两次真实提交看懂开机顺序里的耦合。"
date: 2026-12-29T23:23:00+08:00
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
  <a href="/blog/firecracker-boot-source/">第三课</a>
  <a href="#lab">查地址</a>
  <a href="#map">两条路</a>
  <a href="#history">读提交</a>
  <a href="#quiz">自测</a>
  <a href="/blog/firecracker-vcpu/">第五课</a>
</nav>

给一台虚机配 4 GiB 内存。手上有一个客体物理地址，怎么判断这个地址上有没有一字节可读的 RAM？

我的第一反应是把地址和内存大小比一下。假设 `addr` 是 `u64`，`GIB` 表示 1 GiB 的字节数。

```rust
addr < 4 * GIB
```

拿两个地址去试，结果正好全错了。

| 客体物理地址 | 比较的结果和实际情况 |
| --- | --- |
| `0xc0000000`，正好 3 GiB | 比容量小，却没有 RAM |
| `0x100100000`，4 GiB 再加 1 MiB | 比容量大，却读到了数据 |

[第三课](/blog/firecracker-boot-source/)读到 `load_kernel` 时，我们跟着第一个参数找到了内核文件。这一课读第二个参数 `guest_memory`。上面两行算错的原因，就藏在它的类型里。

本课沿用 [Firecracker 4c4355622](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/README.md)，只看 x86_64 上的 KVM 冷启动，给虚机配 `4096 MiB` 普通内存。先不加持久内存设备、内存热插拔或共享内存后端。这里说的容量是给虚机准备的 DRAM，客体 Linux 还会为自己的用途保留其中一些空间。

## 少掉的 1 GiB 去了哪里？

先看 [x86_64/layout.rs](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/arch/x86_64/layout.rs#L95-L117)。32 位地址能表示的最后一个字节是 `0xffffffff`。在这版 Firecracker 里，紧挨着这个上限的 1 GiB 地址范围留给了设备。

设备也需要地址。比如客体驱动想通知一块虚拟磁盘「有新请求了」，可以往约定的地址写一个值。这种用内存地址访问设备的方式叫 **MMIO**。预留一段范围，方便给设备分配地址。里面有些地方暂时谁都没用。

这样一来，4 GiB 的普通 RAM 要分两段摆。

| 客体物理地址范围 | 里面放了什么 |
| --- | --- |
| 0 到 3 GiB 之前 | 低段 RAM，长 3 GiB |
| 3 到 4 GiB 之前 | MMIO 预留区 |
| 4 到 5 GiB 之前 | 高段 RAM，长 1 GiB |

**容量要把两段的长度加起来。判断一个地址有没有 RAM，要看它落在哪一段。** 越过预留区，高段的起点已经到了 `0x100000000`。

在源码里，这件事分给两个模块做。[arch/x86_64/mod.rs](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/arch/x86_64/mod.rs#L117-L163) 决定本架构在哪儿留空，[arch/mod.rs](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/arch/mod.rs#L162-L189) 里的公共函数负责在遇到空洞时切开一段内存，把还没排完的部分交给下一轮。只要请求的内存刚好能塞在空洞之前，就不用再切一段。

<details>
<summary>怎么知道切完以后没有丢掉一页？</summary>

看 [verify_arch_memory_regions](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/arch/x86_64/mod.rs#L579-L619)。这是一段交给 Kani 检查的 Rust 代码。它先约束输入大小，再要求各段长度之和恰好等于请求的容量，同时每一段都避开了预留区。

只验总和还不够。把高段错误地接在 3 GiB 后面，总和依旧是 4 GiB。等客体去写设备寄存器，就会发现那儿也被当成了 RAM。

想读普通单元测试，可以先看 [regions_gt_4gb](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/arch/x86_64/mod.rs#L661-L677)。它特意多要了 `0x8000` 字节，检查第二段从哪里开始、还剩多少容量。

</details>

<div id="lab"></div>

## 把第三课的 0x100000 放进去

现在给这两段 RAM 各分配一块宿主进程能访问的内存。用 A 和 B 表示它们在 **Firecracker 进程里** 的虚拟起始地址。先别给 A、B 填数字，操作系统每次都可能挑不同的位置，也没答应让它们挨着。

假设加载器要写入客体物理地址 `0x100000`，也就是 1 MiB。它落在低段，低段从 0 开始。宿主进程该写的位置就是 `A + 0x100000`。

再算开头的第二个地址。先找出高段起点，再做减法。

```text
  0x100100000
- 0x100000000
-------------
     0x100000
```

所以这回要写到 `B + 0x100000`。两个地址在各自那段里的位置恰好相同。**换了段，起点也要换。**

先点「高段 + 1 MiB」，看看输出里哪个字母变了。再点「低段末字节」，把要写入的内容从 X 换成 XY。

<div class="fc-memory" data-fc-memory hidden>
  <div class="fc-ram-axis" aria-hidden="true">
    <span>0</span><span>3</span><span>4</span><span>5 GiB</span>
  </div>
  <div class="fc-ram-bar" aria-label="客体物理地址分布" role="img">
    <span>低段 RAM</span><span>MMIO</span><span>高段</span>
    <i></i>
  </div>
  <div class="fc-ram-picks">
    <button type="button" data-gpa="0x100000">低段 + 1 MiB</button>
    <button type="button" data-gpa="0x100100000">高段 + 1 MiB</button>
    <button type="button" data-gpa="0xbfffffff">低段末字节</button>
    <button type="button" data-gpa="0xc0000000">MMIO 起点</button>
  </div>
  <label class="fc-ram-address">GPA（十六进制）
    <input type="text" value="0x100000" autocomplete="off" spellcheck="false" autocapitalize="none">
  </label>
  <fieldset>
    <legend>要写入的字节</legend>
    <label><input type="radio" name="fc-length" value="1" checked> X</label>
    <label><input type="radio" name="fc-length" value="2"> XY</label>
  </fieldset>
  <div class="fc-ram-result" role="status" aria-atomic="true">
    <samp></samp>
    <p></p>
  </div>
</div>

<noscript>GPA 0x100000 对应 A + 0x100000，0x100100000 对应 B + 0x100000。从 0xbfffffff 写入 XY 时，只能写入第一个字节 X。</noscript>

<script type="module" src="/static/firecracker/memory.js"></script>

上面的浏览器练习模拟地址查找和一次从字节切片加载的结果。刻度按客体地址画，三角标记指向第一个字节。靠近分界时，相差一个字节的两个位置在手机上几乎重合，要看数字。

### 为什么地址和偏移值得用两个类型？

Rust 代码里有两个容易看混的名字。把刚才的减法写成它们各自的类型，就能看出区别。

- `GuestAddress(0x100100000)` 是客体物理地址，简称 **GPA**。它告诉我们在整台虚机的地址空间里去哪里找。
- `MemoryRegionAddress(0x100000)` 是已经选中高段之后的区内偏移。单拿这个数去找内存，还缺一个起点。

Firecracker 用的 [vm-memory 0.18.0](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/Cargo.lock#L1726-L1729) 里，[find_region](https://github.com/rust-vmm/vm-memory/blob/b6404d240d639a231abcd2b2db5a4b79ca43059c/src/region.rs#L310-L318) 按起点二分查找，再确认地址没越过这一段的末端。[to_region_addr](https://github.com/rust-vmm/vm-memory/blob/b6404d240d639a231abcd2b2db5a4b79ca43059c/src/region.rs#L84-L90) 做减法并检查偏移。把一个 `GuestAddress` 直接交给需要 `MemoryRegionAddress` 的函数，编译器会拦住你。

不过，如果你算对了偏移，却把高段的偏移用在低段，两段都能容下它，类型也帮不上忙。所以 [整张表的 to_region_addr](https://github.com/rust-vmm/vm-memory/blob/b6404d240d639a231abcd2b2db5a4b79ca43059c/src/guest_memory.rs#L344-L350) 会把**区域引用和偏移一起返回**。设计接口时，把需要配对使用的两个值一起交出去，调用方就不用再查一次、再猜一次。

<div id="map"></div>

## 一个字节，两条路

上面算出的是宿主虚拟地址，简称 **HVA**。可 vCPU 在执行客体指令时，根本没见过 Firecracker 进程里的 A、B。它怎么读到刚才写进去的内容？

<figure class="fc-source-map">
  <div class="fc-common">
    <span>同一个客体物理地址</span>
    <small>GPA 0x100000</small>
  </div>
  <div class="fc-query">
    <span>装载内核时</span>
    <a href="https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/builder.rs#L263-L265">load_kernel</a>
    <span aria-hidden="true">↓</span>
    <span>查区域表，算偏移</span>
    <small>A + 0x100000</small>
    <span aria-hidden="true">↓</span>
    <span>宿主页表</span>
    <span aria-hidden="true">↘</span>
  </div>
  <div class="fc-load">
    <span>客体取指时</span>
    <a href="https://docs.kernel.org/virt/kvm/x86/mmu.html">vCPU</a>
    <span aria-hidden="true">↓</span>
    <span>客体页表得出 GPA</span>
    <small>0x100000</small>
    <span aria-hidden="true">↓</span>
    <span>二级地址转换</span>
    <span aria-hidden="true">↙</span>
  </div>
  <div class="fc-common">
    <span>同一份 RAM 中的那个字节</span>
  </div>
  <figcaption>假设客体已启用分页，硬件支持 Intel EPT 或 AMD NPT，期间映射没有变化。图里省略了地址转换缓存。这里选 1 MiB 做例子，真实内核的第一条指令地址由镜像和启动协议决定。</figcaption>
</figure>

把 [builder.rs](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/builder.rs#L196-L265) 摊开来看，登记内存发生在第 217 行，加载内核在第 264 行。为了让右边的 vCPU 日后读得到，Firecracker 先把两段内存的对应关系告诉了 KVM。

### 第一步，谁持有这两段内存？

[VmResources::allocate_guest_memory](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/resources.rs#L655-L694) 把配置里的 MiB 换成字节，请架构模块排出刚才那两段范围。沿本课的[匿名映射分支](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/memory.rs#L1027-L1038)往下走，每一段会得到相应的宿主虚拟内存映射。此时的返回值里有一个 `Vec<GuestRegionMmap>`。

接下来，[register_dram_memory_regions](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vm.rs#L512-L529) 按值接过这个向量，逐个取出区域，给它们分配编号、加上 Firecracker 自己的元数据，再用 `Arc` 共享区域。注册完成后，`KvmVm` 持有一张区域表。

这几行里有两个同名变量，容易看走眼。[第 196 行](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/builder.rs#L196-L217)的 `guest_memory` 是刚分配出来的那批区域，第 217 行已经把它们交出去了。第 263 行又出现一个 `let guest_memory`，这次拿到的是[从虚机借来的整张表](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vm.rs#L584-L587)。

翻到 [vstate/memory.rs 第 38 行](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/memory.rs#L37-L42)，就能看到这张表的真实类型。下面把 `vm_memory` 的类型名先引进来，方便在小屏幕上读。

```rust
use vm_memory::{
    GuestRegionCollection,
};

pub type GuestMemoryMmap =
    GuestRegionCollection<
        GuestRegionMmapExt
    >;
```

后面的加载器可以通过这张表访问内存。它不需要接管映射的生命周期，也不用再读一遍 `mem_size_mib`。

### 第二步，KVM 要知道哪些事？

在 KVM 的接口里，一条这样的登记记录叫内存槽（memslot）。Firecracker 选好槽号，随请求一起提交。看看 [GuestMemorySlot 转成内核参数的几行代码](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/memory.rs#L413-L439)。省略标志位，登记两段 DRAM 的关键信息是这些。

| KVM 字段 | 低段和高段各填什么 |
| --- | --- |
| `slot` | 两个不同的槽号，用来标识各自的登记记录 |
| `guest_phys_addr` | 低段填 0，高段填 4 GiB |
| `memory_size` | 低段填 3 GiB，高段填 1 GiB |
| `userspace_addr` | 低段填 A，高段填 B |

[set_user_memory_region](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vm.rs#L460-L481) 把这条记录交给 Linux 的 [KVM_SET_USER_MEMORY_REGION](https://docs.kernel.org/virt/kvm/api.html#kvm-set-user-memory-region)。你可以把高段那条读成一句话。

> 这台虚机从 4 GiB 开始的 1 GiB RAM，由我这个进程里从 B 开始的 1 GiB 内存提供。

这就够了。之后加载器往 A、B 对应的映射里写内核，无须再给 KVM 传一份内核文件。

<details>
<summary>一段 region 总对应一个 slot 吗？为什么要分两个名字？</summary>

[普通 DRAM 的构造函数](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/memory.rs#L533-L543) 把整段做成一个已接入的槽。只读这几行，两个名字确实显得多余。

再往下看 [热插拔区域的构造函数](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/memory.rs#L545-L564)。它把同一块映射切成多个等长的槽，起初都没接入。需要时，[mem_slot](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/memory.rs#L625-L638) 按编号算出相应的客体起点和宿主切片。

一块映射可以作为整体保留，向 KVM 接入内存时却可以分小段操作。这里分开的是两件事，谁持有这块内存，以及每次交给 KVM 管多大一段。

</details>

### 第三步，先写进去，再取出来

回到图的左边。以普通 ELF 内核为例，Firecracker [调用 ElfLoader](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/arch/x86_64/mod.rs#L512-L518) 时没有指定额外的加载偏移。[linux-loader 0.14.0](https://github.com/rust-vmm/linux-loader/blob/f950496af619300acc40181bb505e6c64c22e4d9/src/loader/elf/mod.rs#L253-L287) 从可加载段的 `p_offset` 找到文件里的字节，从 `p_paddr` 得到要写入的 GPA，再调用 `read_exact_volatile_from`。

这个函数名里的 `read` 是从文件读。字节的去向是客体内存。[vm-memory 按范围取出切片](https://github.com/rust-vmm/vm-memory/blob/b6404d240d639a231abcd2b2db5a4b79ca43059c/src/guest_memory.rs#L658-L690)，[Firecracker 的区域类型](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/memory.rs#L919-L925)把区内偏移交给内部映射。我们在纸上算的 `A + 偏移`，就是这些字节在进程里的位置。

再看右边。假设虚拟 CPU 的指令地址经客体页表翻译后，恰好落在这个 GPA 上。KVM 建立二级映射时，可以根据登记的槽定位对应的宿主虚拟内存，找到支撑它的物理页。映射就绪以后，CPU 可以把 GPA 直接转换到宿主物理地址，简称 **HPA**。[Linux KVM 的 x86 内存管理文档](https://docs.kernel.org/virt/kvm/x86/mmu.html)

于是，正常取指不用每次都切回 Rust 查表。**HVA 帮 KVM 找到该用哪份内存。CPU 取指时走的是客体虚拟地址（GVA）→ GPA → HPA。** 这里也没有要求整段 RAM 在宿主物理内存中连续。

<div id="rust"></div>

## 动手查一次写到一半的错误

回到手机上那次写入。低段的最后一个字节是 `0xbfffffff`。如果我要在那里写入两个字节 `XY`，知道起点能写就够了吗？

我用 Firecracker 依赖的同一版 `vm-memory` 做了个小实验，把 ELF 加载器的输入文件换成两个字节的切片。实验仍然用真实的匿名映射，也调用同一个内存写入接口。

```rust
let mut input =
    b"XY".as_slice();
let result = both
    .read_exact_volatile_from(
        last, &mut input, 2,
    );
```

这里的 `both` 是那张包含高低两段的表，`last` 是低段最后一个地址。程序先在那儿写了一个句点。我在 Mac 上跑完，得到三个可以独立检查的结果。

| 去哪里看 | 实测结果 |
| --- | --- |
| 看返回值 | `PartialBuffer`，要写 2 字节，完成 1 字节 |
| 看内存 | 原来的句点已经变成了 `X` |
| 看输入 | 还剩 `Y` |

[切片迭代器](https://github.com/rust-vmm/vm-memory/blob/b6404d240d639a231abcd2b2db5a4b79ca43059c/src/guest_memory.rs#L523-L545) 先给出低段剩下的一字节。下一次查找才碰到空洞。[外层函数](https://github.com/rust-vmm/vm-memory/blob/b6404d240d639a231abcd2b2db5a4b79ca43059c/src/guest_memory.rs#L658-L690) 核对总数，发现没写够，返回错误。名字里的 `exact` 约束了**成功返回时的字节数**。前面已经写入的字节还在。

这和[上一课的赋值](/blog/firecracker-boot-source/#lab)放在一起读很有用。上一课先把新资源准备好，成功后才替换旧值。这一课直接往目标写，每一步都可能留下结果。两边都有 Rust 的 `Result`，出错后能依赖的状态却不同。

如果需求是「遇到地址空洞时一个字节也别动」，在本例这张固定不变的表上，可以先用 [check_range](https://github.com/rust-vmm/vm-memory/blob/b6404d240d639a231abcd2b2db5a4b79ca43059c/src/guest_memory.rs#L362-L367) 检查整个区间。它能提前查出这个洞。换成从文件读，即使地址全合法，中途也可能读失败。若连这种情况都必须保留旧数据，就得另外设计暂存和提交步骤。

**[下载 Rust 实验工程](/static/firecracker/guest-address-lab.zip)** · [直接读 main.rs](/static/firecracker/guest-address.rs)

解压后进入工程目录。在 64 位 macOS 或 Linux 上，用近期稳定版 Rust 运行下面一行。第一次需要 Cargo 下载依赖。

```sh
cargo run --locked
```

程序为两段映射总共申请 4 GiB **虚拟地址空间**，只触碰少数字节。它还检查两件事。第一，用 [get_host_address](https://github.com/rust-vmm/vm-memory/blob/b6404d240d639a231abcd2b2db5a4b79ca43059c/src/guest_memory.rs#L456-L460) 取得宿主虚拟地址，减去对应的[映射起点](https://github.com/rust-vmm/vm-memory/blob/b6404d240d639a231abcd2b2db5a4b79ca43059c/src/mmap/mod.rs#L149-L159)，确实得到上面算出的偏移。第二，往区域表里加高段以后，原来的表仍只有低段，两张表读到的低段字节却是同一份。实验没有启动 KVM，也没有运行真实内核。

<details>
<summary>为什么新增一段以后，旧表里看不到它？</summary>

看 [insert_region](https://github.com/rust-vmm/vm-memory/blob/b6404d240d639a231abcd2b2db5a4b79ca43059c/src/region.rs#L265-L278)，它复制的是一组 `Arc` 引用，再把新区域加进新表。原表的成员没变，原来那些区域的内存也没复制。

这解释了 [builder.rs 第 219 行的注释](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/builder.rs#L219-L239)。如果本次配置需要热插拔区域，要趁各个使用者还没复制区域表就把它放进去。否则某个设备可能手里一直拿着缺一段的旧表。这里共享了内存，没共享后来对区域列表做的编辑。

</details>

<div id="history"></div>

## 看提交，为什么要把创建 vCPU 往后挪？

现在你知道 KVM 需要先认识这些内存，才能让客体正常使用它们。再问一个只差两个字的问题，必须在**创建** vCPU 之前就登记完吗？

第二课里，创建 vCPU 和让它开始执行隔着好几步。早先的 Firecracker 确实先创建 vCPU，再登记内存。后来作者把这两步换了个顺序。要找原因，得跟到 Linux 内核里。

[提交 0ac6af3b4](https://github.com/firecracker-microvm/firecracker/commit/0ac6af3b4466e62fdd4039ea78a6de30da2e68d0) 同时改了冷启动和快照恢复。提交说明记录了下面这次等待。

1. 创建 vCPU 的路径还会准备中断控制器，在 KVM 的 I/O 总线上登记设备。
2. 自 [Linux 的一次改动](https://github.com/torvalds/linux/commit/7d9a0273c459) 之后，登记设备会启动一段 SRCU 宽限期。通俗地说，要给可能还在读旧数据的那批读者留出退出时间。[Linux 内核关于宽限期的说明](https://docs.kernel.org/RCU/whatisRCU.html)
3. 如果紧接着更新内存槽，这一步可能要等宽限期结束。作者在 `HZ=100` 的宿主上记录了 **20–30 毫秒**。这个数来自提交说明，和具体环境有关。

把内存登记挪到前面，就避开了这次紧挨着的更新。[create_vcpus 的注释](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vm.rs#L230-L240) 还专门记了一条例外，Intel 宿主上，KVM 创建第一个 vCPU 时可能自己加一个 APIC 访问页的槽，仍需等一次。

我觉得更值得抄到设计笔记里的是[下一次提交 95858973f](https://github.com/firecracker-microvm/firecracker/commit/95858973fcb9374e13eeffd3c8172f1935cc1967)。持久内存设备 pmem 也要登记内存槽。把整个设备的接入顺序都提前，可能会改变客体看见的 MMIO 或 PCI 地址。怎么同时满足两个顺序？

翻到今天的 [builder.rs 第 242 行](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/builder.rs#L239-L250)，作者先创建 pmem 设备，办完内存登记。再往下翻到[第 302 行](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/builder.rs#L288-L310)，才按原顺序把设备接到总线上。

这里有两种耦合。宿主内核让「什么时候登记」影响启动耗时。客体看得见的设备地址又约束着「什么时候接入」。把准备资源和正式接入分开，每一步都能放到合适的位置。

<div id="quiz"></div>

## 合上仓库，换两个条件

**第一题。** 把配置改成 3 GiB 加 1 MiB。最后一个 RAM 字节的 GPA 是多少？如果只剩下 3 GiB 呢？

<details>
<summary>对照计算</summary>

多出来的 1 MiB 从 `0x100000000` 开始，终点不包含 `0x100100000`，所以最后一个字节是 `0x1000fffff`。刚好 3 GiB 时，高段消失，最后一个字节是 `0xbfffffff`。

</details>

**第二题。** 向 KVM 登记一段新内存失败，Firecracker 会先让自己的区域表多出这一段吗？

<details>
<summary>去看一条赋值的位置</summary>

[register_memory_region](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vm.rs#L492-L510) 先生成候选表，接着处理各个内存槽，最后才执行 `self.common.guest_memory = new_guest_memory`。如果登记这段普通 DRAM 失败，赋值就不会发生。

把结论限定在这一段上。[外层循环](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vm.rs#L513-L529) 逐段执行，之前成功登记的另一段可能已经加入表里。想知道整次开机失败后谁来释放这些资源，还得往上一层看虚机对象的生命周期。

</details>

**留给自己的一张图。** 画出 `arch`、`VmResources`、`KvmVm`、`linux-loader` 和内核里的 KVM。给箭头标上它们交出去的东西。能把「区域范围」「持有映射的对象」「借来的区域表」「提交给内核的槽记录」分别放对位置，就可以把这页合上了。

[第五课](/blog/firecracker-vcpu/)回到 CPU。普通取指可以一路走到物理内存，无须每次回到 Firecracker。那在一条 vCPU 线程里，哪一行 Rust 会把执行权交出去？它下一次拿回来时，怎么知道客体刚才做了什么？

[再查一个地址](#lab) · [回看两条路径](#map) · [系列课程表](/blog/firecracker-start/#roadmap) · [全部课程](/tutor/)
