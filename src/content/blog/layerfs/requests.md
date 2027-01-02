---
title: "编辑器按一次保存，内核发了哪些请求？"
description: "让一个读者握住旧 fd，另一个写临时文件再改名。沿 NFS 和 FUSE 追五类请求，算清短写和目录续读。"
date: 2027-01-01
order: 14
authors: [maokaihe]
tags: [LayerFS, Rust, "fully AI"]
---

<link rel="stylesheet" href="/static/layerfs/reading.css">
<script type="module" src="/static/layerfs/course.js"></script>

[全部课程](/blog/layerfs/)　/　第 14 课，共 20 课

同一个工作区里有两个进程。一个预览程序先打开了 `limits.txt`，还没读。另一个编辑器把 `limit=12` 写进同目录的 `tmp`，写完用 `rename` 替换 `limits.txt`。预览程序这时才读已有的 fd。旁边的文件管理器重新列了一次目录，又打开 `limits.txt`。

我们把这次保存拆成五类内核请求。为了说清身份，假设旧文件是 42，新文件是 81，两个都只有一个名字。以下跟的是服务端收到请求后的路径。缓存会省掉其中一些请求，不同平台也不保证同一份系统调用序列。

```text
① 预览程序     LOOKUP limits.txt → 42，打开后等待
② 编辑器       创建 tmp → 81，WRITE 完成，RENAME 替换原名
③ 预览程序     READ 原有引用
④ 文件管理器   READDIR → LOOKUP limits.txt → 打开 → READ
```

先按 Linux FUSE 的打开引用推演，给③和④的 READ 各填一个目标编号。读到 RENAME 时再回来对照。

## 先找到两条协议在哪里会合

从仓库根目录找下面几组函数。先选你正在用的平台，读完一条再把另一条放到旁边。

```bash
rg -n 'fn (lookup|read|write|readdir|rename)\(' \
  engine/crates/layerfs-fuse/src/request/callbacks.rs
rg -n 'fn (lookup|read|write|rename)\(|WRITE_WINDOW' \
  engine/crates/layerfs-nfs/src/kernel
rg -n 'observe_visit|read_visit|mutate_visit|publish_cookies' \
  engine/crates/layerfs-vfs/src/requests
```

FUSE 从 [Filesystem 回调](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-fuse/src/request/callbacks.rs) 取出 inode 编号、句柄和参数。NFS 的 [program](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-nfs/src/procedures/program.rs)、[mutation](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-nfs/src/procedures/mutation.rs) 和 [directory](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-nfs/src/procedures/directory.rs) 先解 RPC，kernel 层再把 handle 解成 serial，按需取得隐式描述符。再往下，两边都向同一个 `RequestServices` 契约提问。

| 操作 | FUSE 接收 | NFS 接收 | 往 VFS 里跟 |
| --- | --- | --- | --- |
| LOOKUP | parent、name | 目录 handle、name | KernelRead → observe_visit |
| READ | inode、fh、offset、size | handle、offset、count | KernelData → read_visit |
| WRITE | fh、flags、offset、bytes | handle、稳定性、bytes | KernelMutation → mutate_visit |
| READDIR | 目录句柄、offset | cookie、verifier、空间预算 | DirectoryStream → directory_visit → publish_cookies |
| RENAME | 两组父目录与名字、flags | 两个目录 handle 加名字 | rename 构造 Operation → KernelMutation |

## 第一次 LOOKUP 还没有读文件

预览程序要打开 `limits.txt`。名字查找的输入是父目录和这一段名字。若 Overlay 一时拿不准，走[第 3 课的 Needs 循环](/blog/layerfs/ports/)，带着从基底读到的事实回来判断。答案是 42。

[NFS](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-nfs/src/kernel/read.rs#L161) 要把 42 编成句柄并带上属性。FUSE 正命中会留下 lookup 引用，负命中也可以缓存。这里没有给应用交付一个字节。FUSE 后面还有显式 OPEN，NFSv3 没有同样的 OPEN 会话，适配器会为操作取得描述符。尤其别在 NFS 服务端寻找客户端应用的那个 fd。

换到编辑器。创建 `tmp` 需要新 serial。可以先在访问之外通过 `reserve_serial` 补足编号，回到 owner job 再检查名字是否仍空闲。若有人抢先创建，预留编号可以浪费。编号的唯一性从来没保证过目录名此刻也空着。

## WRITE 成功多少，编辑器才敢改名

本例只写 9 字节。[write.rs](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-vfs/src/requests/write.rs) 接收一个至多 256 KiB 的 `WRITE_WINDOW`。FUSE 在协商出的请求范围内答完整计数或错误。别忘了应用的一次长 write 可以被内核拆开，启用 writeback 时应用返回得还可能更早。

我们暂时把编辑器换成保存大文件的程序。假设直接给 [NFS 的处理函数](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-nfs/src/kernel/mutation.rs#L784) 一段 600 KiB 的数据，偏移为零。前两窗成功，第三窗发布时空间不够。这里刻意放大函数输入，用来理解循环，实际 macOS 挂载通常 `wsize=262144`，一次系统调用未必生成这么大的单个 RPC。

```text
窗口 1   [0,256) KiB     成功，written=256 KiB
窗口 2   [256,512) KiB   成功，written=512 KiB
窗口 3   [512,600) KiB   空间不够
```

源码在 `for window in data.chunks(WRITE_WINDOW)` 内有两个错误分支。顺序很要紧。

```rust
Err(status) if written == 0 => return Err(status),
Err(_) => break,
```

第一次就失败，返回错误。已经有成功窗口，退出循环，返回的计数是 `512 × 1024 = 524288`。已发布的两次修改不会被第三次失败撤销。各自的票据还得跟着回复尝试走完。

这就解释了为什么编辑器要核对写入是否完整。如果把任何一次成功返回都理解为「全写完了」，随后一次完全原子的 rename 也会把半份文件完完整整地换上去。下面回到确认 9 字节全写完的那条路径。

## RENAME 只给观察者两个选择

改名之前，先把名字和引用分开画。

```text
                     rename 之前          rename 之后
目录中的 tmp             81                 缺失
目录中的 limits.txt      42                 81
预览程序持有的打开引用     42                 42
```

假如先在一个事务里删掉目标，再在另一个事务里写入新名，中间那次 LOOKUP 会得到「没有 limits.txt」。改名之所以有用，就是调用者能避开这段空窗。

[rename](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-vfs/src/requests/rename.rs) 构造 Operation，owner 检查替换规则、目录父链和循环，再用 [compound apply](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-overlay/src/namespace/compound.rs) 在一次 job 里一起生效。考虑跨目录、覆盖旧目标的更一般情形，源对象、被替换对象、源父目录和目标父目录最多是四个不同的 inode，名字有两个。[复合变更上限](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-overlay/src/contract/types.rs) 正好容纳 4 个 inode、2 个目录项和 1 个 payload 写。上限描述能装下多少，一次同目录改名通常用不满。

这一次成功只推进一次 revision，交出一张回复票据。另一个名字查找只会看到表里的前或后。旧目标 42 失去了名字。如果仍有打开引用，Overlay 会按[上一课的 orphan](/blog/layerfs/generations/)处理相应生命周期。用保留打开引用的 FUSE 路径来读开头的图，预览程序仍读 42，重新打开名字读到 81。NFS 客户端如何维持已打开文件的寿命要另看客户端协议行为，不能把这个 fd 直接当作一枚永远有效的服务端句柄。

## READ 可以短，内部的 read_range 却必须读够

假设文件管理器刚打开 81，请求从偏移 6 读 4096 字节。新文件是 `limit=12\n`，总长 9，合理答案只有 `12\n` 三个字节。

[KernelData](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-vfs/src/requests/read.rs) 按最多 128 KiB 的 `READ_WINDOW` 工作。先看长度，把本次实际需要的范围收成 `[6,9)`，才请内容层精确读取。于是外层可以在 EOF 合法地短读，内层若只交出两个字节仍然是错误。若结果仅借一个驻留对象的切片，就保住那个对象直到回包。跨切片时按逻辑顺序组合。

## 文件管理器漏列了两项，该查哪一行

这次让文件管理器列一个只有 a、b、c、d 的目录，暂时忽略点项。owner 预备了四个候选，协议缓冲却只能装下 a、b。下一次 READDIR 应该从哪里继续？

看 [DirectoryBatch::accept](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-vfs/src/requests/directory.rs#L420)。第一个参数按值拿走 `self`，另一个参数是 `accepted`。往下读到切片，答案就出来了。

```rust
let names = batch.entries[..accepted]
    .iter()
    .map(|entry| entry.name.clone())
    .collect();
```

只有实际交给回包缓冲的前缀才拿到本次有效的续读位置。让客户端从 b 后面继续，c、d 才不丢。若中间某个窗口刚好全是被遮掉的名字，也不能拿这一批空结果冒充目录结束。按值消费这批候选，还能防止调用者拿同一批再确认一次。

FUSE 的 offset 依附打开目录的枚举状态。[NFS 的 cookie](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/docs/architecture/engine/kernel-routes/nfs.md#L139) 要跨 RPC。0 表示开始，1、2 留给点项，普通项根据目录 serial 和名字生成受范围限制的 cookie，配合 verifier、记忆表和必要的重新定位。它没有给出一份永不变化的目录快照。

读 [cookies.rs 的三个例子](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-nfs/tests/export/cookies.rs#L134)，分别让旧描述符关闭、让缓存忘记 cookie、传入从未发出的值。前两种仍有可能根据目录和名字找回位置。最后一种若悄悄按 0 重列，客户端就可能收下一批重复条目，应该允许拒绝这种续读。

最后留意表里的一个空缺。NFS 可以在 READDIRPLUS 带上更多属性。同一个 VFS 端口也能表达这些信息。但换到这个版本的 [FUSE readdirplus 回调](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-fuse/src/request/callbacks.rs#L681)，它直接走 absent 拒绝分支。下断点时先认清入口，才知道这次究竟有哪段共享代码会被调用。

---

[← 第 13 课](/blog/layerfs/generations/)　·　[全部课程](/blog/layerfs/)　·　[第 15 课 →](/blog/layerfs/capture/)
