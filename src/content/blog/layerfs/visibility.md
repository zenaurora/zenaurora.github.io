---
title: "fsync 成功了，哪一份 12 能活到明天？"
description: "从九个字节的写入开始，把内核写回、工作区可见、历史提交和断电恢复分开。再追一次安装后仍读到旧值的查找。"
date: 2027-01-01
order: 5
authors: [maokaihe]
tags: [LayerFS, Rust, "fully AI"]
---

<link rel="stylesheet" href="/static/layerfs/reading.css">
<script type="module" src="/static/layerfs/course.js"></script>

[全部课程](/blog/layerfs/)　/　第 05 课，共 20 课

设 `limits.txt` 原来只有一行 `limit=10`，末尾带换行。程序从偏移 0 覆盖同样长的一行，`write` 返回 9，再调 `fsync`，成功。进程退出。你在同一个挂载里打开文件，读到了 12。

同事接着问「我现在能把这个工作区卸了吗？」你手上的证据还差一步。试着回答另一道容易判断的问题。**此刻从一个全新的挂载打开同一个分支，也一定读到 12 吗？**

只要没有人提交过，新挂载就会从原来的分支根开始，读到 10。要解释 `fsync` 为什么帮不上这个忙，得先找出它在等谁。

## 一行字会经过哪些缓冲

把刚才的操作改写成 Rust。假设 `file` 已打开可写，偏移为零，以下省略外围函数。

```rust
let mut out = std::io::BufWriter::new(file);
out.write_all(b"limit=12\n")?;
out.flush()?;
out.get_ref().sync_all()?;
```

这里用到了 `std::io::Write`。第一行写入可能暂存在进程自己的缓冲里。`flush` 把这部分字节交给下面的文件。`sync_all` 才向文件系统请求同步。释放 fd 的 `close` 结束这个描述符的使用，也可能暴露延迟的写入错误。普通本地盘上，`fsync` 涉及文件数据与必要元数据，新建名字还要考虑父目录。

换成 LayerFS，下面还有一层正在工作的挂载服务。现在把程序自己的缓冲拿掉，只比较同一个 `write(2)` 成功返回的瞬间。

| 路线 | 9 个字节此时可能在哪里 | 谁决定追加位置 |
| --- | --- | --- |
| Linux 默认 FUSE，普通 write | 相应 WRITE 已由工作区接受 | O_APPEND 在 owner job 里重新取文件末尾 |
| Linux FUSE 协商开启 `--writeback` | 仍可能留在内核脏页里 | 内核维护长度与追加位置，回写按给定 offset |
| macOS NFS | 客户端可能还攒着没有发出的写 | 服务器只看见实际送到的协议请求 |

普通 FUSE 默认保留页缓存，open 也可以保留缓存。关闭 writeback-cache 并不妨碍读取从缓存命中。共享映射的写入还有自己的回写路径，不能直接套第一行。[内核 I/O 模式](https://docs.kernel.org/filesystems/fuse/fuse-io.html)

## 一个很容易误读的 ENOSYS

在 [FUSE 的同步回调](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-fuse/src/request/callbacks.rs#L275) 往下跟，`FLUSH`、`FSYNC`、`FSYNCDIR` 都会走到[这个函数](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-vfs/src/requests/flush.rs)。

```rust
pub const fn synchronize() -> Synchronize {
    Synchronize::NotImplemented
}
```

应用明明看到成功，这里怎么会没实现？把两个时刻分开就通了。

1. 开启写回时，内核可以先在 `close`、`fsync` 或 `msync` 对应的路径发出脏页 WRITE，等待完成。这一段失败，调用者仍可能收到错误。
2. 轮到额外的同步回调时，daemon 没有一份同类的待刷缓冲。它返回 `ENOSYS`。内核按连接和操作码记住这一点，后续可以省下这个请求。临时 Overlay 没有因此同步到稳定介质。

再把平台换回 Mac。NFS 服务对已经处理的 WRITE 回 `FILE_SYNC`，表示这次请求已按此实现发布。NFS 还有一个全大写的协议过程 COMMIT。两者都不会给 blue 增加历史记录。更早的疑问依然在，客户端手里可能还藏着服务端从未收到的字节。

因此在**捕获一次工作区提交之前**，daemon 得从客户端这一侧催它写出来。[NFS flush](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-daemon/src/workspace/nfs/flush.rs) 使用配置的 helper 或 macOS 的 `sync_volume_np` 等待卷刷新，需要 drain 的状态查询也会走这条路。失败则在 `commit:flush` 拒绝提交。每次普通 WRITE 并不需要先刷一遍全卷。

Linux 的 drain 则要找到仍可写的文件、核对身份并促使写出。若与改名撞车，可能看到 `Busy`。失败的写回会按 serial 留下记录，后续提交可在 `commit:writeback` 拒绝。就算 drain 顺利，程序仍能紧接着再写。究竟截到哪里，由[捕获时刻](/blog/layerfs/capture/)决定。

## 回复还没到，另一个进程已经读到 12

把时间再放慢一点。A 已经把 WRITE 送到服务端，B 在同一挂载里查询。忽略客户端缓存，直接看工作区服务的时序。

```text
A   mutate_visit ── 发布 P，取得 ticket T ── 尝试回包 ── 交还 T
B                              └─ observe_visit 看见 P
```

这里的 publication 指工作区内一次修改生效。发布产生一张 ticket，记住这次操作还欠一次回复尝试。`KernelMutation` 的回包要用这一次发布的结果，还要核对 serial。拿错另一项修改的属性，会顺便把错误的文件大小填进内核缓存。

[FUSE](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-fuse/src/request/coherence.rs) 在尝试回包后交还票据，fuser 没有把发送结果交给适配器。普通 [NFS 回包路径](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-nfs/src/server.rs) 上紧挨着的两句更直观。

```rust
let sent = rpc::write_record(&mut stream, &reply);
settle(shared, tickets);
```

B 可以在 A 收到答复之前读到新内容。发送结果即使是错误，也不能倒回去取消 B 已经看见的修改。把覆盖写换成追加一行，你就能看出重发的危险。第一行可能早在文件里了。

## 内核说末尾在 3，工作区说在 5，追加到哪儿？

把环境固定成 Linux 默认 FUSE，不开 writeback，普通文件描述符带 `O_APPEND`。日志原来只有 `abc`。另一个工作区加了 `XY`，我们的工作区刚刚安装了含这两个字节的合并根。内核的属性缓存已被通知过期，但客户端还没重新取长度。设下一条追加请求带来的偏移仍为 3，数据是 `!`。

```text
偏移                 0  1  2  3  4  5
工作区当前内容       a  b  c  X  Y
若照抄 offset=3      a  b  c  !  Y
按当前末尾追加       a  b  c  X  Y  !
```

这个错误比「过一会儿才看见」严重。照抄旧位置会把 X 覆盖，下次提交还会把错误留进历史。看 [FUSE 的 write 回调](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-fuse/src/request/callbacks.rs#L577) 如何识别这个特例。

```rust
let append = !self.writeback && !cached && file.0 & libc::O_APPEND != 0;
```

满足条件时往下传的是 `Position::End`。可以把它读成一条还没求值的指令，「轮到我写的时候再找末尾」。owner 在同一个持锁操作中读取当时的长度并落笔。若先发 GETATTR 查到 5，再发一条固定偏移的写，两个请求之间又能挤进第三位追加者。

这还只修好了工作区。内核可能已经按位置 3 放过一份缓存副本，以为新长度是 4。看[回复路径](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-fuse/src/request/mutation.rs#L134)，回报的逻辑长度 6 与 `3 + 1` 对不上，就在写回复后安排页失效。一个动作保护最终内容，另一个动作处理先前缓存的副本。

现在让应用先读出 `abc`，在自己的字符串末尾拼一个 `!`，再截短重写整份文件。即使最后看到 `abc!`，上面的保护也没失灵。服务端收到的是截短和覆盖，已经看不到程序原来想做追加。显式 writeback、映射写和这个普通追加路径也要分开。[设计说明与局限](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/docs/architecture/engine/kernel-routes/fuse.md#writes-and-o_append)

## 旧缓存什么时候需要作废

换个更刁钻的例子。A 刚刚查过 `notes`，得知它不存在。B 在另一个工作区创建了 `notes` 并提交。A 又查一次仍找不到。你会先怀疑 60 秒 TTL 吗？

先让 A 做一次自己的修改并提交，假设合并成功，把 B 的新文件也装进了 A。**到这时，A 先前那条「不存在」才真的过时了。** 在此之前，A 本来就绑定旧根，等十分钟也不会自动改绑。

- [FUSE 的刷新](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-daemon/src/workspace/fuse/invalidate.rs)针对名字发 `inval_entry`，针对对象发 `inval_inode`。正、负目录项和属性 TTL 为 60 秒。若安装改变了视图，daemon 在提交回复前安排相应失效。原样安装自己的捕获结果可以省掉通知。另一个容易混淆的顺序发生在普通写回包路径，那里会把页失效安排在写回复之后，避免和持有页锁的内核写者互等。
- [NFS 的刷新](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-nfs/src/kernel/refresh.rs)配合 `actimeo=60` 的属性缓存和 close-to-open，关闭再打开给客户端重新验证的机会。安装后的主动刷新放在回复之后，借客户端发保持 mode 的 SETATTR，标出自己的操作，避免把旧权限写回工作区。最多处理 4096 个过期 inode，剩下的仍要依靠客户端重新验证。

## 能把哪些程序直接搬进来

先看程序依赖什么。[支持边界](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-vfs/src/requests/unsupported.rs)包括普通文件、目录、符号链接，也能让多个名字硬链接到同一个对象。FIFO、设备、socket 节点以及换成其他 uid/gid 会被拒。rename 支持普通替换和 no-replace，exchange 和 whiteout 标志不在支持范围。FUSE 的 xattr、远程锁、fallocate、copy_file_range 等可以得到 ENOSYS。内核有时会回退成普通读写或本地处理。尤其是锁，单机测试通过不能证明跨机互斥。

<div id="crash"></div>

## 面试官只说「进程挂了」，先补齐一个主语

固定同一次写。假设这 9 个字节已经被工作区接受，客户端没有其他未交付的缓冲。每行都从独立的一次运行出发。

| 在什么时刻停掉谁 | 仍握着 12 的地方 | 能向另一个人承诺什么 |
| --- | --- | --- |
| 提交前，写文件的程序崩溃，挂载与服务继续工作 | Workspace 的 Overlay | 同一挂载可以继续使用。新挂载从旧分支开始 |
| 提交前，管理这个 Overlay 的 daemon 消失 | 临时文件即使残留，也缺少可靠的完整运行状态 | 不能承诺找回这一次私有修改 |
| Store 已确认提交，只结束调用者 | 分支已经引用新根 | 可以用已知提交或 attempt 查历史，另查本地安装状态 |
| SQLite Normal 提交已返回，随后整机断电 | 取决于当时已同步的日志与设备 | 恢复后要重新确认。成功回包本身不足以保证最新结果还在 |

反过来问，对方若只拿出了一个成功的 `fsync`，能填哪一行？连第三行的前提都还没有。至少还要知道 Commit 是否发生、数据库用的是什么同步策略。

现在可以答复要卸载的同事了。应用退出后，daemon 还可以持有那份 12。此时结束工作区会丢掉未提交的私有状态。先完成工作区提交，再从 blue 读回，才有一份能让其他挂载继续使用的历史。

如果同事接着问的是「现在断电也行吗」，又得换一条证据。SQLite Normal 下已完成的事务能应对普通应用进程崩溃，整机突然掉电仍可能丢掉近期提交。[第 11 课](/blog/layerfs/store/)会把这最后一段拆开看。

---

[← 第 04 课](/blog/layerfs/mounts/)　·　[全部课程](/blog/layerfs/)　·　[第 06 课 →](/blog/layerfs/objects/)
