---
title: "Firecracker 第五课｜KVM 已经返回了，为什么那条指令还没执行完？"
description: "跟着一条读指令进出 KVM 三次。看 vCPU 线程怎么响应暂停，为什么一次看似多余的系统调用，决定了快照能不能留下正确的寄存器。"
date: 2026-12-29T23:32:00+08:00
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
  <a href="/blog/firecracker-memory/">第四课</a>
  <a href="#entry">第一条指令</a>
  <a href="#lab">看寄存器</a>
  <a href="#pause">暂停</a>
  <a href="#history">读提交</a>
  <a href="#quiz">自测</a>
  <a href="/blog/firecracker-mmio/">第六课</a>
</nav>

在 Firecracker 的一个测试里，虚拟 CPU 要从设备地址读一个字节。测试故意没接设备，约定由 Firecracker 回答 0。现在它已经把 0 填好了，处理函数也返回了成功。

这时候去读客体的寄存器，看到的却是 `0xa5`。这是执行读指令之前，测试故意塞进去的旧值。

偏偏这时候，有人想暂停虚机，留一份快照。

这次测试对暂停有两个要求。那条读指令得收尾，否则快照里留下的是旧值。紧跟着它的下一条指令还不能跑，否则比你想停的位置多跑了一步。交给 KVM，它能停得这么准吗？

[第四课](/blog/firecracker-memory/#map)解释了客体怎样从 RAM 取指。今天只跟一条 vCPU 线程，看看它什么时候回到 Rust，又为什么得赶紧再回去。用的是 [Firecracker 4c4355622](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/README.md) 的 Linux/KVM 路径，例子选 x86_64，不带调试器。

## 找到真正把 CPU 交出去的那一行

沿着调用链会遇到两个 `run`。读到第一个时，先别急着往下跳，想想它能活多久。

第一个是 [Vcpu::run](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vcpu.rs#L217-L242)。创建线程时，Firecracker 把 `Vcpu` 移交给新线程，自己的手里留一个 [VcpuHandle](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vcpu.rs#L185-L215)。新线程装好信号处理函数，等其他线程就位，然后进这个循环。

```rust
loop {
    state = match state {
        Running => self.running(),
        Paused => self.paused(),
        Finished => break,
    };
}
```

为了看清结构，我省掉了枚举名前缀。这个循环可以活到整条线程结束。刚进来时状态是 `Paused`。[第二课](/blog/firecracker-start/#source)说的那条 `Resume` 消息抵达后，`paused()` 回一份确认，交回 `Running`。下一轮才进 `running()`。

展开 [running()](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vcpu.rs#L244-L275)，里面还有一个循环。它反复调用 [run_emulation()](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vcpu.rs#L427-L449)。到第 431 行，终于碰到第二个 `run`。

```rust
self.kvm_vcpu.fd.run()
```

继续跟下去，编辑器会跳出 Firecracker 仓库。这版用的 [kvm-ioctls 0.25.1](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/Cargo.lock#L876-L879) 在 [VcpuFd::run](https://github.com/rust-vmm/rust-vmm/blob/100cf08527aeba423cd83da4104360d032da387c/kvm/kvm-ioctls/src/ioctls/vcpu.rs#L1530-L1537) 里调用 `ioctl(self, KVM_RUN())`。

这个调用可以持续许多条客体指令。期间即便 CPU 因为某个事件离开客体执行环境，发生了一次 **VM exit**，只要 KVM 在宿主内核里办完了这件事，就可以继续让客体跑，Firecracker 那行 Rust 还没拿到返回值。这里有两道不同的关口，[KVM 选读](/blog/firecracker-kvm/#lab)里有几个适合练手的例子。

<div id="entry"></div>

## 第一次 run 没传入口，CPU 怎么知道从哪儿开始？

回头看那对空括号。第三课的加载器交回了一个 `EntryPoint`，第四课把内核放进了一段 RAM。这行 `run()` 既不接收入口地址，也不接收内存表。试想把磁盘、内存都准备好，唯独漏传了入口。CPU 会自己去 RAM 里找 ELF 文件头吗？

从 [builder 的第 369 行](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/builder.rs#L369-L380)往下追。此时有一组 KVM vCPU，驱动它们的宿主线程还没创建。选出负责开机的那颗，沿 [configure_vcpus_for_boot](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/arch/x86_64/mod.rs#L202-L235) 走到 [configure_boot_state](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/arch/x86_64/vcpu.rs#L324-L339)。这里的两个参数又见面了。

```rust wrap
vcpu.kvm_vcpu.configure_boot_state(guest_mem, entry_point)?;
```

先只读 `LinuxBoot` 这一支。把 `entry_addr` 假定为第四课用过的 `0x100000`。翻到 [setup_regs](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/arch/x86_64/regs.rs#L86-L113)，依次找两个寄存器。

- `RIP` 填 `0x100000`。它告诉 CPU 去哪里取指。
- `RSI` 填 [`0x7000`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/arch/x86_64/layout.rs#L54-L55)。沿这个地址找，能找到 [configure_64bit_boot 写进客体 RAM 的启动参数结构](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/arch/x86_64/mod.rs#L414-L471)。第 422 行还有一个指针，沿它才能找到那串内核命令行。

`vcpu.set_regs(&regs)` 把这组值写进 [KVM 持有的 vCPU 状态](https://docs.kernel.org/virt/kvm/api.html#kvm-set-regs)。下次调用 `run`，同一个 vCPU 文件描述符就足以选中这份状态。要是每次进入都重填入口，第一次设备读之后，整个内核就要从头跑了。

### 慢一点，RIP 里怎么能直接填物理地址？

第四课明明说，开了分页的 CPU 取指要先把客体虚拟地址翻译成物理地址。现在把 `GuestAddress` 里的整数直接抄给 `RIP`，中间那次翻译去哪了？

去读 [setup_sregs](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/arch/x86_64/regs.rs#L143-L161)。它调用的 [setup_page_tables](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/arch/x86_64/regs.rs#L258-L282) 在客体 RAM 里写了三张表。`CR3` 指向第一张。跟着第一次取指走，三次都取表里的第 0 项。

| 去哪里读 | 刚开机时读出的值，以及下一步 |
| --- | --- |
| `0x9000` | `0xa003`，去 `0xa000` 处找下一张表 |
| `0xa000` | `0xb003`，去 `0xb000` 处找页目录 |
| `0xb000` | `0x83`，这一项就指向一张 2 MiB 的大页，页基址是 0 |

低几位里放着标志。最后一项的 `0x80` 表示已经到了大页。`0x100000` 在这张页里的偏移正好是 1 MiB，加到页基址 0 上，仍然得到 `0x100000`。这叫**恒等映射**。再往下才轮到第四课里 KVM 帮忙建立的第二级转换。别忘了，`0x9000` 本身也是客体物理地址。连第一项都还没读出来，CPU 就可能已经走过一趟第二阶段页表。[试着数一遍这次取指要查几个表项。](/blog/firecracker-paging/)

<details>
<summary>把入口移到 0x201234，亲手算一次。再试试 0x40000000。</summary>

前两步不变。`0x201234` 落在第 1 项管的那张大页，每项 8 字节，所以这次去 `0xb008` 读。按[第 274 行的公式](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/arch/x86_64/regs.rs#L271-L276)，读出 `(1 << 21) + 0x83 = 0x200083`。取出基址 `0x200000`，加上页内偏移 `0x1234`，又得到原数。和[上游按项核对的断言](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/arch/x86_64/regs.rs#L341-L350)对一下。

`512 × 2 MiB = 1 GiB`。第二个地址刚好越出这批初始映射。即使第四课给它配了 4 GiB RAM，单靠这段建表代码也走不到那里。以后客体内核可以建立自己的页表。换成 `PvhBoot`，连这次 `setup_page_tables` 都跳过，启动信息则由 `RBX` 传递。

</details>

到这里可以做个很小的实验。把 Linux 启动用的页表、命令行和内核都拿走，只要还能给 vCPU 安排好取指方式，就可以让它跑几条我们自己挑的指令。上游恰好有这样一个测试。

<div id="lab"></div>

## 三次返回，盯住两个寄存器

打开[测试用的客体程序](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/arch/x86_64/vcpu.rs#L1351-L1385)。作者给这台小机器配了 `0x4000` 字节 RAM，从地址 0 开始。代码放在 `0x1000`。它在 x86 实模式下执行，连 Linux 都没启动。下面是源码注释里的六条指令。

```text
mov si, 0x4000
mov ax, 0xa5
xor bx, bx
mov al, [si]
inc bx
mov [si], al
```

留心测试里[紧接着写入机器码的几行](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/arch/x86_64/vcpu.rs#L1366-L1377)。这次保留实模式，把代码段的基址和选择子清零，再把 `RIP` 设成 `0x1000`。这几行替代了刚才那一大段 Linux 启动准备。

数一数[机器码](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/arch/x86_64/vcpu.rs#L1358-L1365)，前三条分别占 3、3、2 字节。所以从 `0x1000` 起跑，读、自增和写三条指令的起点依次是 `0x1008`、`0x100a`、`0x100b`。练习里标的是从机器码推算出来的指令起点。

前三行只做准备。`SI` 指向 RAM 刚结束的地方，`AL` 是 `AX` 的低八位，放着旧值 `0xa5`。`BX` 清零，充当步数标记。

第四行从 `0x4000` 读一个字节到 `AL`。第五行给 `BX` 加一。第六行把读到的字节写回同一地址，又给了我们一次停下来观察的机会。

先猜一个时刻。**什么时候能同时看到 AL 已经变成 0，BX 却还是 0？** 下面按[上游测试](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vcpu.rs#L1068-L1106)的操作顺序还原三个观察点。第二次调用之前，测试特地设了 `immediate_exit = 1`。浏览器里按测试逻辑演示，不会真的执行客体指令。

<div class="fc-lab" data-lab="vcpu" hidden></div>
<noscript>第一次返回后 AL 为 0xa5，BX 为 0。第二次返回后 AL 为 0，BX 为 0。第三次返回后 AL 为 0，BX 为 1。</noscript>
<script type="module" src="/static/firecracker/course.js"></script>

### 第一次，零到底写到哪儿了？

客体读到了 RAM 外的地址。这个测试没有给 KVM 安排能在内核里回答的设备，`KVM_RUN` 返回，原因是 `KVM_EXIT_MMIO`。KVM 和用户态之间有一块共享的 `kvm_run` 结构，里面记着地址、访问方向、长度，还有一小块存放数据的位置。[Linux 对 kvm_run 的定义](https://docs.kernel.org/virt/kvm/api.html#the-kvm-run-structure)

在 [kvm-ioctls 的翻译代码](https://github.com/rust-vmm/rust-vmm/blob/100cf08527aeba423cd83da4104360d032da387c/kvm/kvm-ioctls/src/ioctls/vcpu.rs#L1580-L1592)里，注意借用符号 `&mut`。它从共享区里借出一段可写的字节，连同地址包成 `VcpuExit::MmioRead(addr, data)`。Firecracker 的 [handle_kvm_exit](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vcpu.rs#L453-L469) 先把 `data` 填成 0，接着才去找设备。

测试刻意没接 MMIO 总线，所以这份 0 就是最终答复。函数返回 `Handled`。到这里，**共享区里是 0，客体寄存器里还有旧值**。两边不矛盾，零写到了等 KVM 来取的地方。

<details>
<summary>既然设备通常会给出答案，为什么还要先填零？</summary>

[提交 0296a9f33](https://github.com/firecracker-microvm/firecracker/commit/0296a9f33029f583152754ed51a0d06b6cf87ff1) 解释了这个顺序。某些设备发现请求不合规，会直接返回，不写缓冲区。那块缓冲区下次还要用，里面可能留着上一次操作的字节。

把默认值放在共同入口处理，各设备的提前返回分支就有了一致的结果。下一课会看到一个设备测试，特地用不合规的长度验证设备层确实没有去碰缓冲区。

</details>

### 第二次，完成上一条，别开始下一条

[Linux KVM 的接口约定](https://docs.kernel.org/virt/kvm/api.html#the-kvm-run-structure)里有一句值得读两遍。对于 `KVM_EXIT_MMIO` 等需要用户态配合的退出，用户态得再次调用 `KVM_RUN`，上次悬着的操作才能完成。那些等待完成的细节，也不会全部出现在可供保存的 vCPU 状态里。

所以测试先设置 `immediate_exit`，再照常进入 KVM。KVM 先把上一次读操作收尾，把零写进 `AL`。这时指令指针前进了两个字节，刚好跨过那条读指令。随后运行调用以 `EINTR` 返回，`BX` 还没来得及加一。

[第 432 到 436 行](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vcpu.rs#L431-L436)把标记清零，再交出 `Interrupted`。有趣的是，带着错误码回来的一次系统调用，恰好完成了我们最关心的寄存器更新。

### 第三次，验证刚才没多跑一步

再次进入 KVM，`inc bx` 才执行。下一条 MMIO 写又使运行调用返回，这时 `BX` 等于 1。只看 `AL`，第二次和第三次的结果完全相同。测试多花一条指令留个标记，就能查出 CPU 有没有跑过头。

<details>
<summary>第三次返回时，能给 RIP 等于 0x100b 也加一条断言吗？</summary>

先别加。`0x100b` 是写指令的起点。[上游测试](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vcpu.rs#L1081-L1106)在第二次返回时核对了指令指针前进的距离，第三次只核对退出原因和 `BX`。

看看 [Linux 6.18 的 x86 模拟路径](https://github.com/torvalds/linux/blob/v6.18/arch/x86/kvm/x86.c#L9533-L9565)。MMIO 读还缺一个来自设备的值，代码把 `writeback` 关掉。写操作的值已经有了，指令指针可能已经前进。两种情况都得按 [KVM 的约定](https://docs.kernel.org/virt/kvm/api.html#the-kvm-run-structure)重新进入内核完成交接，不能只看 `RIP` 来判断能否保存。

</details>

<div id="pause"></div>

## 用户按暂停时，谁来做第二次调用？

测试有个方便之处。它直接调用了三次 `run_emulation()`，想在哪一次之前改标记都行。真实的 Firecracker 还得解决一个麻烦。管理请求来了，vCPU 线程可能已经在 KVM 里面跑了很久，怎么让它停下来读消息？

把 [running() 的内循环](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vcpu.rs#L244-L287) 和 [VcpuHandle::send_event](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vcpu.rs#L639-L659) 放在屏幕两边。想象右边刚处理完一次设备读，左边恰好收到了暂停请求。

<figure class="fc-source-map">
  <div class="fc-common">
    <a href="https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/rpc_interface.rs#L996-L1007">PATCH /vm</a>
    <span>用户请求暂停</span>
  </div>
  <div class="fc-query">
    <span>VMM 线程</span>
    <a href="https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vm.rs#L318-L338">pause_vcpus</a>
    <span aria-hidden="true">↓</span>
    <span>发送 Pause 消息</span>
    <span>设标记，发信号</span>
    <span aria-hidden="true">↓</span>
    <span>等待各线程回信</span>
  </div>
  <div class="fc-load">
    <span>一条 vCPU 线程</span>
    <a href="https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vcpu.rs#L427-L449">run_emulation</a>
    <span aria-hidden="true">↓</span>
    <span>进入 KVM 收尾</span>
    <span>收到 EINTR</span>
    <span aria-hidden="true">↓</span>
    <span>读消息，回 Paused</span>
  </div>
  <div class="fc-common">
    <a href="https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/lib.rs#L539-L552">VmState::Paused</a>
    <span>所有 vCPU 都已确认</span>
  </div>
  <figcaption>图里只画一种可能的时序，暂停请求赶在下一次进入 KVM 之前送达。两列按各自线程的顺序读。</figcaption>
</figure>

这里有个设计细节。我会把 `send_event` 里的三个动作逐一拿掉，看看剩下的代码还缺什么。

- 拿掉消息，只剩标记和信号。线程被叫回来了，可它怎么知道该暂停、结束，还是处理别的事？
- 拿掉信号，假如 vCPU 已经在 `KVM_RUN` 里面，光改标记可能要等很久。KVM 在进入运行调用时检查这个字段，没在每条客体指令后检查。
- 拿掉标记，假如信号恰好在两次调用之间送达，下次进去就可能错过这次提醒。

[信号处理函数](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vcpu.rs#L126-L137)特别短，真正读消息的地方在 `running()`。它收到 `Handled` 就留在内循环，再进一次 KVM。遇到 `Interrupted` 才跳出内循环，尝试从通道取消息。就算这一刻通道是空的，[默认状态仍然是 Running](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vcpu.rs#L317-L328)。这样，普通的设备访问不用次次检查管理通道，偶然一次中断也不会被误当成暂停命令。

等所有线程都回了 `Paused`，VMM 才把实例状态改成暂停。[API 适配器](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/firecracker/src/api_server_adapter.rs#L68-L97)随后只等管理请求，暂时不再轮询这里的设备事件循环。第一课里那台机器还能回答状态查询，现在可以指出是哪一段循环在回答了。

<details>
<summary>Vcpu 已经被移进新线程了，VMM 是怎么碰到那个标记的？</summary>

再看一遍 [start_threaded 前后的几行](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vcpu.rs#L174-L215)。在 `spawn(move || …)` 之前，它先用 `dup` 复制了一份文件描述符。线程拿走原来的 `Vcpu`，返回的句柄里还有一份访问同一个 KVM vCPU 的途径。

这和第三课打开内核文件后复制句柄的道理相通。复制出来的描述符没有创造第二颗 CPU。运行指令的是 vCPU 线程。要它暂停时，VMM 借助自己的句柄改标记、发消息，等线程亲自回信。要保存寄存器时，也会把 [SaveState 消息交给暂停中的线程](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vcpu.rs#L354-L361)去做。

不妨追问一句，既然 VMM 有了句柄，直接发保存请求行不行？看看 [test_vcpu_save_state_events](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vcpu.rs#L1156-L1187)。同一条消息发了两次。第一次，线程还在运行，即使已被信号叫回 Rust，也只会[拒绝这个请求](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vcpu.rs#L293-L300)。等它确认暂停后再发一次，才拿到保存的状态。到这里，你可以分清「这一刻没在执行客体指令」和「承诺在恢复前都不会再执行客体指令」了。

</details>

### 两颗 vCPU 都收到了 Pause，就可以保存了吗？

在第二课那台机器上，假设第 0 颗还在等一次 MMIO 读收尾，第 1 颗早已回了 `Paused`。打开 [pause_vcpus](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vm.rs#L318-L338)，试着找到「发给第 1 颗」和「等第 0 颗」谁在前面。

第一遍 `try_for_each` 给每个句柄发消息。全部发出以后，第二遍才按句柄逐个等回信。于是第 1 颗完全可以先停，它的回信暂存在自己的通道里。两颗停下来的时刻可以不同。

假设等第 0 颗的回信时超时了。`any` 碰到第一个不合要求的回答就结束，连第 1 颗的那份回信都可能还没取。[pause_vm 里的问号](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/lib.rs#L544-L551)会跳过修改实例状态的那一行。这个函数也没有给已经停下来的线程补发 `Resume`。这是读错误路径推出来的情形。拿到暂停错误，不能凭之前记录的 `Running` 推断每一颗仍在跑，更不能拿它当成一张允许保存的回执。

再往前翻几行，创建线程时倒有个真的 [`Barrier::new(vcpu_count + 1)`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vm.rs#L287-L315)。多出来的那个参与者是 VMM。对照[子线程的等待位置](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vcpu.rs#L198-L206)，大家在信号处理函数装好以后会合，接下来才进入各自的 `run`。这个屏障只用在启动阶段。运行中随时可能发来的暂停，靠的是刚才那两遍循环。

<div id="history"></div>

## 删掉这次系统调用会怎样？

试着替内循环省一次系统调用。既然进入 KVM 就会检查 `immediate_exit`，Rust 自己看见它等于 1，能不能直接交回 `Interrupted`？

这个优化真的存在过。[32cfc5e8d](https://github.com/firecracker-microvm/firecracker/commit/32cfc5e8db93c898a5d72878cb8a67d3497911a9) 加入了这条捷径。后来 [25c7a8a86](https://github.com/firecracker-microvm/firecracker/commit/25c7a8a8699aeefe9ab12c63ab453bd72c6bee8c) 把它从运行路径删掉了，还换了一个测试。

旧测试只问了一个问题。设了标记以后，运行函数有没有立即返回中断？新测试在这个条件上又加了一条还没收尾的设备读。两种实现都能给出 `Interrupted`，只有重新进过 KVM 的那种，才能同时交出正确的 `AL` 和 `BX`。

这里最难从函数签名看出的依赖是，**下一次调用还负责完成上一次的工作**。如果只盯着本次返回值，删掉一次调用似乎没有代价。换成恢复快照的人来验收，寄存器里留下的那个字节就很要紧了。

<div id="quiz"></div>

## 合上源码，替暂停写两条测试

**第一题。** 给一颗正在运行的 vCPU 依次发两次暂停，再发一次恢复。每次都等到回信再发下一条。第一个暂停已经让它离开内循环，第二个由谁接？

<details>
<summary>看另一处收消息的地方</summary>

[paused()](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vcpu.rs#L330-L354) 阻塞等消息。它收到重复的 `Pause`，会再次回信并保持暂停。收到 `Resume`，才准备回到运行态。[test_vcpu_pause_resume](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vcpu.rs#L1124-L1154) 里就有这两次连续的暂停。它还查了退出事件，确认线程只是停下来了，没有退出。

</details>

**第二题。** 把上面的 `inc bx` 换成一条不改变任何可见结果的空操作，还能凭 `AL` 和 `BX` 判断这条空操作有没有提前跑掉吗？

<details>
<summary>给测试挑一个能区分两条路径的观测值</summary>

不能。还可以检查指令指针停在哪儿。上游测试两样都查，既核对读指令的长度，也用 `BX` 标出下一条的副作用。以后给自己的任务执行器做暂停测试，可以仿照它，在应该停下的位置前后各留一处可观察的结果。

</details>

回到电脑前，在本地仓库看一次完整改动。只想读一个文件就用下面的命令。先看删除的那几行，再看新测试的三组断言。

```sh
cd ~/firecracker
git show 25c7a8a86 -- \
  src/vmm/src/vstate/vcpu.rs
```

这节课为了把寄存器看清楚，故意没接总线。下一课把真正的虚拟磁盘接上。客体读设备魔数时会回到 Rust，写入队列通知时却能省掉这次往返。[同一个设备，怎么走出了两条路？](/blog/firecracker-mmio/)

[再看三次返回](#lab) · [回看暂停过程](#pause) · [系列课程表](/blog/firecracker-start/#roadmap) · [全部课程](/tutor/)
