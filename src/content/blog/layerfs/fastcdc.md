---
title: "FastCDC 在 211 命中，为什么第一块只收到 55？"
description: "从两个十进制字节手算一次切分。把 Read 断在它们之间，找出短读、文件长度和真正块边界的区别。"
date: 2027-01-01
order: 7
authors: [maokaihe]
tags: [LayerFS, Rust, "fully AI"]
---

<link rel="stylesheet" href="/static/layerfs/reading.css">
<script type="module" src="/static/layerfs/course.js"></script>

[全部课程](/blog/layerfs/)　/　第 07 课，共 20 课

假设文件够大，扫描器已经收下开头 8192 个字节。接下来的两个字节，按十进制写，是 55 和 211。我们选它们有个原因。FastCDC 看见 55 会继续，看到 211 就决定切一刀。

```text
偏移     8191    8192    8193    8194
字节       ·       55     211       0
```

那第一块的最后一个字节是什么？再加一个条件。如果第一次 `Read` 恰好在 55 后面返回，答案会变吗？

要回答它，先往调用者方向退一层。只有程序真的走进分块器，这两个问题才有意义。

## 100000 个字节，能切出几块

[仓库里有段 Rust 样例](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-content/tests/file/complete.rs#L145)，给 100000 个字节，得到六个块长。

```text
16396 + 17093 + 16413 + 20273 + 19016 + 10809 = 100000
```

可把同一份文件交给默认的完整文件构造，连第一刀都不会切。样例直接调用 `FastCdc::new().scan`，正常入口先查 [ConstructionPolicy](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-content/src/policy.rs)。

| 文件长度（字节） | 默认选择 | 怎样读内容 |
| --- | --- | --- |
| 0 | Empty | FileState 引用空的 extent 叶 |
| 1 到 131071 | WholeFile | 从一个整文件对象取全部字节 |
| 131072 起 | Chunked | 从 FileState 进入映射树，在叶子里找 Chunk |

默认 cutoff 是 128 KiB，可以选 128 KiB 到 1 MiB 之间的 2 的幂。以具体 Store 记录的策略为准。**文件要多长才开始分块**和**一块最多有多长**是两个问题。100 KiB 的文件超过一个 Chunk 的上限，仍然可以安稳地待在一个 WholeFile 里。

## 为什么要让字节自己决定切点

把一段长数据缩成每组四个字母，先试固定大小分块。只往开头加一个 x。

```text
原来   abcd | efgh | ijkl | mnop
插入   xabc | defg | hijk | lmno | p
```

旧的十六个字母全都还在，去用新块的 ID 查旧库，却没有一组能直接对上。换成 20 MiB 的文件，每 16 KiB 一组，麻烦就会一直传到文件尾。

FastCDC 让离切点较近的内容参与决定边界。插入以后，两条流有机会重新在相同内容附近切开。它也得防着数据一直不给合适的切点，所以每一块都带着三道长度限制。

```text
块内偏移    0        8192       16384                 32768
            | 直接收下 | 较难命中 | 较容易命中             | 强切
```

开头 8192 字节直接收下，不参与这段滚动计算。到 16384 以前用更严格的 small mask，之后用更容易命中的 large mask。达到 32768 就强制切。目标长度 16384 只是换掩码的位置。

## 现在算开头那一刀

取长度恰好为 131072 的输入，前 8192 字节任意，再放 55、211，其余补零。`GEAR` 是一张用一个字节作下标的表，里面有 256 个 u64。把某个字节 x 加入滚动状态，可以先按这行算术理解。

```text
每次一个字节     h'  = 2h + GEAR[x]
连续处理 a、b    h'' = 4h + 2 × GEAR[a] + GEAR[b]
```

所有结果只保留低 64 位。每多来一个字节，旧项就又左移一位。这也解释了为什么很久以前的输入最终会被移出这个状态。

[scan_region](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-content/src/file/cdc.rs#L134) 把两步合在一次循环里。第一步已经提前多左移了一位，所以连同用来判断的掩码也左移一位。此处起始 h 为零。

| 刚处理的字节 | 算出的状态 | 掩码 | 按位与的结果 |
| --- | --- | --- | --- |
| 55 | `0xd7aafe7e4b5ef2d0` | `0x0001b20606a6e000` | `0xb2060206e000` |
| 211 | `0xf24b04342c0c0157` | `0x0000d90303537000` | 0 |

第一行用 `GEAR[55] = 0x6bd57f3f25af7968` 左移一位。第二行加上 `GEAR[211] = 0x1aa005b5e0ad0e87`。零说明条件满足。现在最容易多算一个字节。看看命中之后的两处代码，下面省略了中间的分支。

```rust
// scan_region，在一对的第二个字节命中
return (hash, Some(cursor + 1));

// consume，拿返回的 end 切输入
self.chunk.extend_from_slice(&bytes[..end]);
self.emit(on_chunk, counters)?;
bytes = &bytes[end..];
```

这一对的 `cursor` 是 0，所以 `end` 是 1。Rust 切片的右端不包含在内。原来那 8192 字节只追加了 55，**第一块长 8193，211 留给下一块**。若第一个字节就命中，两个都会留下。

<details>
<summary>想换一对数字？从仓库根目录读出 GEAR 表，自己改 a 和 b</summary>

这段 Python 只模拟第一对候选。换成 0 和 1 时，注意观察两个掩码结果。

```python
from pathlib import Path
import re
src = Path("core/crates/layerfs-content/src/file/cdc.rs").read_text()
table = src.split("const GEAR:")[1].split("];")[0]
gear = [int(v, 16) for v in re.findall(r"0x[0-9a-f]{16}", table)]
assert len(gear) == 256
wrap = (1 << 64) - 1
a, b = 55, 211
h = 0
h = ((h << 2) + (gear[a] << 1)) & wrap
first = h & 0x0001b20606a6e000
print(hex(h), hex(first))
h = (h + gear[b]) & wrap
second = h & 0x0000d90303537000
print(hex(h), hex(second))
print(8192 if not first else 8193 if not second else "continue")
```

</details>

## 「更容易命中」到底容易多少

回到 [cdc.rs 的两个掩码](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-content/src/file/cdc.rs#L22)。先数普通掩码里有多少个二进制 1，别把十六进制字符数当成位数。

```text
small   0000 d903 0353 7000      7 + 6 + 3 = 16 位
large   0000 d901 0353 0000      6 + 6 + 0 = 12 位
```

`h & mask == 0` 要求被选中的位全部为零。**假设**每个被检查的位都像独立公平的硬币，单次命中机会会从 `1/65536` 变成 `1/4096`，放宽了 16 倍。最小长度先挡掉太短的块，过了目标以后再鼓励收尾，最坏还有最大值兜底。

这个模型不能用来声称「实际平均块长恰好是 16 KiB」。相邻滚动状态有联系，输入也可能是大片相同的零。即使某个短片段里的状态已经忘掉了前面的插入，两个扫描器也可能有一个尚在最短段、一个已经进入严格掩码区。它们还需要在各自允许的区间碰到共同切点，才能重新对齐。

如果面试官追问「换成固定大小分块会丢多少去重」，先问编辑模式。数据库镜像常在固定页内等长覆盖，固定边界起初就没有后移，算位置还特别便宜。频繁在头部插入的文本归档更值得付出 CDC 的扫描成本。我会在相同输入上同时记录每版新增的不同块字节、块数、分块 CPU 时间和一次冷范围读取涉及的对象数。只看最后压缩包大小会把下一层的压缩收益也算给 CDC。

## 只改变 Read 返回的时机

现在让第一次 `Read` 只交出 8193 个字节。最末的 55 没有搭档。直接发出一块似乎刚好能答对开头这道题，可如果第二个字节从 211 换成一个不会命中的值，提前发出的块就再也拿不回来了。

扫描器把 55 放进 `pending: Option<u8>`。下次读到 211，取出 55 交给 [process_pending_pair](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-content/src/file/cdc.rs#L249)。看第二项命中的三行。

```rust
self.chunk.push(first);
self.emit(on_chunk, counters)?;
self.chunk.push(second);
```

和上一次切片的答案完全相同。短读只改变控制流。真正读到 EOF 才把非空余量交作尾块，尾块可以小于 8192。扫描只需要一个块缓冲和一个读缓冲，各 32 KiB。相同策略、相同输入的完整构造不应因调用者用多大的读缓冲而换根。

### 为什么它交给你的是回调，不能简单地 collect 一堆切片

[FastCdc::scan](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-content/src/file/cdc.rs#L70) 要求 `F: FnMut(&[u8]) -> ContentResult<()>`。调用者可以在闭包里累加长度、更新计数，或者立刻构造一个有自己所有权的对象。回调一旦返回，扫描器就能复用那块内存。这解释了为什么可以扫描一个比内存大得多的输入。

如果我想把每个切片原样塞进外面的 `Vec<&[u8]>`，等扫描结束一起发给另一条线程呢？下一块可能已经重用了上一块的位置，借用也没有被允许活那么久。可以给异步消费者交付有所有权的缓冲，或者设计一个有界的缓冲池。选前者得付复制或转移的成本，选后者得在池空时等消费者归还。把「切块缓冲有界」推广到整条流水线，还差一个[背压机制](/blog/layerfs/capture/#backpressure)。

## 从两个字节走到 1 GiB 的零

如果输入全是零，按这份固定的 profile，每块都会走到 32768 的上限。1 GiB 正好有 32768 个这样的块。我们已经知道它们内容相同，难道还要把 GEAR 的加法做十亿次？

[zeros](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-content/src/file/cdc.rs#L569) 先处理至多 32 KiB，消除零段开始前任意数据的影响。随后每 32 KiB，连同奇数个字节留下的 pending 在内，扫描状态会重复。于是中间完整周期可以表示成「同一零块 × 次数」，末尾余数再扫描。省下的是计算，逻辑文件长度和映射仍得对得上。

这项优化依赖具体的切块规则。换一张 GEAR 表、掩码、种子或阈值，就得重新说明为什么这个周期还成立。[profile_id](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-content/src/file/cdc.rs#L29) 把参数纳入摘要，FileState 记住映射 profile，不兼容时读取会拒绝。GEAR 决定哪里切，每块叫什么仍由 ObjectId 决定。

还剩一个很诱人的推论。既然换缓冲大小也不会改变根，那么把文件中的一个字节改掉再改回来，也会回到原根吧？下一课只用一份全零文件就能看出，这两次操作给了构造器不同的输入。

---

[← 第 06 课](/blog/layerfs/objects/)　·　[全部课程](/blog/layerfs/)　·　[第 08 课 →](/blog/layerfs/extents/)
