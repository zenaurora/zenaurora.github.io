---
title: "查一个名字，为什么要两次进入 Workspace？"
description: "让 rename 插在两次 LOOKUP 访问之间，看看 observe_visit、Needs 和显式 drop 怎样同时保住并发和正确性。"
date: 2027-01-01
order: 3
authors: [maokaihe]
tags: [LayerFS, Rust, "fully AI"]
---

<link rel="stylesheet" href="/static/layerfs/reading.css">
<script type="module" src="/static/layerfs/course.js"></script>

[全部课程](/blog/layerfs/)　/　第 03 课，共 20 课

假设要给 LayerFS 写一个函数。在目录 `conf` 里找 `limits.txt`，找到就返回它的身份。你手里有一张记着本地修改的表，还有一个保存初始目录的数据库。第一版大概会这么写。下面是伪代码。

```rust
let view = workspace.lock();
match view.lookup(parent, name) {
    Changed(answer) => answer,
    Unchanged => store.lookup(view.base, parent, name),
}
```

这个程序有个好处。只要大家都守同一把锁，查到一半，别人就不能把文件改名。坏处也藏在最后一行。Store 可以是远端 PostgreSQL。服务器慢的时候，同一工作区里想把另一个文件改名的人也得等。

那就在 `store.lookup` 之前放掉锁。现在查找快结束时，另一个人正好把 `limits.txt` 改名为 `saved`。我们应该把查到的旧结果交给谁？

## 先分清两个问题

程序一旦成功打开文件，改名通常不影响已经打开的那份引用。可是我们的查找还没决定该交出哪个对象。下面这段 Python 能把差别放到眼前。在普通本地目录运行即可。

```python
from pathlib import Path
from tempfile import TemporaryDirectory
import os
with TemporaryDirectory() as d:
    a, b = Path(d)/"a", Path(d)/"b"
    a.write_bytes(b"old")
    os.link(a, b)
    with a.open("rb") as f:
        a.unlink()
        a.write_bytes(b"new")
        print(a.read_bytes(), b.read_bytes(), os.fstat(f.fileno()).st_nlink)
        b.unlink()
        print(f.read(), os.fstat(f.fileno()).st_nlink)
```

第一次打印 `b'new' b'old' 1`。先把刚执行完 `a.write_bytes(b"new")` 时的关系画下来。

```text
a ──→ 新 inode
b ──→ 旧 inode ←── 打开的文件描述 ←── fd 3（示意）
```

`os.link` 给旧 inode 增加一个硬链接，两个名字都指向它，`nlink` 为 2。删掉 a 后只剩 b，重新写 a 会创建另一个 inode。最后连 b 也删掉，第二次打印的是 `b'old' 0`。**0 数的是名字。** 进程仍能读已打开的文件。[unlink 的约定](https://man7.org/linux/man-pages/man2/unlink.2.html)

把第二个 `a.write_bytes` 前的 `a.unlink()` 去掉会怎样？直接截短重写仍有名字的 a，就会改到旧 inode。b 也读到 new，第一次的 `nlink` 为 2。这个变化只取决于有没有先解除那条绑定。

回头看一次 Linux 的 `open("conf/limits.txt")`。路径遍历（path walk）从当前目录逐段找名字。[VFS 的 dentry](https://docs.kernel.org/filesystems/vfs.html) 缓存父目录和名字的查找结果，有时连「没有这个名字」也记下来。inode 表示找到的对象和属性。打开成功后，进程用一枚整数 fd 查自己的描述符表，找到这次打开的文件描述，里面还有偏移和标志。`dup` 出来的另一个 fd 也能共享这个偏移。

所以 `rename` 以后，持有旧 fd 的程序可以继续读。另一个重新 `open` 的程序却要面对新的目录关系。即使两边都调 `read`，命中内核 page cache 的一边也可能完全不发用户态 READ。内核把改过但还没向下写的页叫脏页，稍后把它们写出去的过程叫 writeback。

我们要追的是一次**没命中名字缓存**的查找。内核需要挂载服务帮它决定，接下来该认哪个 inode。

## 这一次请求归谁管

打开 [MountServices](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-vfs/src/ports/mount.rs#L181)。整个挂载和一次请求的区别，恰好写在一条签名的两端。

```rust
pub trait MountServices: Send + Sync {
    fn request(&self, fence: &Fence) -> Result<Arc<dyn RequestServices>, ServiceError>;
}
```

左边借的是已经存在的挂载。daemon 里的 [Mounted](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-daemon/src/ports.rs) 实现这个 trait。右边新建一个只为这次请求服务的 `RequestServices`，把请求各步骤需要共享的状态放在 `Arc` 后面。创建它时没有读库，也没有锁住整个工作区。

`dyn` 让协议适配器只依赖端口。`Send + Sync` 规定跨线程使用的条件，无法自动替实现者选择在哪里加锁。要知道那把锁什么时候空闲，得走进 [KernelRead::visit](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-vfs/src/requests/lookup.rs#L241) 的 `loop`。

## 把一次查找拆成两次短访问

假设初始树里 `limits.txt` 对应 serial 42，这个编号用来标记文件身份。本地还没有改过它。初始目录页也不在手头。现在把改名安排在 A 读数据库期间，并让 B 的变更在 A 第二次访问前完成。

```text
A 查 limits.txt                        B 改名
──────────────────────────────────────────────────
observe_visit → Needs
交还这次访问的 receipt
base() 读旧目录页                        limits.txt → saved
得到事实 (旧根, conf, limits.txt) → 42    改名已生效
交还 Store reader
observe_visit → 看见旧名已被遮住
```

第一轮进来，管理可变状态的代码（源码叫 owner）只看本地记录和已经拿到的事实。查不到本地行至少有两种可能，文件从来没有，或者文件一直原封不动地躺在旧树里。`Needs` 把还缺的事实列出来。这一轮没有作决定，也没有做一次需要撤销的打开操作。

数据库如实回答了 42。问题在于它只知道**旧根里的目录**。A 带着这个事实回来，owner 才能把它和当前的本地改动一起判断。按上图的顺序，B 已经遮住了旧名。拿旧页直接填一个成功回复，会漏掉这条本地记录。

换个顺序。如果 A 已经完成 OPEN，B 才改名，A 当然可以继续拿着原来的 42。这就是为什么开头要先分清「决定名字」和「使用已打开的引用」。

## 四行 Rust 里的资源顺序

从同一个 `visit` 摘出补资料的部分，略去计时和错误处理。

```rust
drop(receipt);
let base = wait(self.services.base())?;
let result = Arc::make_mut(&mut facts).supply(&base, needs, None);
drop(base);
```

第一行让上一次访问连同它的回执一起结束。接收这次请求的线程现在才去借 Store reader。`Arc::make_mut` 允许在没有其他强引用时直接修改那份 facts，有共享者时可以复制再改。`supply` 把查到的事实补进去。

读到第三行末尾，`&base` 的这次借用可以结束了。但谁拥有 reader？仍是局部变量 `base`。第四行显式析构这个值，保证等下一次 SQL 访问前就归还 reader。Future 在这里由 [wait](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-vfs/src/ports/wait.rs) 驱动，调用点所在的线程仍可能等待。

为什么要连反方向的等待也防着？设 reader 池只剩最后一份。A 拿着它等工作区锁，B 拿着工作区锁等 reader。现在谁也没法往前走。把两段占用分开，既能让上图的改名及时完成，也不会形成这条等待环。

## 返回 Future 的函数，工作可能在哪一行已经做完了？

把前面的 `wait(self.services.observe_visit(...))` 展开。遇到一串 Rust 包装类型，先从最里面想。这次要拿到一个 T，工作可能失败，实现类型对调用者隐藏，计算期间还可能借用请求。于是有了[这行别名](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-vfs/src/ports/mount.rs#L24)。

```rust
pub type ServiceFuture<'a, T> =
    Pin<Box<dyn Future<Output = Result<T, ServiceError>> + Send + 'a>>;
```

- `'a` 给借用划出范围。一个借用了 `&self` 的服务调用不能凭空变成能在任意时刻执行的 `'static` 任务。
- `dyn Future` 把不同实现返回的具体状态机藏起来，`Box` 给这个大小不固定的目标一个有固定大小的指针。`Pin` 让调用者可以按 Future 要求安全地轮询，即使目标不能随意移动。
- `Send` 允许把满足生命周期要求的 future 交给其他线程。到底有没有交出去，要看调用现场。

现在看 daemon [FilesystemPort::call](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-daemon/src/ports.rs#L90) 末尾。只一行。

```rust
ready(self.run(command, gated))
```

换成两句完全等价的写法，执行顺序就藏不住了。

```rust
let answer = self.run(command, gated);
ready(answer)
```

正常的 `observe_visit` 这条路径在构造 ready future **之前**已经执行了 job。`self.run` 在调用线程上做 fence 检查、调用闭包、把结果连同需要保活的工作区引用装进 `ServiceReply`。`FnOnce` 允许闭包把捕获的 visit 移进去，类型只要求它能调用一次。它没有给数据库提供「恰好一次」的故障保证。

再换一行，设想改成 `Box::pin(async move { self.run(command, gated) })`，同时给闭包补齐必要的生命周期和 `Send` 约束。现在工作要等到第一次 poll 才开始。若创建完 future 就丢弃，前一种写法可能已经留下效果，后一种连闭包都没进去。这是对比用的假设实现。

[wait](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-vfs/src/ports/wait.rs#L25) 对 `Ready` 直接返回，遇到 `Pending` 则停放当前线程，等唤醒再 poll。因此性能分析也要找对起点。如果只量第一次 poll 到返回的时间，连最慢的那次 owner job 都可能完全漏掉。

## 循环什么时候不能再转一圈

`Needs` 只表示判断所需的信息不全。`supply` 真读坏了，代码沿 `failed_base_read` 返回。已经做完一次修改却丢了回包，更没有理由从头再做一遍。

卸载又是另一种结束。`Fence` 是这个挂载的一次性停止信号。它拦住新的 `observe_visit`、`mutate_visit`、`base`、serial 预留等获取操作，等 reader 的线程也要检查它。已经交给 owner 的 job 要等原来的结果。`reply_attempted`、`forget`、关闭文件和目录仍能执行，否则手上已经有引用的人就再也还不回去了。

再看开头那段伪代码。缺少的其实是一个返回值。「我还缺旧目录里这一项」一旦能表示出来，查找就可以在不持锁时去等数据库，回到能看清整个视图的位置再下结论。

---

[← 第 02 课](/blog/layerfs/history/)　·　[全部课程](/blog/layerfs/)　·　[第 04 课 →](/blog/layerfs/mounts/)
