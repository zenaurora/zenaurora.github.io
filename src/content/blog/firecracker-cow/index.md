---
title: "写时复制｜从同一份快照开两台虚机，改一个字节会多占多少内存？"
description: "两个进程的 RSS 都没变，宿主却多用了一页。用两份私有映射追踪同一个字节，再把 RSS、PSS 和差分快照分开算。"
date: 2026-12-30T01:14:04+08:00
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
  <a href="/blog/firecracker-snapshot/">第十一课</a>
  <a href="#lab">动手试</a>
  <a href="#followup">再问一步</a>
</nav>

从同一份内存快照恢复甲乙两台虚机。客体地址 `0x1000` 那里原本放了一个字母 `A`。两台都读过了，现在让甲把它改成 `B`。

先别算整台虚机，只看这一页。假设是普通 4 KiB 页，两个进程都已经建立了这页的映射，最初共用同一个文件页。也没有其他人映射它。

| 只算这一页 | 甲的 RSS | 乙的 RSS |
| --- | --- | --- |
| 改之前 | 4 KiB | 4 KiB |
| 改之后 | 4 KiB | 4 KiB |

两行完全相同。机器上却实实在在多用了一页。先猜一猜，假如甲再把 `B` 改回 `A`，多出来的那一页会消失吗？

## 先用一个文件做两台机器

[下载第十一课的 snapshot-pages.py](/static/firecracker/snapshot-pages.py)，在 macOS 或 Linux 上运行 `python3 snapshot-pages.py`。它只用临时文件。最要紧的是这几行。

```python wrap
with mmap.mmap(backing.fileno(), 0, access=mmap.ACCESS_COPY) as first, \
     mmap.mmap(backing.fileno(), 0, access=mmap.ACCESS_COPY) as second:
    first[:1] = b"B"
    backing.seek(0)
    print(first[:1], second[:1], backing.read(1))
```

三次读，分别从第一份映射、第二份映射和原文件开头取一个字节。会得到 `B A A`。在 `print` 前加一行 `second[:1] = b"C"`，能得到 `B C A`。第三个字母一直没动。

[Python 的 `ACCESS_COPY`](https://docs.python.org/3/library/mmap.html) 允许修改映射，写入只对这份映射可见。这个小程序在同一个进程里验证字节的可见性，页大小取自本机。接下来为了算内存，换回两个宿主进程，仍假设每页 4 KiB。

## 到哪一行才得复制？

在 [Firecracker 恢复普通文件快照的入口](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/persist.rs#L600-L614)，文件居然是用 `File::open` 打开的，只有读权限。客体怎么能拿它当可写内存？

跟进 [`snapshot_file`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/memory.rs#L1102-L1117)。第 1112 行传了 `MAP_PRIVATE`。在[这种映射](https://man7.org/linux/man-pages/man2/mmap.2.html)上，进程有权修改自己看到的内容，写入不会传回文件。文件仍然可以只读。

把同一列竖着读，文件里的 A 始终在最下面。注意箭头从哪一步开始分叉。

```text
两台都读过               甲第一次写             甲再写回 A

甲         乙            甲         乙          甲         乙
  ↘       ↙               ↓         ↓           ↓         ↓
   文件页 A             私有页 B  文件页 A      私有页 A  文件页 A
```

甲第一次写这个共享的只读文件页，内核要为它提供可写的私有页。哪怕只改一个字节，页里另外 4095 个字节还得照旧能读。甲的映射改指向私有页，乙继续用原来的页。这就是写时复制，Copy-on-Write。

甲再把 B 改回去，写到的仍是那张私有页。这里假设没有额外的合并、回收或重新映射。两页内容恰好一样，内核也没有理由在每次写之后把它们逐字节比较一遍。

这还解释了另一个时间差。[普通文件恢复路径](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/snapshotting/snapshot-support.md#L84-L92)可以按需调页。只量恢复 API 返回的时间，就容易漏掉以后第一次读文件页、第一次写私有页的代价。比较两组启动方案时，可以分别记下恢复返回、Agent 就绪和第一份真实任务完成的时刻。

<div id="lab"></div>

## 这次改用 PSS 算一遍

RSS 关心一个进程映射了多少驻留内存。甲乙各自看见一页，合计就算了两次。PSS 把被多个进程共用的页按比例分摊。两台共用时各摊 2 KiB。甲写过之后两台各有一页，各摊 4 KiB。[Linux 对 `smaps` 的解释，页内搜 proportional set size](https://docs.kernel.org/filesystems/proc.html#process-specific-subdirectories)

现在把同一页交给更多台机器。每台都已读过，选择有几台写。只数这批进程此刻仍映射着的不同物理页，忽略页表、其他内存、回收和大页。

<div class="fc-lab" data-lab="cow" hidden></div>
<noscript>四台各映射一页，RSS 相加一直是 16 KiB。全读、只有一台写、全写时，仍在映射的不同页分别是 1、2、4 张。</noscript>
<script type="module" src="/static/firecracker/systems.js"></script>

最后一档容易多算一页。所有机器都写过，就都改用了自己的匿名页。原文件页可能还在宿主页缓存里，但已经没有哪台机器通过这处映射引用它。问题要是改成宿主一共还留着多少页，单靠这组进程的 PSS 就答不出来了。

## 差分快照能直接拿私有页清单吗？

让甲改一个字节，保存一次成功的快照。它一直用着那张私有页，后来只读，没再改。现在再存一份差分。仅凭「它是私有页」，你无法断定上次保存以后写过它。

反过来，甲先写 B 再写回 A。内容和原文件相同，两次写都发生过。启用脏页跟踪，光靠写入记录也推不出最后的内容有变化。

去看[上游测试](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/memory.rs#L1511-L1527)，同一个 `snapshot_file` 被调用两次。开关是 `dirty_page_tracking`，断言检查的是有没有位图。两次[建映射](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/memory.rs#L1109-L1116)用的都是 `MAP_PRIVATE`。一个决定写去哪里，另一个决定如何记住这段时间写过哪些页。[第十一课继续追那张位图](/blog/firecracker-snapshot/#dirty)。

<div id="followup"></div>

## 再问一步，可以直接改底下的文件，给所有机器打补丁吗？

甲还没碰快照里的下一页，乙刚读过。管理员在宿主上原地改掉这页。甲第一次读，乙第二次读，各该看见哪个版本？

<details>
<summary>这回不能填两个确定的字母</summary>

[`mmap(2)`](https://man7.org/linux/man-pages/man2/mmap.2.html) 对建立私有映射后底层文件的修改是否可见没有给出可以依赖的承诺。前面实验从映射这头写，现在换了写入方向。应给新机器准备一份新版本，原来那份在旧机器使用期间保持不变。

</details>
