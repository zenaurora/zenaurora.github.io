---
title: "名字被别人占了，怎样找回原来那个文件？"
description: "把 limits.txt 搬进 conf，再在原地创建同名文件。沿两棵索引区分硬链接、符号链接、serial、路径提示和跨版本查找。"
date: 2027-01-01
order: 9
authors: [maokaihe]
tags: [LayerFS, Rust, "fully AI"]
---

<link rel="stylesheet" href="/static/layerfs/reading.css">
<script type="module" src="/static/layerfs/course.js"></script>

[全部课程](/blog/layerfs/)　/　第 09 课，共 20 课

Bob 把 `/limits.txt` 搬进 `/conf/`。Chao 恰好在旧位置又建了一个叫 `limits.txt` 的文件，内容也照抄了一遍。你要把 Alice 给**原来那个文件**做的修改带过来。按原路径追会找错。按内容找呢？两份恰好一模一样。

再把问题变难一点。原文件还有一个硬链接 `/backup`，另有一个符号链接 `/current`，目标是相对路径 `limits.txt`。从移动到重建，谁跟着原文件走？谁会悄悄换成新文件？

## 把路径拆开存

先画出事情发生前的[文件系统树](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/docs/architecture/core/filesystem-trees/README.md)。这里用教学编号，S 是一组文件身份的分配域。只看三处，根目录 7、子目录 19 和文件 42。

```text
FilesystemRoot(scope=S, root=7)
  inode table
     7   dir      → D0
    19   dir      → D1
    42   file     → F     namespace_ref_count=2
    57   symlink  → "limits.txt"

  D0     backup → 42     conf → 19
         current → 57    limits.txt → 42
  D1     (empty)
```

如果你在找 `/limits.txt` 这一整串字节，图里找不到。沿树走一趟，路径才出现。

1. 从根 serial 7 在 inode 表里找到目录内容 D0。
2. D0 的目录页按名字的原始字节排序。用 `limits.txt` 查到 42。
3. 拿 42 再查按 serial 排序的 inode 表，得到类型、内容根 F、名字引用数 2 等信息。

把第二步换成 `backup`，第三步完全相同。换成 `current`，第三步得到的是符号链接 57。要跟随它，还得从链接所在的目录重新解释 `limits.txt` 这串字节。

## 现在只动两条目录项

Bob 从 D0 删掉 `limits.txt → 42`，往 D1 加 `limits.txt → 42`。假设没有覆盖已有目标。随后 Chao 在 D0 新建 `limits.txt → 108`，初始内容也取 F。可以逐行用手沿上图查名字。

| 打开的路径 | 移动前 | 刚移动完 | 旧名被重新占用 |
| --- | --- | --- | --- |
| `/limits.txt` | 42 | 找不到 | 108 |
| `/conf/limits.txt` | 找不到 | 42 | 42 |
| `/backup` | 42 | 42 | 42 |
| `/current`，跟随链接 | 42 | 找不到 | 108 |

最容易漏看的是最后一格。57 里那串字符一次也没变过。它先悬空，随后又能打开，打开的却换成了 108。给 42 写入 Alice 的内容，`backup` 和 `conf/limits.txt` 一起变，`current` 读到的仍是 Chao 的副本。如果程序早在移动前就打开了 `current`，手里已有的 fd 又会继续读 42。

这套表示还让大目录移动便宜了一些。把 `conf` 改名为 `settings`，父目录换一条指向 19 的绑定，子树里没有几万个绝对路径前缀要改。受影响的父目录及元数据仍须更新。

## 如果编辑器也在场，Bob 改的还是 42 吗

把表格拨回第一列。你已经打开 `/limits.txt`，拿着 fd 9，光标停在文件开头。编辑器打算把 `10` 存成 `12`。只看保存后的 `/limits.txt`，下列两种实现没有区别。**你能用一次读取分辨它们吗？**

```text
甲  沿 limits.txt 找到 42，原位改掉最后一个数字
乙  写完一个新文件 tmp（编号 63），再 rename(tmp, limits.txt)
```

<details>
<summary>我选了读 /backup。换成从 fd 9 读也可以吗？</summary>

等保存完成，假设没有别的写入，也没有应用自己的读缓冲。两种读法都行。

| 保存以后 | 重新打开 limits.txt | 从 backup 读 | 从 fd 9 读 | 42 的 nlink |
| --- | --- | --- | --- | --- |
| 甲 | 42，读到 12 | 12 | 12 | 2 |
| 乙 | 63，读到 12 | 10 | 10 | 1 |

甲改的是 inode 42 指向的内容。乙让一个新名字占住目标位置，同时撤掉 42 的一条名字引用。fd 9 保证还有人能用 42，它没有给 `nlink` 加一。再删掉 `backup`，乙里的 42 才会变成名字数为零、仍有人在读的文件。

</details>

这个区别会传到历史里。[树更新的统计规则](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/docs/architecture/core/filesystem-trees/updates.md#L134)有一项按普通文件长度乘以名字引用数计。假设甲又在末尾加了 100 字节，两个名字都能读到这段，按名字算的字节量增加 200。该文件只需构造一次新内容。最后 pack 增加多少，还要看旧对象能复用多少。

现在换成做合并。Alice 编辑 42，Bob 用乙保存了另一个版本。你能把它简化成「Alice 和 Bob 都改了 42，做一次文本合并」吗？先在纸上给 63 留一个位置。哪份内容属于哪个身份、哪个名字还指着它，得一起决定。[第 17 课](/blog/layerfs/merge/)会用到这两张表。

## 谁能保证两条分支不会都分到 108

这里有个很自然也很危险的实现。各自找本分支见过的最大 serial，加一就好。两个 Agent 从同一个版本起步，同时新建两个毫不相关的文件。两边的最大值一样，新文件也就拿到了相同的编号。合并器会把它们当成同一身份的两次变化。

LayerFS 用 `(scope, serial)` 认身份。同一 LayerStack 的各分支共享分配域。[持久化分配器](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-persistence/src/history/counters/allocation.rs)在一次事务里推进这个域的高水位，一次可以给调用者整段编号。

```text
原高水位 100
A 申请 1024 个     [101,1125)      新高水位 1124
B 申请 1024 个     [1125,2149)     新高水位 2148
```

A 只用掉 101 就退出，剩下的 1023 个也不会再发出去。删除项目仍保留 scope 的分配行。第 4 课的旧引用和更早的历史里都可能出现旧编号。允许编号有洞，就不用证明每一处旧引用都消失了才敢发新号。

读[分配样例](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-persistence/tests/history/allocation.rs#L8)时可以把数字缩小。新域连续申请 1、2、5、1 个，依次得到 `[1,2)`、`[2,4)`、`[4,9)` 和 `[9,10)`。另一个域仍可从 1 开始。「永不复用」的范围就在这里。

挂载侧由 [InodeSerials](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-vfs/src/binding/serials.rs) 分窗补充编号，导入能按扫描到的条目数预留，直写 API 也有池。Content 消费已经合法的编号。按两次 serial 的差值估算中间创建的文件数会高估，假定每创建一个文件必做一次跨进程预留也会高估。

## 已知 42，倒着走为什么贵了

现在站到 diff 的调用者这边。它发现 inode 42 变了，想给人看一个文件名。再看第一张图，42 里面根本没有箭头指回 D0 或 D1。给它加一个 `path` 字段也不够。移入 `conf` 后，它仍有两个正确答案。

**只想显示一条路径。** [locate](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-content/src/filesystem/tree/entries.rs#L218) 从根广度优先走目录。遇到目标时用的这一行很能说明它的用途。

```rust
found.entry(serial).or_insert_with(|| join(&path, name));
```

已经登记了就不再替换。在上例中，遍历根目录就能见到 `backup`，不用等走进 `conf`。调用还有一个最多列多少个目录的 `limit`。假设删去根目录里的硬链接 `backup`，只给列一个目录的预算。根目录已经看完，`conf` 却还没机会展开。此时结果里没有 42，不能据此判断它已经被删除。

**想恢复所有名字。** 历史可以留下 [binding hints](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/docs/architecture/core/compare-and-merge/README.md)，例如「42 上次在 7 下叫 limits.txt」。照着去问现在的 D0，返回 108，这条提示就作废了。即使 `backup` 命中，也只交代了两个名字中的一个。对照引用数，证据不足就回树里继续找。提示节省的是碰巧猜对时的工作。

**想知道某条路径历来指向谁。** [PathAcross](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-content/src/compare/across.rs#L183) 固定的是路径。它利用上一窗口的 serial 链预测后续需要哪些页，批量取回，再按各自的根核对。相邻历史没动目录时，这能少走许多数据库往返。给它喂 `/limits.txt`，三个版本的正确答案依次为 42、缺失、108。

回到 Alice 的修改。我们要追的那一条线从头到尾是 42。哪怕最后把 `backup` 和 `conf/limits.txt` 都删除，已打开的程序仍可能握着 42，下一棵提交树却没有一条路径能到它。[第 13 课](/blog/layerfs/generations/)会解释怎样单独照顾这个失去名字的文件。

---

[← 第 08 课](/blog/layerfs/extents/)　·　[全部课程](/blog/layerfs/)　·　[第 10 课 →](/blog/layerfs/packs/)
