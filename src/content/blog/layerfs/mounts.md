---
title: "在 Mac 上换一个运行位置，LOOKUP 就换了协议"
description: "跟踪 serial 42 穿过 NFSv3 和 FUSE。拆开 25 字节句柄，数一次 FORGET，再找出 ._ 文件消失的条件。"
date: 2027-01-01
order: 4
authors: [maokaihe]
tags: [LayerFS, Rust, "fully AI"]
---

<link rel="stylesheet" href="/static/layerfs/reading.css">
<script type="module" src="/static/layerfs/course.js"></script>

[全部课程](/blog/layerfs/)　/　第 04 课，共 20 课

同一台 Mac，同一个项目，同一条 `cat conf/limits.txt`。第一次在 macOS 的 host 挂载里运行，第二次把工作区挂进 Docker 的 Linux 环境里。想给收到请求的地方下断点，你会选 `layerfs-nfs` 还是 `layerfs-fuse`？

两次要选不同的地方。决定路线的是**哪一个内核负责解析这条路径**。在 Mac 的终端里敲命令，只能看出你从哪里发起了请求。

## 保持文件不变，换掉内核

假设目录里有两个硬链接 `limits.txt` 和 `backup`，都指向 serial 42。缓存全冷，先读第一个名字，再查第二个名字。我们在两边都能观察到同一个文件编号 43。区别在于下一次 READ 凭什么找回它。

在 macOS host 上，daemon 在回环地址提供 NFSv3 服务。Attach 生成随机导出路径，挂载时由 MOUNT 协议的 MNT 取得根句柄。内核相当于本机的 NFS 客户端。

```text
open("conf/limits.txt")
  → 内核 NFS 客户端 → TCP 127.0.0.1 → daemon 内的 NFS 服务
  → LOOKUP(root handle, "conf") → 目录 handle
  → LOOKUP(目录 handle, "limits.txt") → 文件 handle + 属性
  → READ(文件 handle, offset, count)
```

每次调用都要说清要做什么，以及要对哪个对象做。前者交给 RPC 的过程号，后者装进参数。XDR 规定整数、长度和字节串怎样编码。[NFSv3 协议](https://www.rfc-editor.org/rfc/rfc1813)把文件句柄看成一段交还给服务器的字节。应用的 fd 只在自己的进程里有意义。

### 有了 fileid，为什么还要带 25 字节

翻到 [handle.rs](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-nfs/src/protocol/handle.rs#L41)。拿一条竖线标出各字段的边界。

```text
下标     0   1          9          17          25
        | v |  owner   | serial   |    tag    |
                         42
```

`owner` 区分挂载，`serial` 标识对象，`tag` 供服务端校验。把同一份历史卸载再挂上，旧句柄带的 owner 已经不同。即使新挂载里仍有 42，解码也会先遇到这一行。

```rust
if owner != self.owner {
    return Err(HandleError::Stale);
}
```

属性里的 `fileid` 则用来告诉客户端两个名字是不是同一个对象。根取 1，其余按 [serial 加 1 的映射](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-content/src/filesystem/name/number.rs)。两个硬链接都报 43。你现在能解释一个看似矛盾的结果了。重新挂载后，文件编号可以和上次一样，拿上次的句柄来读却会得到 stale。

### macOS 写了一个下一次挂载找不到的文件

给 `photo` 设置扩展属性时，macOS 可能把资源叉和属性放进一个叫 `._photo` 的 AppleDouble 伴随文件。假设导出打开了相应处理。保持写入的名字和字节都不变，只换一件事。

| 写之前的项目 | 客户端随后按名读取 | 列目录和提交时 |
| --- | --- | --- |
| 真实视图没有这个名字，新建满足条件的普通伴随文件 | 可以从导出私有的 Companions 读回 | READDIR 隐藏它，Overlay 不收录，导出结束就丢弃 |
| 原本就有真实的 `._photo` | 优先读到真实文件 | 修改可能跟着正常提交进入历史 |

所以从 Linux 带回来一份真的 `._config`，关掉读取它的 fd 不会让它消失。仅凭前缀过滤所有伴随文件反而可能丢数据。[创建和改名的更多分支](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/docs/architecture/engine/kernel-routes/nfs.md#L242)

如果出问题的是挂载里的应用数据库，换一个排查方向。[项目的 macOS 记录](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/docs/architecture/engine/kernel-routes/nfs.md#L474)里，即使此前的 WAL 库已经关闭，首次查询仍可能报 `SQLITE_CANTOPEN`。对新库请求 WAL，实际返回的模式也可能是 `delete`。先看 PRAGMA 的返回值。[SQLite WAL](https://www.sqlite.org/wal.html) 需要协调共享索引，`locallocks` 不能替缺少相应能力的 VFS 补上它。第 11 课讨论的 SQLite Store 放在挂载外的本地盘，两者的文件路径要分开看。

## Linux 多记了几次查找

换回第二个环境。Linux 内核把请求送进 `/dev/fuse`。INIT 先协商能力和长度。用户态接收线程从设备 fd 读消息，按操作调用 [callbacks.rs](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-fuse/src/request/callbacks.rs)，内核再按请求编号把回复送回等待者。这里设备 fd 属于挂载服务，程序 `open` 得到的 fd 属于程序。

现在用那两个名字算一遍。假设两个名字各触发一次成功 LOOKUP，内核随后打开其中一个。下表只追这两份查找引用，文件没有发生删除。

| 时刻 | 名字数 nlink | 查找引用 nlookup | 打开句柄 |
| --- | --- | --- | --- |
| 两个名字都已向内核报告 | 2 | 2 | 0 |
| 打开一个文件 | 2 | 2 | 1 |
| 最后一个打开句柄释放后 | 2 | 2 | 0 |
| 两份引用都经 FORGET 退还 | 2 | 0 | 0 |

为什么关闭所有文件以后还要专门有个 FORGET？内核可能要把名字留在缓存里，下一次访问直接用。也正因为有缓存，应用连续调十次 `stat`，不一定向用户态借了十次引用。回调里的 `count` 才表示这次退多少。引用计数和正负目录项的 TTL 又有区别，下一课会看到 60 秒这个数。

这个项目还为接收循环付了一笔固定成本。[Cargo 清单](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-fuse/Cargo.toml)把 fuser 0.18.0 固定在 fork 的 `7393bca0`。[变更说明](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/docs/architecture/engine/kernel-routes/fuse.md)里有负时间戳修正、观察各接收循环启动与退出的接口，以及 INIT 之后按 `max_write + 4096` 分配缓冲。协商到 128 KiB，每个循环约 132 KiB。要估算 8 个循环的这部分开销，算 `8 × 132 KiB` 就行，文件有 2 GiB 也不会让这个乘数变大。

## NFSv3 常被称为无状态，为什么这里还要一张表

保持导出不变。内核先拿到 42 的句柄，过了很久再发 READ。假设服务端为了控制内存，已经回收了 42 的查找引用。句柄的长度、版本、owner 和 tag 都还对。够了吗？

[Kernel::decode](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-nfs/src/kernel/references.rs#L17) 在 `self.handles.decode(handle)` 成功之后，还要做这一步。

```rust
self.held_reference(serial)?;
Ok(serial)
```

同一导出内，协议客户端可以直接拿句柄继续提问，服务端却要向下面那套有引用生命周期的 VFS 负责。NFS 适配器替它保管发出去的 serial 对应的引用、隐式描述符和目录父子信息。已经有了引用就更新使用记录。被收走的则尝试重新确认。

假设表里最后记住的是 `(7, limits.txt) → 42`。文件搬走，又有人在原地创建了 108。看 [found_again](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-nfs/src/kernel/references.rs#L61) 中的 `Ok(found) if found == serial`。只查到同名文件还不够，必须仍是 42。名字不再对应就丢掉那条旧线索，继续走恢复路径。否则一次缓存淘汰就会把客户端的旧句柄悄悄接到陌生文件上。

这也适合回答「统一用一种协议会不会更简单」。我会先分开算部署成本和维护成本。在 macOS host 上，[当前实现](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/docs/architecture/engine/kernel-routes/nfs.md)能直接用系统已有的 NFS 客户端，代价是项目自己处理 RPC、XDR、引用恢复和 AppleDouble。Linux 上 FUSE 能取得内核显式归还引用的通知，也要维护协商、失效和特定版本的 fuser。若只面向受控 Linux 环境，我会优先评估一条 FUSE 路线。若要求用户在现有 Mac 上直接挂载，就得把客户端依赖和安装条件一起算进去。这是根据实现给出的选型判断，仓库支持矩阵本身无法证明哪一条更快。

比较时可以固定同一棵树，分别安排冷目录遍历、热文件重复打开、并行修改后安装新根。记录实际进用户态的请求数和每次往返耗时。直接拿一台 Mac 跟另一台 Linux 机器上的 `cat` 秒数相减，协议、内核、存储和缓存状态全变了。

## 下断点前查这张表

这张表来自 [support.rs](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/control/crates/layerfs-machine/src/table/support.rs) 生成的 [SUPPORT.json](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/control/SUPPORT.json)。backend 描述 Sandbox 怎么运行。显式 `workspace mount --host` 跳过 Sandbox。

| 宿主与平台 | Sandbox backend | 挂载 | SQLite Store 调用 |
| --- | --- | --- | --- |
| macOS host | process | loopback NFSv3 | 本进程 |
| macOS 的 Docker、Apple container、Lima | namespaces | Linux FUSE | worker |
| Linux host | namespaces | FUSE | 本进程 |
| Linux Docker | namespaces | FUSE | worker |
| Linux 上的 Apple container、Lima，原生 Windows | 不支持 | 无 | 无 |

WSL2 看内部 Linux。Linux 普通用户直接 `--host` 可走 `fuse-user`，靠 `fusermount3` 建立挂载。支持组合的 PostgreSQL Store 调用一列都是 `in_process`，原因见[第 18 课](/blog/layerfs/branches/)。

回到开头。第一回要看 NFS 的 LOOKUP 解码和句柄，第二回要找 FUSE 的 lookup 回调。如果断点两边都没响，先换一个没有查过的名字。内核完全可以用缓存回答刚刚查过的那个。

---

[← 第 03 课](/blog/layerfs/ports/)　·　[全部课程](/blog/layerfs/)　·　[第 05 课 →](/blog/layerfs/visibility/)
