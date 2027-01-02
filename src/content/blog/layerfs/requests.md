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
<div id="one-byte"></div>

## 十分钟白板题，把一次 pwrite 追到一次发布

这次刻意换掉编辑器，去掉临时文件和 rename。Linux FUSE 挂载，关闭 writeback，文件已存在，串行操作。起点是 main 的 L0，blue 刚从 L0 分出，工作区打开在 blue。假设只有这一份文件改了，所有操作成功，走普通提交路径。

```rust
use std::fs::OpenOptions;
use std::io;
use std::os::unix::fs::FileExt;

fn change_limit(path: &std::path::Path) -> io::Result<()> {
    let file = OpenOptions::new().write(true).open(path)?;
    file.write_all_at(b"2", 7)
}
```

`write_all_at` 允许底层分次完成。这里只跟成功传入一字节的那一次。没有 `truncate`，没有 `append`。在白板左边写下输入，在最右边空出三列，准备每隔几步填一次挂载、blue 和 main 的读数。

```text
偏移    0 1 2 3 4 5 6 7 8
输入    l i m i t = 1 0 \n
写入                  2
```

### 前两分钟，先说哪些值能一路跟下去

用户进程的 fd 只在自己的描述符表里有意义。到 [FUSE write 回调](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-fuse/src/request/callbacks.rs#L577)，能看到的是 inode 号、打开句柄、offset、数据和标志。适配器查出 serial 42，决定 `Position::At(7)`。到了 [VFS 的 write](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-vfs/src/requests/write.rs#L22)，检查窗口限制，复制这一个字节，构造 `MutationInput::Write`。后续处理可能跨过回调借用的寿命，所以任务得拥有自己手里的数据。

**第一处打断**。换成从 `backup` 这个硬链接打开，刚才哪一段会变？名字查找的输入变了，打开句柄也可以不同，最终写入仍然落在同一个 42。若有人声称写入靠完整路径定位，请他在回调的参数里把路径找出来。

### 接下来三分钟，在 owner 锁前后各停一次

按下面的顺序跳转。不要把名字相近的函数看成同一个函数。

1. [KernelMutation](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-vfs/src/requests/mutation.rs#L272) 调 `services.mutate_visit`，它拿的是端口，手上没有 SQLite 连接。
2. [daemon 实现](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-daemon/src/ports.rs#L280) 用 `kernel_mutation_visit` 准备访问，检查挂载身份，再把它交给 `job_client.kernel_mutate_visit`。
3. [OwnerClient](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-store-service/src/workspace/owner/operations/kernel.rs#L54) 以 `ServiceClass::Mutation` 进入一个 job，执行 `job.perform(db)`。这里才有权使用这份 Overlay。[打开文件的写入](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-vfs/src/operations/kernel/visit.rs#L68)对应 `Operation::WriteOpen`。
4. 如果结果是 `Needs`，这一趟没有改行。离开 job 补齐基底事实，再按当下状态判断。若能决定，活动代记录这次写的内容和相关 inode 变化。[payload 的写路径](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-overlay/src/payload/stream.rs#L50)可以只覆盖格子的一部分。其余 8 字节仍可继承。

到这里，旧 fd 指向的文件还是 42，长度还是 9。只凭「这次改一个字节」既不能推断 SQLite 只写一个字节，也不能保证全程没有访问 Store。

### 第六分钟，画出返回箭头

`Applied` 带回 publication，FUSE [回复写入计数](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-fuse/src/request/mutation.rs#L135)为 1，随后 [release](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-vfs/src/requests/mutation.rs#L332) 调 `reply_attempted`。此时在白板右侧填 `12 / 10 / 10`。把上面整个 Rust 函数执行完，文件也关闭了，仍是这三个数。

**第二处打断**。如果进程在收到回复前死掉，daemon 仍然活着呢？调用进程没拿到成功，工作区却可能已经有 12。要去查本地视图。直接重跑一个「在文件末尾加一条」的程序，风险比重复覆盖偏移 7 大得多。

### 最后四分钟，另起一根箭头

有人显式发出 `workspace commit`。把这根箭头画在管理接口一侧。若你从 `reply.written(1)` 一直向下翻，想找到「下一行自动 Commit」，就在此处停下来。

| 停下的位置 | 刚多了哪份证据 | 挂载 / blue / main |
| --- | --- | --- |
| [Capture](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-store-service/src/workspace/commit/run.rs#L254) | 封住这一代，后写去新代 | 12 / 10 / 10 |
| [构造](/blog/layerfs/capture/)和 Save | 读回 9 字节，WholeFile 规范头 23 字节，合计 32 字节。更新 42 的内容根和相关树页，原绑定仍有效 | 12 / 10 / 10 |
| [commit_branch](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-store-service/src/workspace/commit/run.rs#L754) 所在事务确认成功 | 一条新的 Commit 被 blue 引用 | 12 / 12 / 10 |
| 本地 install 成功 | 基底换成这次结果，旧代可退休。此例没有后写 | 12 / 12 / 10 |
| 稍后另做一次成功的分支发布 | main 增加一个 Layer | 12 / 12 / 12 |

最后擦掉表格的第三列。把第二次写 `4` 插在 Capture 后，沿用同样的串行成功条件。工作区的第一列从那时起变为 14，后两列照旧走完，最后是 `14 / 12 / 12`。如果你觉得 install 应该把 14 覆盖掉，下一课就专门拆开这个动作。

---

[← 第 13 课](/blog/layerfs/generations/)　·　[全部课程](/blog/layerfs/)　·　[第 15 课 →](/blog/layerfs/capture/)
