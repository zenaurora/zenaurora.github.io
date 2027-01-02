---
title: "新块只差一行，为什么有时宁可再存一整份？"
description: "给一份 PREFIX 报价，把 32 字节的前驱 ID 和后续解码算进去。再按 LFPACK 目录找回对象，区分复用成功与认证成功。"
date: 2027-01-01
order: 10
authors: [maokaihe]
tags: [LayerFS, Rust, "fully AI"]
---

<link rel="stylesheet" href="/static/layerfs/reading.css">
<script type="module" src="/static/layerfs/course.js"></script>

[全部课程](/blog/layerfs/)　/　第 10 课，共 20 课

旧块叫 C。Agent 改了一行，得到新块 C′。两块几乎一样，ObjectId 却已经不同。第 8 课可以让文件里其余没改的块继续共用，对眼前这个 C′ 还可以省多少？

假设压缩器给出两个数字。C′ 单独压缩是 100 字节。借 C 作字典只要 80 字节。其他相同的记录头暂且约掉。你会存哪一个？

**在这个例子里，存 100 字节的那份更省。** 借字典的那份还得告诉将来的读者去哪里找 C。光是 C 的 ObjectId 就要 32 字节，`80 + 32 = 112`。

## 先替将来要读文件的人算一笔账

对普通文件和块的 payload，[编码表](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/docs/architecture/core/physical-storage/encoding.md)提供三种常见选择。

| 记录 | 记录里有什么 | 第一次冷读要准备什么 |
| --- | --- | --- |
| STORED | 原始字节 | 这条记录 |
| FULL | 独立压缩帧 | 这条记录和解压器 |
| PREFIX | base 的 ID 和依赖它的压缩帧 | 先还原 base 的原始 payload，再用它做 zstd 前缀字典 |

PREFIX 不要求 C′ 的开头等于 C，也没有按文本行做 diff。它允许压缩器借用前一份数据。普通元数据记录另有布局，不能把这个小表套到每一种页上。

现在把 80 换成 20。`20 + 32 = 52`，看起来可以省将近一半。再加一个条件，C 自己也借了一个旧块 B，B 又借了 A。用户只为 C′ 请求 5 字节，冷读却要按下面的方向解开。

```text
引用顺序    C′ → C → B → A
还原顺序    A  → B → C → C′
```

[select.rs](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-storage/src/encoding/delta/select.rs) 会检查候选是否可用、角色是否一致，还算深度和整条链的工作量。默认整文件深度上限 16，Chunk 为 8。达到上限或加上新对象后超出预算时，可以改用链上独立根试一次。翻到 `rebased_delta_kept`，会发现这种换过基底的候选要更划算才留下，记录长度至多为 FULL 的一半。这里比较的是**完整记录**，要把刚才约掉的头也算回来。

单独编码也要付成本。数据不易压缩时可以探测，最终用 STORED 直接留原文。连续多次试同一个 base 都输，后面还可以跳过一些试算。若工作负载改成大量冷随机读，哪怕再省几个字节，也值得同时测一测多走一层的代价。

## C 是谁推荐的

用块序号猜前驱最省事。假设新版本在最前面插入一段，刚好形成一块 X。

```text
序号      0   1   2   3   4
旧        A   B   C   D
新        X   A   B   C′  D
```

照第四列选，给 C′ 推荐的会是 D。把注意力移到两边完全相同的 A 和 B。它们都在告诉我们，新流的坐标已经偏移了。

[Aligner](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-content/src/file/mapping/align.rs) 借相同块校准新旧字节坐标，再按覆盖范围找重叠的旧 extent。这样 C′ 有机会拿到 C。找不到直接重叠时，还可以考虑最近未动邻居的后继，越过旧结尾时可以提示末块。光读旧映射就可以做这些判断。

这里有两个时刻要分开。交给 Storage 的 predecessor hint 可以缺失，猜错也只是少一次省空间的机会，C′ 的规范字节和 ObjectId 已经定了。**一旦 Storage 真把 C 写进 PREFIX 记录，C 就成了解码所需的依赖。** 这条边以后连垃圾回收也得认。

## 给 Reader 一张能找到 C′ 的地图

`ObjectId` 只说要读哪个对象。Store 还要给出 locator，说明数值 pack id、组和记录位置。整包封好后，物理字节另算 SHA-256 得到 `ObjectKey`。改编码可以换掉整包的 key，读到的 C′ 仍能通过相同的 ObjectId 校验。

打开 [layout.rs](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-storage/src/pack/layout.rs)。先只看当前写入的 Chunk 包，假设有两组。这里的整数用小端，正好和第 6 课手写的对象头不同。

```text
 0..8     "LFPACK\0\0"
 8..24    version=25 | groups=2 | used | reserved=0   (u32 LE)
24..40    start | encoded_len | decoded_len | codec
40..56    start | encoded_len | decoded_len | codec
56..used  group 0 | group 1
一组内     count | end[0] | end[1] | ... | records
```

不必一次记住布局。试着跳过第一组直接找第二组。控制区 24 字节，两个目录项各 16 字节，所以第一组起点为 56。如果两组分别长 90 和 60，第二组必须从 146 开始，`used` 为 206。若目录写 145，就有一个字节同时落进两组。进到组里，逐条记录的 end 也必须递增，才能切出可靠的边界。

接下来换个版本号再算。同样是两组，如果是当前 WholeFile 的紧凑目录，每项只用 4 字节，起点就成了 32。读代码时看到 reserved region 的老注释要留心版本。早期为追加预留目录空间，当前 sized 格式封包后不再追加，只写实际条数。

| 物理 lane | 当前写版本 | 单独分组的原因 |
| --- | --- | --- |
| Ordinary | 26 | 树页和元数据，可做组级压缩，部分页还有池化或程序编码 |
| Chunk | 25 | 大文件分块，记录保留原长度 |
| WholeFile | 23 | 小文件数量多，目录只需每组 4 字节起点，记录省去可推导长度 |
| Singleton | 16 | 单条整文件记录塞不进常规 256 KiB 包时单放 |

这里的 lane 是打包格式的分组。下一课的 publish lane 决定哪个写者能推进历史。两件事碰巧共用一个词。

## 写进去，再读出来

沿 [Save](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-storage/src/save/operation.rs) 看 C′。它和其他已定稿对象一起到达，凑够 512 个或碰到字节预算就处理一波。查询已有成员、引用和候选。若同 ID、角色与长度的对象已经存在，可以直接复用。

新对象先交代子引用。找不到必要的子对象，返回 `MissingDependency`。编码选定后进入相应组，待发的父若还指向未封的子组，先封子组再发布。遇到两个写者同时判定对象缺失，要以最终插入的定位为准，落败者读回核对。`finish` 收尾并等待在途波次。此刻从 blue 读到什么，仍由历史 head 决定。

反过来沿 [Reader](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-storage/src/read/objects.rs) 走。先批量取定位，核对可见范围、包目录、组和记录边界。小包或密集读取可以取整包，稀疏读取只拿完整组。若遇 PREFIX，先走到独立基底，逐层还原。重建规范头，检查长度、角色，最后按期望 ID 认证。[PackCache](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-storage/src/pack/cache.rs) 能复用已经读过的实体，也要防止同一数值 pack id 悄悄换成另一份描述或字节。只拿了部分组时尤其不能假设整包已经验证过。

## 一次成功的 Save 能证明旧副本完好吗

[exact_reuse_trust.rs](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-storage/tests/save/exact_reuse_trust.rs#L64) 给了一个干净的反例。已有 ID、长度和角色都对，物理副本后来坏了。再次 Save 正好走精确复用，连旧包都不必读。这一步能成功。直到真正去读，认证才发现问题。

所以重新导入相同文件不能替代巡检。再考虑反方向的运维操作，即使用户已经删掉最后一条直接指向 C 的旧历史，也要先查 C′ 有没有借 C 解码。要么保留这条依赖，要么先把保留下来的对象重新编码并验证。开头省下来的几十个字节，到这里仍然影响系统该怎么做。

---

[← 第 09 课](/blog/layerfs/inodes/)　·　[全部课程](/blog/layerfs/)　·　[第 11 课 →](/blog/layerfs/store/)
