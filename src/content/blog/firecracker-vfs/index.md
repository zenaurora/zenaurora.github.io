---
title: "Linux VFS｜同一个 plan.md，为什么能读出两个版本？"
description: "编辑器刚保存了 NEW，Agent 却还在读 OLD。用一个 Rust 实验分清路径、inode、文件描述符和读写位置。"
date: 2026-12-29
authors:
  - maokaihe
tags:
  - Firecracker
  - Linux
  - VFS
  - fully AI
---

<link rel="stylesheet" href="/static/firecracker/reading.css">

<nav class="fc-skip" data-toc-scroll-padding aria-label="Firecracker 系列">
  <a href="/blog/firecracker/">第一课</a>
  <a href="/blog/firecracker-kvm/">KVM</a>
  <a href="/blog/firecracker-virtio/">VirtIO</a>
  <a href="#lab">动手试</a>
</nav>

假设有个编程 Agent 要检查你的计划。它先打开 `/work/plan.md`，等你按下「保存」，再读第一行。你特意等到编辑器显示保存成功，才让它继续。

你在终端里敲了 `cat /work/plan.md`，看到的是 `NEW`。Agent 读到的却是 `OLD`。

先排除几个干扰。你们在同一台 Linux 上，看到同一个目录。文件只有三个字节。Agent 之前一个字节也没读过，程序里没有缓存副本。**它唯一提前做过的事，就是打开文件。**

这件事要从编辑器怎样保存说起。

## 保存时，动了哪个文件？

有一种保存方式，会先把新内容写到同一目录下的另一个文件，确认写完，再用 `rename` 把它移到目标名字上。这里假设两份文件都在本地 ext4 文件系统里，原先也没有其他硬链接。

给两个文件各取一个代号，方便跟踪。A 里有 `OLD`，B 里有 `NEW`。

| 时刻 | 名字和已经打开的文件各自指向谁 |
| --- | --- |
| Agent 打开文件后 | 目录里的 `plan.md` 指向 A。Agent 手里也有对 A 的引用 |
| 写完临时文件 | `plan.md` 仍指向 A，`draft.md` 指向 B |
| 用 `draft.md` 替换 `plan.md` 后 | `plan.md` 指向 B，`draft.md` 这个名字消失了。Agent 仍然握着 A |

保存完成后，`cat` 按路径找到了 B。Agent 则继续读它已经打开的 A。即使 A 在目录里已经没有名字，只要它还被打开着，就依然能读。[Linux 的 rename 语义](https://man7.org/linux/man-pages/man2/rename.2.html) · [open 后路径发生变化](https://man7.org/linux/man-pages/man2/open.2.html)

这也解释了一个常见现象。你删掉了一个很大的日志文件，磁盘空间却迟迟没回来。可以先查一查，是否还有进程开着它。

## VFS 到底做了什么？

把刚才的动作写成两行简化的系统调用。先看参数，尤其留意文件名最后一次出现在哪里。

```c
int fd = open("/work/plan.md", O_RDONLY);
read(fd, buf, 3);
```

第二行只带着一个整数、一块放结果的内存，以及希望读到的字节数。Linux 靠这个整数就能找到 A。路径此时指向谁，已经不影响这次选择。

**VFS（Virtual File System，虚拟文件系统）是 Linux 内核里为各种文件系统提供共同接口的那一层。** 换一台机器，把 `/work` 挂到 tmpfs 上，这两行仍然成立。VFS 负责按同一套规则找对象、交给对应的文件系统处理。至于目录怎样组织、数据存在哪里，ext4 和 tmpfs 各有实现。[内核 VFS 概述](https://docs.kernel.org/filesystems/vfs.html)

这里的「虚拟」指统一的抽象。即使电脑上从来没装过虚拟机，Linux 上的这两行也在用 VFS。

## 跟着 open 走一遍

在常见的绝对路径查找中，内核从这个进程看到的根目录出发，先找 `work`，再找 `plan.md`。如果 `/work` 是挂载点，下一段查找就要进入挂在那里的文件系统。查找沿途还要检查目录搜索权限。先忽略符号链接和并发改名。[Linux 路径解析](https://docs.kernel.org/filesystems/path-lookup.html)

这一趟能碰见四个容易混淆的对象。每个都能回答一个不同的问题。

- **dentry** 回答「这个目录下的这个名字，对应哪个对象？」它是内核里的目录项缓存对象。查找没有命中某个文件时，内核甚至能暂时记下这个名字目前不存在。
- **inode** 回答「找到的是谁？」它表示文件系统中的对象，带着类型、权限、大小等信息。给 A 建一个硬链接，就会有两个名字指向同一个 inode。
- **struct file** 回答「这一次打开到了什么位置？」对这里的普通文件，它记录打开状态、当前偏移等信息。手册把这次打开形成的对象称为 *open file description*。
- **fd** 是进程文件描述符表里的索引。假设返回了 7，进程随后把 7 交给 `read`，内核从表里找到这次打开的 `struct file`。

再退一步看，谁知道这个 inode 属于哪一套文件系统？内核里的 **superblock** 表示文件系统实例，inode 引用它。打开文件时，内核还会给 `struct file` 配上一组操作函数，叫 `file_operations`。之后读文件，VFS 就能从 fd 找到这组函数，调用对应的读取实现。你写的程序从头到尾都不用判断脚下是 ext4 还是 tmpfs。[内核怎样分派文件操作](https://docs.kernel.org/filesystems/vfs.html)

接下来做个实验，检验这里面最容易猜错的一点。**同一个 inode 可以被独立打开两次。两次打开可以各读各的，互不移动对方的位置。**

## 复制一个句柄，和重新打开一次

让文件内容回到 `OLD`。用 Rust 打开它，起名叫 `a`。再从 `a` 复制出 `b`。

```rust
let mut a = File::open(&plan)?;
let mut b = a.try_clone()?;
```

让 `a` 先读一个字节，得到 O。现在轮到 `b`。你会猜 O，还是 L？

<details>
<summary>揭开第二个字母</summary>

是 **L**。在 Linux 上，这两个描述符指向同一个打开文件对象。第一次读取把共同的偏移从 0 推到了 1。第二次就从 1 开始。

只把第二行改成 `let mut b = File::open(&plan)?;`，答案变成 **O**。两次打开指向同一个 inode，各自的偏移却都从 0 开始。[Rust File::try_clone](https://doc.rust-lang.org/std/fs/struct.File.html#method.try_clone) · [Linux dup](https://man7.org/linux/man-pages/man2/dup.2.html)

</details>

<div id="lab"></div>

## 动手试，预测四个字母

现在把两道题叠在一起。先让 `a`、`b` 各读一个字节，接着保存 `NEW`。保存后先让 `a` 再读一个字节，最后按路径新开一个句柄读一个字节。箭头左边是保存前的两次读取，右边是保存后的两次。

先只换保存方式，再只换 `b` 的来源。原地改写这一档假设写入已全部结束，读写之间没有并发。

<div class="fc-lab" data-lab="vfs" hidden></div>
<noscript>复制句柄时，替换路径得到 O L → D N，原地改写得到 O L → W N。独立打开时，分别得到 O O → L N 和 O O → E N。</noscript>
<script type="module" src="/static/firecracker/concepts.js"></script>

为什么原地改写会改变答案？假设前两次读出 O、L，`a` 的下一次读取就从偏移 2 开始。替换路径后，偏移 2 仍指向 A 的 D。若直接把 A 的内容写成 `NEW`，同一个偏移就会读到 W。最后一次重新打开，总能从新内容开头读到 N。

**打开的句柄能留住对文件对象的引用，文件内容仍然可以变化。** 需要保留某一轮 Agent 输入的确切内容时，还得保存那一版数据。

<details>
<summary>用 Rust 在临时目录复现四种组合</summary>

把代码存为 `vfs.rs`，在 Linux 或 macOS 运行 `rustc vfs.rs -o vfs-demo && ./vfs-demo`。只用标准库。程序创建自己的临时目录，成功结束时清理示例文件。

```rust
use std::fs::{self, File};
use std::io::{self, Read};

fn one(file: &mut File) -> io::Result<char> {
    let mut byte = [0];
    file.read_exact(&mut byte)?;
    Ok(char::from(byte[0]))
}

fn main() -> io::Result<()> {
    let dir = std::env::temp_dir().join(
        format!("vfs-{}", std::process::id())
    );
    fs::create_dir(&dir)?;
    let plan = dir.join("plan.md");
    let draft = dir.join("draft.md");
    fs::write(&plan, "OLD")?;

    let mut a = File::open(&plan)?;
    let mut b = a.try_clone()?;
    let first = one(&mut a)?;
    let second = one(&mut b)?;

    fs::write(&draft, "NEW")?;
    fs::rename(&draft, &plan)?;

    let third = one(&mut a)?;
    let mut fresh = File::open(&plan)?;
    let fourth = one(&mut fresh)?;
    println!("{first} {second} → {third} {fourth}");

    fs::remove_file(&plan)?;
    fs::remove_dir(dir)
}
```

默认结果是 `O L → D N`。把 `a.try_clone()?` 换成 `File::open(&plan)?`，就有了两个独立偏移。要改成原地写，把写入 `draft` 和 `rename` 两行一起换成 `fs::write(&plan, "NEW")?;`，同时删掉不再使用的 `let draft` 那行。[Rust 的写文件操作](https://doc.rust-lang.org/std/fs/fn.write.html)

</details>

## 能找到名字，是否就能读到数据？

还差一步。内核可能已经记得 `work` 下的 `plan.md` 指向谁，文件开头那几页数据却还没有读进来。

**目录项缓存（dcache）** 帮你省掉一部分找名字的工作。**页缓存（page cache）** 可以让普通的缓冲读取直接拿到文件数据。两次独立打开能各自保有读写位置，同时共享同一个文件的数据页。[Linux 页缓存](https://docs.kernel.org/mm/page_cache.html)

这也是为什么开头的谜题可以完全不涉及缓存过期。A 和 B 是两个对象，即使两边的缓存都准确无误，读到的内容照样不同。

## 把这张图放进 Firecracker 两次

在[第一课](/blog/firecracker/)里，客体内的 Agent 打开 `/work/plan.md`。这套路径查找发生在**客体内核**。宿主上的 Firecracker 也打开了一个文件，叫 `/images/rootfs.ext4`。它用的是**宿主内核**的 VFS。[Firecracker 打开磁盘镜像的代码](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/device.rs#L61-L77)

现在你已经可以推断一个很实际的结果。假设宿主只是用另一个镜像原子替换了同名路径，运行中的后端一直沿用原先打开的文件，那么它会自动读到新镜像吗？

<details>
<summary>从句柄的角度核对</summary>

不会。旧句柄仍然引用原镜像。Firecracker 有专门的[更新磁盘镜像逻辑](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/device.rs#L734-L763)。这里仅用这个场景推理文件对象的寿命，直接改写运行中虚机的磁盘可能破坏文件系统一致性。做上面的实验只需三个字节。

</details>

还有一个问题。客体里的程序进入了客体内核，这时宿主上的 Firecracker 能看见那次 `read` 吗？[接着看 KVM 什么时候把控制权交还给它。](/blog/firecracker-kvm/)
