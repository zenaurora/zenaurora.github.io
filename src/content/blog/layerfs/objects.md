---
title: "存下一个 A，LayerFS 到底给哪 24 个字节起了名字？"
description: "亲手编码最小的非空 WholeFile。改坏一个长度字段，再看 ObjectId、格式校验和父节点约束各能发现什么。"
date: 2027-01-01
order: 6
authors: [maokaihe]
tags: [LayerFS, Rust, "fully AI"]
---

<link rel="stylesheet" href="/static/layerfs/reading.css">
<script type="module" src="/static/layerfs/course.js"></script>

[全部课程](/blog/layerfs/)　/　第 06 课，共 20 课

新建两个普通文件 `a` 和 `b`，各自写一个大写字母 A，没有换行。把它们提交到同一个 Store。猜猜 LayerFS 需要为这两个文件保留几份东西。

如果问的是目录里的名字，答案是两个。如果问的是可以独立改写的文件，答案也是两个。可是在存文件内容的地方，它们可以指向同一个对象。现在把 `a` 改成 B，`b` 应该继续读出 A。

要同时做到这些，最关键的决定是**给哪一段字节起名字**。

## 先用手把 A 包起来

字母 A 是十六进制的 `41`。假设我们直接拿 `41` 计算摘要。后来有人要存一个内容也恰好是 `41` 的大文件片段。拿回对象，读者怎么知道应该按整文件解释，还是按分块解释？

LayerFS 给不同用途的数据加上确定的格式。它把这种约定好的字节表示叫作 canonical encoding。直接把 Rust 结构体的内存倒出来会把填充、指针或本机字节序一起带走，换个进程就很难解释。这里每个字节都有规定。

从[整文件的构造代码](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-content/src/file/construction/bytes.rs#L25)往外数。先在 A 前面加 8 字节 `LFS5SML\0` 和 2 字节版本，得到 11 字节的 value。再补 4 字节记录 value 长度，得到 15 字节的 payload。最外面还要 4 字节魔数、1 字节 kind 和 4 字节 payload 长度。合计 24。

```text
偏移    十六进制                         意义
00      4c 46 53 4f                      LFSO
04      01                               kind
05      00 00 00 0f                      payload_len = 15
09      00 00 00 0b                      value_len = 11
13      4c 46 53 35 53 4d 4c 00          LFS5SML\0
21      00 01                            version = 1
23      41                               A
```

左列是十进制偏移。盯住偏移 8 和 12，一个是 `0f`，一个是 `0b`。它们相差的 4 个字节，恰好是内层长度字段本身。用 Python 的 `>` 指定大端，就能自己造出这份输入。

```python
import struct
value = b"LFS5SML\0" + struct.pack(">H", 1) + b"A"
obj = b"LFSO" + struct.pack(">BII", 1, len(value)+4, len(value)) + value
print(len(obj), obj.hex())
assert len(obj) == 24
```

这 24 字节描述的是逻辑对象。它没有目录名、权限和 inode 编号。现在把文件改名叫 `letter`，表中哪一行得改？一行都不用改。这是将名字和内容分开带来的第一个收益。

## 摘要之前还有一个前缀

[ObjectId::for_bytes](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-content/src/object/id.rs#L18) 对这个小对象走下面的路径。

```rust
let mut hasher = blake3::Hasher::new();
hasher.update(OBJECT_DOMAIN);
hasher.update(canonical);
Self(*hasher.finalize().as_bytes())
```

`OBJECT_DOMAIN` 固定为 `layerfs/object/v2\0`。先喂这个前缀，再喂表里的全部 24 字节，得出一个 32 字节 ObjectId。前缀让对象和[第二课的 Commit](/blog/layerfs/history/)用各自的命名规则。表里的 `LFS5SML` 和版本号则告诉读者怎样解释 value。大文件的 Chunk 有自己的头，外部角色枚举的数值也不必和表里的 kind 相同。

下次看到 v2、1 和 2.0.2 同时出现，先找它们各自写在哪里。升级软件不一定要改变磁盘上的整文件格式。改动那个十六进制表却会改变对象身份，引用它的父节点也会跟着变。

## 两个名字能共用 A，靠了哪一步

```text
目录 a → inode 41 ──┐
                    ├──→ WholeFile(A)
目录 b → inode 42 ──┘
```

这里假设两个文件独立创建。把 `a` 改成 B，更新后的树里只有 41 指向新的 WholeFile。旧树还能沿 41 找到 A，新树也仍能沿 42 找到 A。如果改成硬链接，就连 41 和 42 也会合成同一个身份，改一次两边都能看到。到[第 9 课](/blog/layerfs/inodes/)会用这件事解释移动合并。

现在可以给几项常被混用的技术各找一个动作。

- **内容寻址存储（CAS）**回答「这份对象我已经有了吗」。同一 Store 内能按 ObjectId 复用。两个 Store 即使算出同一 ID，也可以各自付一次物理存储成本。
- **写时复制（COW）**回答「旧版本还在用它，怎么改」。创建新对象和受影响的祖先，让新根指向它们。旧根仍能沿老引用读下去。
- **按内容分块（CDC）**回答「文件太大，要拿哪些片段去找相同内容」。现在文件只有一个字节，前两项已经有用，第三项还没出场。

## 把一个长度字节改坏

我们已经知道正常对象的 ID，叫它 H。设想一个读者从存储里拿回字节，只检查最后一位是不是 A。下面三种错误它都会放过。

**情况一，传回来的长度被改了。** 假设偏移 8 从 `0f` 变成 `0e`，而调用者仍期望 H。[VerifiedObject::verify](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-content/src/object/verified.rs) 先约束长度，再按规范字节核对期望身份。这次校验过不了。通过后由类型持有验证过的字节，不再给外面一份可随意改写的切片。

**情况二，提交给读者的期望 ID 就是用坏数据算的。** 这一次摘要能对上，里面的长度却自相矛盾。[解码器](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-content/src/object/codec.rs)还要检查魔数、类型、内外长度、截断和多出来的尾巴。

**情况三，拿回来的是完全合法的整文件，但父页要的是一张 extent 叶页。** 摘要和自身格式都没问题。沿引用继续走，仍要按父节点的要求核对角色、范围和层级。[对象校验约定](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/docs/architecture/core/objects/README.md)

这就是课程里说的「认证读」。它从一个已知、可信的期望身份出发。至于谁有权指定那棵根，这三道检查都回答不了。

## 代码评审，只给 VerifiedObject 加一个方法行不行

设想为了给解压器少分配一块内存，有人提出这样一个补丁。下面是刻意构造的反例。

```rust
impl VerifiedObject {
    pub fn bytes_mut(&mut self) -> &mut [u8] {
        &mut self.bytes
    }
}
```

从 Rust 借用规则看，持有 `&mut self` 的时候，给出这段独占切片没有矛盾。问题出在调用者用完它之后。先把表里那个 `41` 改成 `42`，等借用结束，再调 `obj.id()`。这个方法只返回记录的字段，答案还会是原来的 H。

这里暴露了比「谁能修改内存」更强的一条约定，**只要这个值还叫 VerifiedObject，它保存的身份就必须对应它此刻持有的全部字节**。Rust 编译器不知道项目把什么放进了那个摘要，得由定义类型的模块自己守住约定。

[实际公开的方法](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-content/src/object/verified.rs#L20)提供两种取字节的方式。

```rust
pub fn as_bytes(&self) -> &[u8] { &self.bytes }
pub fn into_bytes(self) -> Vec<u8> { self.bytes }
```

`as_bytes` 只能借来看。`into_bytes` 可以让人拿走旧缓冲随意修改，同时消耗了原来的包装，不能再拿那份值证明修改后的内容。要重新建立可信配对，可以重新构造。`hash(bytes)` 计算「它自己的名字是什么」，`verify(expected, bytes)` 还会先限制尺寸，并核对「它是不是我要的那一个」。

这个区分可以带回缓存设计。跨多次读取复用一份经过验证的值，能省下重复计算。只缓存一个 `verified = true` 再把它和可变缓冲分开传，谁来保证标志跟的还是当初那一份字节？如果业务确实需要改写缓冲，我会消耗旧值、改完重新计算身份，让调用者显式支付这次成本。

## 交付顺序是怎么被 ID 决定的

把 A 放大到需要分块。先沿箭头读依赖，再从右往左想一遍构造顺序。

```text
FilesystemRoot → InodeLeaf → FileState → ExtentLeaf → Chunk
                       └──→ DirectoryLeaf (name → serial)
```

要编码一张映射页，得先知道里面引用的 Chunk ID。要算页本身的 ID，得先把引用写进规范字节。如果先交付父对象再补地址，就得重算父对象和它上面的每一层。所以新建对象按子先于父交付，已有的孩子可以直接复用。目录叶里的 serial 是在 inode 表中查找的键，别当作另一个 ObjectId。

[FinalizedObject](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-content/src/object/output.rs) 交出去时带着定稿字节、引用和可选的前驱提示。构造能边做边交。中间失败，Store 里可能已经多了几份暂时没有历史根能到达的对象。以后可以整理它们。这里的 append-only 约束的是已定稿对象，分支的 head 仍能移动，物理 pack 也能重排。

最后再换一次条件。只给 A 换个压缩方法，解开以后表里的 24 字节完全相同。`ObjectId` 会保持不变。[第 10 课](/blog/layerfs/packs/)会看到另一个看似多余的名字 `ObjectKey`，它恰好能回答这次改变了什么。

---

[← 第 05 课](/blog/layerfs/visibility/)　·　[全部课程](/blog/layerfs/)　·　[第 07 课 →](/blog/layerfs/fastcdc/)
