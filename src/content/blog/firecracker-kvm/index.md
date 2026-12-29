---
title: "KVM｜为什么两字节的程序就能让虚拟 CPU 跑起来？"
description: "Firecracker 的一个测试把两字节写进客体内存，然后等待一次返回。借这个例子看懂 /dev/kvm、vCPU、内存映射与 VM exit。"
date: 2026-12-29
authors:
  - maokaihe
tags:
  - Firecracker
  - Linux
  - KVM
  - fully AI
---

<link rel="stylesheet" href="/static/firecracker/reading.css">

<nav class="fc-skip" data-toc-scroll-padding aria-label="Firecracker 系列">
  <a href="/blog/firecracker/">第一课</a>
  <a href="/blog/firecracker-vfs/">Linux VFS</a>
  <a href="/blog/firecracker-virtio/">VirtIO</a>
  <a href="#lab">动手试</a>
</nav>

翻到 Firecracker 的一段计时器测试，你会遇见一个只有两个字节的客体程序。

```rust
let guest_code = [0xe6, 0xff];
```

如果你刚读完第一课，大概还记得，开机前要先准备 Linux 内核和根磁盘。这里连操作系统都省了。测试把这两个字节放到客体物理地址 0，运行虚拟 CPU，然后等着看到数字 `0xff`。

这段测试本来要检查恢复虚机时的计时器行为。作者需要一个确定的时刻，能从客体回到测试代码里检查结果。[打开测试，先看第 1154 到 1174 行](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/builder.rs#L1154-L1174)。

**两字节就足够让控制权回来。那么，在它回来之前，谁在执行这两字节？**

## CPU、KVM 和 Firecracker 各做什么？

假设宿主是一台支持硬件虚拟化的 x86-64 Linux 机器。把刚才的小程序和[第一课](/blog/firecracker/)里的整台 Linux 虚机并排放着看，它们用到的基础设施很相似。

- **物理 CPU** 真正执行指令。硬件提供了一种受控的执行环境，让客体能运行自己的代码，包括客体内核。
- **KVM** 全称 Kernel-based Virtual Machine。它在宿主 Linux 内核里，负责配置硬件虚拟化、维护虚拟 CPU 的执行状态，并处理从客体执行环境退出时的许多事件。
- **Firecracker** 是宿主用户态的虚拟机监控器。它决定这台机器配多少内存、从哪里开始执行、接什么虚拟设备，还要处理那些需要用户态参与的操作。

可以用一个小问题来区分它们。把根磁盘从 `a.ext4` 改成 `b.ext4`，谁得理解这两个名字？Firecracker 需要按配置打开对应文件。KVM 可以在完全不知道文件名的情况下，让客体继续算一道加法。[Firecracker 的进程与线程设计](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/design.md)

## Linux 怎样把一台机器交给一个进程？

在 [VFS 那篇](/blog/firecracker-vfs/)里，打开一份文档，程序会拿到一个文件描述符，简称 fd。Linux 还用这种整数来引用设备和其他内核对象。打开 `/dev/kvm`，你就拿到了调用 KVM 系统级接口的句柄。

往下看时，先别背这些大写名字。看清每一步用了哪个 fd，又得到了哪个新 fd。这里用 3、4、5、6 做示意，真实编号由宿主分配。

| 手里拿着什么 | 凭它可以做什么 |
| --- | --- |
| 打开 `/dev/kvm`，拿到 fd 3 | 对 3 发 `KVM_CREATE_VM`，得到代表这台虚机的 fd 4 |
| 虚机 fd 4 | 登记客体内存，再通过 `KVM_CREATE_VCPU` 创建两颗 vCPU，分别得到 fd 5 和 6 |
| vCPU 0 的 fd 5 | 配好寄存器等初始状态后，第一条宿主线程对 5 发 `KVM_RUN` |
| vCPU 1 的 fd 6 | 另一条线程控制第二颗 vCPU，具体何时开始干活还取决于它的启动状态 |

这里的「发」通常是一次 `ioctl`。可以把它读成「对这个 fd 所代表的对象，执行指定操作」。所以创建 vCPU 要拿虚机的 fd，运行某一颗 vCPU 就拿那一颗的 fd。Firecracker 的 Rust 代码里能看到同样的关系。[Linux KVM 接口](https://docs.kernel.org/virt/kvm/api.html) · [组装虚机](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/builder.rs#L213-L250) · [为 x86 vCPU 取得 fd](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/arch/x86_64/vcpu.rs#L207-L216)

这也解释了为什么一台虚机能用两颗虚拟 CPU，却只需要一个 Firecracker 进程。**一颗 vCPU 对应一套客体 CPU 状态。Firecracker 为它安排一条宿主线程，线程什么时候获得物理核心，由宿主 Linux 调度。**

## 地址 0 到底在哪里？

回想那两个字节。要是有个 Rust 程序声称自己往地址 0 写了东西，我大概会先去看它是不是弄错了指针。

这里的 0 带着一个非常重要的限定词，**客体物理地址**，简称 GPA。测试里写的是 `GuestAddress(0)`。这个类型提醒你，得先问清楚这是谁的地址。

做一次很小的算术。假设 Firecracker 在自己的地址空间里准备了一段内存，把下面这对起点和长度交给 KVM。

| 哪个视角 | 这段内存从哪里开始 |
| --- | --- |
| 客体物理地址 GPA | `0x0000` |
| 宿主进程虚拟地址 HVA | `0x7000_0000` |
| 区域长度 | `0x4000`，即 16 KiB |

在这段示意映射里，客体物理地址 `0x0120` 和 Firecracker 进程里的 `0x7000_0120` 指向同一处。测试往客体物理地址 0 放代码，宿主进程访问的是自己映射的那段内存开头。[KVM 把这类登记的区域称为内存槽（memslot）](https://docs.kernel.org/virt/kvm/api.html#kvm-set-user-memory-region)。测试还[设置了指令起点和段寄存器](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/builder.rs#L1120-L1125)，这样处理器才知道从哪里取第一条指令。

换回运行 Linux 的虚机，事情多了一层。客体应用手里的指针通常是**客体虚拟地址**。在启用了分页和硬件二阶段地址翻译的 x86 环境里，客体页表把它映射到客体物理地址，第二阶段再找到宿主物理页。上表的 HVA 是 Firecracker 自己访问这块内存时用的地址。客体访问普通内存时，CPU 可以直接完成翻译，无须为每次访问唤醒用户态的 Firecracker。[内核的 x86 地址翻译说明](https://docs.kernel.org/virt/kvm/x86/mmu.html)

## 一次 run 可以持续多久？

终于轮到那两个字节了。在这个 x86 测试中，`e6 ff` 表示一条 `out 0xff, al` 指令。它把寄存器 AL 里的一个字节送到编号为 `0xff` 的 I/O 端口。**0xff 是端口号。至于送出去的数据是多少，这段测试根本没问。**

把画面停在宿主线程调用 `fd.run()` 的地方。这个 Rust 方法包装了 `KVM_RUN`。看起来只有一行，里面却足够装下很长一段客体执行过程。[Rust 的 VcpuFd::run](https://docs.rs/kvm-ioctls/latest/kvm_ioctls/struct.VcpuFd.html#method.run)

1. 宿主线程进入 KVM，物理 CPU 开始执行客体代码。
2. 在这个测试的配置下，客体向一个未使用的端口输出。KVM 把这次需要用户态处理的 I/O 报告给调用者。
3. 这次运行调用成功返回。Rust 代码匹配到 `VcpuExit::IoOut(0xff, _)`，于是可以继续检查计时器。

端口号是怎么交回来的？运行前，用户态通过 `mmap` 把 vCPU 的一块通信区域映射进来，里面放着 `kvm_run` 结构。这里的 `KVM_RUN` 系统接口成功时返回 0。退出原因 `KVM_EXIT_IO`、端口号和传输方向等信息，要到共享区域里找。前面盛放两字节客体程序的那片内存另有用途。

把这条输出指令放到一大段普通算术之后，且先忽略外部中断和其他退出原因，前面的许多条指令都可能在同一次调用中完成。现在再看那两个字节，它们的用处是让测试能在预期的地方重新拿到控制权。

## 三种容易叫成「退出」的事

**程序进入客体内核。** `head` 调用 `read`，执行从客体用户态切到客体内核态。两个位置都在客体里。普通系统调用本身无须让 Firecracker 的 `fd.run()` 返回。

**CPU 离开客体执行环境。** 这叫 VM exit。KVM 有时在宿主内核里就把事件处理好了，随后继续运行客体。此时 Firecracker 那条线程在用户态看不到一次新的返回。

**运行调用回到宿主用户态。** 例如用前面的端口输出报告 I/O，或者返回一个需要设备模型回答的内存映射 I/O 读取，即 MMIO 读取。Firecracker 可以找相应的设备取值，再次进入 KVM，让客体继续。Linux 还规定了某些 I/O 操作要在下一次进入 KVM 时才真正完成。[KVM 的返回原因与完成语义](https://docs.kernel.org/virt/kvm/api.html#the-kvm-run-structure) · [Firecracker 如何处理 MMIO](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vcpu.rs#L452-L479)

<div id="lab"></div>

## 动手试，谁会接到下一步？

假定只有你选中的事件发生。先猜它本身会不会让这一颗 vCPU 的 `KVM_RUN` 返回用户态，再切换情形。这里演示的是执行路径，手机浏览器里没有启动虚机。

<div class="fc-lab" data-lab="kvm" hidden></div>
<noscript>普通系统调用可以留在客体里。测试里的端口输出和需要用户态回答的 MMIO 读取分别产生 KVM_EXIT_IO 和 KVM_EXIT_MMIO。第四种是写入已注册的队列通知地址。</noscript>
<script type="module" src="/static/firecracker/concepts.js"></script>

最后一种情形容易猜错。设备寄存器可以映射到一段地址，客体驱动对它写入约定值，就能通知设备。Firecracker 可以事先向 KVM 注册这个地址、匹配值和一个事件通知对象。匹配的写入会触发通知，设备线程能知道该去查看队列了。**此时设备端有工作做，vCPU 线程却可以继续留在运行调用里。** [KVM_IOEVENTFD 约定](https://docs.kernel.org/virt/kvm/api.html#kvm-ioeventfd) · [Firecracker 注册队列通知](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/device_manager/mmio.rs#L215-L227)

## 要是客体一直做加法，怎么把它暂停？

这恰好是[第一课的暂停实验](/blog/firecracker/)留下的问题。假设客体里有个循环，几乎从不访问虚拟设备。管理线程如果只往消息队列里放一条「暂停」，跑着 `KVM_RUN` 的线程什么时候才有机会读到它？

Firecracker 做了两件事。先把 `Pause` 事件送进通道，然后设置 `immediate_exit` 并给那条 vCPU 线程发信号。前者告诉线程要干什么，后面的动作让它有机会及时回来读消息。[发送事件和唤醒线程](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vcpu.rs#L644-L659)

这次返回也有个小差别。运行调用被中断时可能得到 `EINTR`。Firecracker 对这种情况单独处理，离开内层执行循环，取出事件，再向管理端确认已暂停。[处理中断](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vcpu.rs#L427-L447) · [处理暂停事件](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vcpu.rs#L245-L287)

<details>
<summary>两颗 vCPU，只有第一颗确认暂停。管理请求能成功完成吗？</summary>

还不能。管理端向所有 vCPU 发送请求并等待确认。如果有一颗没按时给出预期的回答，暂停操作会报错。等这一步成功，Firecracker 才把实例状态改成 `Paused`。[等待确认](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/vm.rs#L318-L338) · [更新实例状态](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/lib.rs#L544-L551)

</details>

现在可以回答开场的问题了。那两个字节由物理 CPU 在客体环境里执行，KVM 把这次端口操作交回给宿主的测试程序。一个程序可以短到只有一条指令，控制权转移的过程却和完整虚机用的是同一套接口。

接下来把注意力转到刚才收到通知的设备端。假如通知里没有文件名，甚至没有数据本身，[VirtIO 怎样告诉它去哪儿读，又把结果写到哪里？](/blog/firecracker-virtio/)
