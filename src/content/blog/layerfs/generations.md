---
title: "先截到 4，再扩到 8，EFGH 去哪了？"
description: "在八字节的交互图里看清 EOF、补零和继承。再把同一个问题换成目录名，读懂 whiteout、代际区间和 orphan。"
date: 2027-01-01
order: 13
authors: [maokaihe]
tags: [LayerFS, Rust, "fully AI"]
---

<link rel="stylesheet" href="/static/layerfs/reading.css">
<script type="module" src="/static/layerfs/course.js"></script>

[全部课程](/blog/layerfs/)　/　第 13 课，共 20 课

有个文件内容是 `ABCDEFGH`。把偏移 2、3 改成 xy，得到 `ABxyEFGH`。现在依次做两次 `truncate`，先缩到 4，再扩回 8。旧树里的 EFGH 从来没有被覆盖，扩回去能再读到它们吗？

如果你在实现一个只有「新写过的内容」的 Overlay，试一下最省事的读法。先查本地，找不到就去旧树补。偏移 4 没有任何新写，于是补出 E。**错在「找不到就去旧树补」漏了一个条件。这个位置还允许继承吗？**

## 看偏移 4，不用一次看完八格

在下面的图里向前走。截短到 4 时，偏移 4 已经在文件末尾，读一个字节会返回长度 0。再点一步，那里变成一个能读到的零字节，读操作返回长度 1。最后一步再盯住偏移 2 的 x，它的值没变，来源却换了。

<div class="lfs-lab" data-lfs-payload hidden></div>

图中 `0` 代表字节 `0x00`，不代表字符 `'0'`。把同一过程写成静态表，哪怕交互没有加载，也能看清这两个位置。

| 操作 | 长度 | 偏移 2 | 偏移 4 |
| --- | --- | --- | --- |
| 原文件 | 8 | C | E |
| 第 4 代写 xy 并封存 | 8 | x，来自第 4 代 | E，来自基底 |
| 第 5 代截短 | 4 | x，来自第 4 代 | EOF |
| 扩回 8，再在偏移 6 写 Z | 8 | x，来自第 4 代 | 零字节 |
| 安装第 4 代结果 | 8 | x，来自新基底 | 零字节 |

## 第 4 代为什么封存后还看得见

提交要花时间，其他程序还想继续写。LayerFS 在捕获时把当前 generation 封住，再开一代给后来的写者。SQL 行留在原处，靠数字区分哪些行能看。

```text
代号       -1      1    2    3       4          5
用途      orphan    已经装入基底     captured    active
                               ↑
                         installed=3
```

这里特意选了个中途状态。[WorkspaceState](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-overlay/src/contract/types.rs) 里 `installed=3`、`captured=Some(4)`、`active=5`。普通挂载能看见的私有行属于 **`(installed, active]`**。先找 5，再找 4，允许继承的空缺才去基底补。Commit 的 CapturedReader 只能看捕获时已有的版本，不能混进 5。

安装第 4 代后，`installed` 升到 4。可见区间只剩第 5 代，第 4 代已经退休（retired）。它贡献的 x、y 从新基底读出，旧 SQL 行即使还躺在盘上，也不再参与普通路径查询。图里单独画的 -1 留给失去名字的文件，稍后再看。

还有个直接影响读 `status` 的细节。`uncommitted()` 会把 active 的 dirty 计数和 sealed 计数相加。同一个 inode 若在封存前后各改一次，可以算两次。反过来，若冲突标记已经被装进本地基底，计数又可能看不见它。[最后一课](/blog/layerfs/review/)会遇到后者。

## 读这八个字节需要几张表

暂时把安装那一步往回拨。`·` 表示还没决定，需要继续向下问。

```text
offset          0 1 2 3 4 5 6 7
base            A B C D E F G H
g4              · · x y · · · ·
捕获结果         A B x y E F G H
g5              · · · · 0 0 Z 0
挂载结果         A B x y 0 0 Z 0
```

从新到旧算。第 5 代先决定尾四格，前四格交给第 4 代。第 4 代填 x、y。最终只剩 A 和 B 需要从原基底取。看 [compose_layers](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-overlay/src/payload/stream.rs)，它给出本地字节、还要继承的位图，以及能从引用片段取得的范围。`fs_data_ref` 可以指向已有内容，`fs_digest` 支持满足条件的追加摘要。真正向 Store 索取缺失内容仍在 owner 锁外。

现在只改偏移 1，把 B 明确写成一个零。倘若我们用数据区的 0 表示「没人写过」，读取就会错回 B。于是 `fs_data` 一个 4096 字节的 cell 可以另带 512 字节 validity 位图。`512 × 8 = 4096`，刚好每个字节一位。值是零、有效位为 1，就用这个零。

顺序写可以把完整 cell 组成最多 32 KiB 的稠密 run，不能跨 slot。空洞不用为每个零配一行。这里的块服务于可变写入，长度看起来和 FastCDC 的上限一样，却没有根据内容找切点。

## 旧数据有两种藏法

第一种，EFGH 在**更低的一层**。缩到 4 时，代码裁掉边界行超出的部分，并把 `inherited_cutoff` 降到 4。扩展只增加 size。长度回到 8，允许继承的位置仍然只到 4 之前。所以末尾四格读零，之后写 Z 才有了例外。

第二种，假设本代自己已经写过 2 GiB，再截短、扩回。那些旧行就在当前代，它们根本不用向下继承。只改 `inherited_cutoff` 这次就不够了。

少量尾行直接删。大范围收缩用 [fs_truncate](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/docs/architecture/engine/overlay/payload.md#L57) 记录按 cell 对齐的边界和递增的 epoch。假设同一位置有下面三件事。

```text
epoch 7    这格写过 P
epoch 8    截断覆盖这格，随后扩回
epoch 9    重新写入 Q
```

读的时候找到能覆盖这个位置的截断步骤。P 比它旧，要忽略。Q 比它新，可以保留。反复截短只保留仍会影响答案的台阶，物理删除交给后台 SWEEP 分批做。这样几百万行尾数据不会让一次 truncate 一直占住锁。

## 目录名也遇到了同样的麻烦

基底里有 `(目录 7, a) → 42`。当前代删除 a，如果只是把本地记录删干净，下次查旧树，a 又回来了。要表达明确的删除，需要留一个 whiteout。

翻到 [NameLayers](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-overlay/src/contract/types.rs) 看这个初看很绕的字段。

```rust
pub active: Option<Option<u64>>,
```

把外层 Option 读成「这一代有没有表态」，内层读成「它还让不让这个名字存在」。三种状态都缺不得。

| Rust 值 | 这一代的 fs_entry | 这次查找 |
| --- | --- | --- |
| None | 没有行 | 向下问，得到 42 |
| Some(None) | inode=NULL，inherited=42 | 明确不存在，到此为止 |
| Some(Some(81)) | inode=81，inherited=42 | 找到 81 |

如果在这里顺手调 `flatten()`，前两行就成了同一个值。一个已删的名字会和从未动过的名字无法区分。

[目录项里的 inherited](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-overlay/src/namespace/directory_entry.rs) 记这一行下方原来的 serial，没有绑定时为 0。在 whiteout 上方的新一代重建 a，下方看到的已经是缺席，不能永远抄 42。

还有一种情况只改变内容。程序打开 42，按 fd 写，目录名一动没动。`status` 从哪里得到路径？[fs_place](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-overlay/src/namespace/places.rs) 在基底 inode 本代首次变动时，记下内核见过的名字和上级目录位置。后续跟随新绑定与安装合并中的移动更新。内核即使 FORGET 了，工作区还知道这次改了哪里。新建文件则已经有名字变动记录。

## 一个不再有路径的读者

最后删掉 42 的全部硬链接，程序仍持有打开引用。路径查找必须回答「没有」，旧 fd 却还要读到原来的内容。[orphan](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/docs/architecture/engine/overlay/lifetimes.md#L70) 保存需要的旧根和代际上下界，元数据以及后续写可以放到 -1 域，原先各层的旧字节先保留。若只剩 lookup 引用，还能延迟建行。重新创建同名文件会分到新 serial。

[两个长寿命引用的例子](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-overlay/tests/custody/orphans.rs#L61)说明，`generation <= installed` 只能让一行退出当前视图。旧 fd 和尚未完成的 CapturedReader 都可能还用着它。等引用释放才适合清扫。

回到最上面的八格。安装完成，同一个挂载读到 `ABxy`、两个零、Z、一个零。另开一个挂载，从这次提交出发却会读到 `ABxyEFGH`。EFGH 一直好好地待在第 4 代的结果里。第 5 代只改变了谁还有资格读到它们。

---

[← 第 12 课](/blog/layerfs/overlay/)　·　[全部课程](/blog/layerfs/)　·　[第 14 课 →](/blog/layerfs/requests/)
