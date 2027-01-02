---
title: "把第 101 个字节改回零，为什么文件根没回来？"
description: "用三幅只差一格的映射图，推导局部编辑、B+ 树导航、same_file_bytes 和带内存预算的范围读取。"
date: 2027-01-01
order: 8
authors: [maokaihe]
tags: [LayerFS, Rust, "fully AI"]
---

<link rel="stylesheet" href="/static/layerfs/reading.css">
<script type="module" src="/static/layerfs/course.js"></script>

[全部课程](/blog/layerfs/)　/　第 08 课，共 20 课

有一份 128 KiB 的全零文件。默认策略，做一次完整构造，记下文件根 R。现在请两个人各做一件事。

- Alice 把原文件读出来，改用每次读 1 字节的输入流，再做一次完整构造。
- Bob 在偏移 100 写一个 X，完成这次局部编辑。拿结果再做第二次局部编辑，把 X 改回零。

两人交回来的文件从头到尾都是零。Alice 得到 R。Bob 却可能拿回来另一个根。第 7 课我们花了那么大力气保证切分稳定，哪里出了差别？

## 只画第一个块

128 KiB 全零数据会切成四个 32 KiB 的块，每个都能引用同一份零块 Z。省去不变的后三块。中括号里的两个数是从**源块内部**取字节的位置，右端不含。

```text
完整构造   Z[0..32768]
写入 X     Z[0..100]  X[0..1]  Z[101..32768]
再写 0     Z[0..100]  Q[0..1]  Z[101..32768]
```

Q 只装一个零。它和 Z 都只含零，长度却差了 32767 字节，编码自然不同。Bob 第二次编辑给了构造器一个旧映射，以及「用这一个零替换 X」的指令。左右两段原封不动地继承，中间补上一小块 Q。若相邻切片取自同一对象而且源区间连续，可以并回一段。这里横着一个 Q，两个条件都不满足。

刚才画的每一段，在 [node.rs](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-content/src/file/mapping/node.rs#L27) 里只要三个字段。

```rust
pub struct ExtentSlice {
    payload_object_id: ObjectId,
    source_offset: u32,
    logical_length: u32,
}
```

最后一行最右段的三个值依次是 Z 的 ID、101、32667。把三个长度相加，`100 + 1 + 32667 = 32768`。总长和第一行一样，描述这份映射的字节却变了。映射页换 ID，`FileState.mapping_root` 随之改变，最后文件根也变了。

**完整构造的输入是字节流和策略。局部编辑的输入还包括旧映射和编辑边界。** 两个算法都可以是确定的。

注意 Bob 必须真的完成第一次编辑，再拿结果做第二次。如果对原文件直接用零盖零，[noop 比较](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-content/src/file/edit/noop.rs) 按 64 KiB 窗口发现替换前后一致，就能原样交回 R。把两个操作提前消成一次，会让这个反例消失。

## 假设你要给 diff 写一个快捷判断

```rust
if left == right {
    return Ok(true);
}
```

这段来自 [same_file_bytes_within](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-content/src/compare/bytes.rs#L25)。现在想补一句 `else { return Ok(false); }`，刚才的例子已经足够否决它。那改成比较长度呢？让 Bob 暂停在 X 那一行，长度一次也没变过。

不设上限的 `same_file_bytes` 先用根相同确认相等，读两边根后用长度不同排除相等。剩下的情况同时推进两边的 extent 游标。两边能确认相同的完整 extent 可以跳过，其余区间分窗口读字节，每侧按 256 KiB 比较，第一次不同就返回。注意第一行的一大段和第三行的三个小段无法逐项对齐。程序可能多读接缝周围的一段，不能保证只读偏移 100 那一个字节。

调用者如果选了带 `limit` 的版本，两个根不同而文件又超过上限，也会得到 false。临界区里的调用者愿意放弃这次确认相同的机会，以免让其他写者一直等着。读到一个布尔结果，值得往上多看一层是谁传的预算。

[仓库的时间合并样例](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-content/tests/merge_time/folders.rs#L390) 把这个选择放进了一个真实的调用场景。文件有 200000 字节。`same` 和 `back` 交换了完整构造与局部编辑的位置，需要保住原有时间。`other` 只在偏移 150000 翻了一个比特。只看根会误伤前两组，只看长度会漏掉最后一组。

## 为什么不干脆每次都从头切

想象 Bob 改的是一个几 GiB 的索引。按最终字节重做整份文件，最坏要为改一个字节重新读完整个索引。保留旧切片省了这次扫描，代价就是上面那个稍微麻烦的比较器。

要让复用真正划算，映射本身也不能是一份每次都要重写的大数组。这里用 B+ 树。叶页存切片，内部页存 `ChildDescriptor`，包括累计逻辑字节终点、累计 extent 数和子页 ID。非根页通常放 64 到 128 条，根叶允许为空。`FileState` 保存总长、extent 总数、树高、profile 和映射根。

拿另一个缩小的树看一次导航。假设三个子树在父页上的累计终点如下。

```text
子树         甲           乙             丙
范围      [0,40000)   [40000,95000)   [95000,170000)
累计终点     40000        95000          170000
```

找偏移 40000，选第一个**严格大于**它的终点 95000，再减掉上一个终点 40000，就落在乙的局部偏移 0。如果在甲中间加一个字节，父页上几个累计数得更新。乙、丙内部的局部坐标一个也没变，它们的整棵子树还能沿用原 ID。

### 第二次编辑说的 50 指哪一个 50

[EditSequence](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-content/src/file/edit/apply.rs) 用每次操作之后的当前坐标。为了算得清，把长度缩到 100，把 `[20,30)` 换成 4 字节，再在位置 50 插入 3 字节。第一步少了 6 字节，所以此时的 50 对应原来的 56。转换成只向前走的基底游标，计划长这样。

```text
Retain  [0,20)
Replace [20,30) → 4 B
Retain  [30,56)
Replace [56,56) → 3 B
Retain  [56,100)          合计 97 B
```

这里仅演算坐标。小于 cutoff 的结果会走 Empty 或 WholeFile，从小跨到大需要重新扫描。前后都是 Chunked 时，才值得打开 [tree.rs](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-content/src/file/edit/tree.rs) 追 `split`、`concat_optional` 和 `join`。在两端切开旧树，去掉中段，扫描替换内容，再拼起左右子树并平衡接缝。施工可以复用无关的子树，前面的相等性检查仍可能读取旧内容。

<div id="ten-gib"></div>

## 10 GiB 里改一字节，能报一个 I/O 数字吗

面试官让你估算。先给一个可以算的版本。已保存的 10 GiB 全零文件由默认策略完整构造，当前是 Chunked，每块 32 KiB。无其他元数据改变的干扰，编辑计划明确告诉内容层「只替换偏移 100 这一个字节」。先只算逻辑表示。

```text
原来的 extent 数    10 × 1024 × 1024 / 32 = 327680
原来的零块种类      1
第一个 extent       左 100 B ＋ 新 1 B ＋ 右 32667 B
新的 extent 数      327680 − 1 ＋ 3 = 327682
```

块与块之间为什么没被拼成一个超长 Z？前一段刚取到 Z 的末尾，下一段就从 Z 的偏移 0 重新开始。源区间并不相接。若每个非根叶最多装 128 项，原来光叶子就至少有 2560 页。文件里不同的零块只有一种，可见「对象内容很重复」并不让映射工作自动消失。

沿 [apply_view](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-content/src/file/edit/apply.rs#L89) 看两件事。比较阶段和构造阶段共用 `PageCache`。前者先判断是否真的有差异，后者才按表示选择组装或局部编辑。只替换一个已知字节，能复用外围映射，仍可能为了确认一个旧字节而取出一整块，修改边界叶，重写通往新根的祖先，必要时还要平衡接缝。到磁盘一层，记录又可能和别的对象同组，甚至有 delta 前驱。

**只改变面试题的输入接口。** 改用编辑器把 10 GiB 全部写入一个新临时文件，再 rename 覆盖。用户眼里仍只改一个字节，内容层这次可能收到的是完整新文件。哪怕最后 Store 只新增很少对象，读入、扫描、构造和查重的工作也可能接近一次全量处理。

因此我会把答案分成三列报给对方。用户改了 1 B，这是已知量。第一种模型里 extent 净增 2 项，这是推导量。读盘字节、CPU 时间和最终新占用要看计划、缓存和包布局，这是需要观测的量。谁把其中一列直接当作其他两列，谁就解释不了这两种保存方式的性能差别。

## 倒过来，读偏移 98 到 103

回到 Bob 最后那一行。`read_range(98..103)` 要交出五个字节。先把请求和源坐标排齐。

| 请求区间 | 源切片 | 在结果里的位置 |
| --- | --- | --- |
| 98..100 | Z[98..100] | 0..2 |
| 100..101 | Q[0..1] | 2..3 |
| 101..103 | Z[101..103] | 3..5 |

这里有三份需求，却只有两个不同的 payload。把同一批里的 Z 只取一次，依次交付第一个 Z 切片、Q、第二个 Z 切片。数据库先返回谁都不应该影响最后的顺序。把这张表扩大到几百万行，便有了几种分别限制开销的办法。

| 要限制的成本 | 对应结构与数字 |
| --- | --- |
| 找位置 | [导航](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-content/src/file/mapping/read.rs) 每层一波最多 32 页，默认 PageCache 留 64 页，LRU 淘汰 |
| 搬字节 | 不知道长度时每波至多 32 个块、128 个需求，按 32 KiB 上限算是 1 MiB payload |
| 多看一点再组批 | [ObjectBatcher](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-content/src/object/batch.rs#L55) 知道长度时按预算装批。STREAM 最多前看 1024 个 ID、4096 个需求，单次规范字节预算为 32 × 32789 |
| 连续顺读 | [ReadStream](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-content/src/file/mapping/read.rs#L587) 跨相邻窗口保留映射遍历位置，payload 仍按本次需要取 |

`ObjectBatcher` 能先看 1024 个 ID，和一次拉回 1024 个最大块差得很远。拿到了对象长度就按预算装批，不知道长度时按最坏情况分波。文本搜索可能找到第一行就停，可以选更小的 SMALL。顺读完整文件仍然要传完整文件，省下的是同时捧在手里的数据。

[read_range](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-content/src/file/read.rs#L92) 的成功承诺很明确，要求的区间必须完整交付。越界、缺对象、角色不符或返回数量不对都应报错。假设第一波已经写进网络连接，第二波才发现对象损坏，函数会报错，却没法把发出去的字节收回来。需要完整结果的调用者得等成功再对外确认。

回到开头，如果你在评审一个用 `root != old_root` 标记「文件内容改变」的补丁，现在只需画出 Z、Q、Z 三段。还可以多问一句，调用者到底要判断存储结构变了，还是用户读到的字节变了？

---

[← 第 07 课](/blog/layerfs/fastcdc/)　·　[全部课程](/blog/layerfs/)　·　[第 09 课 →](/blog/layerfs/inodes/)
