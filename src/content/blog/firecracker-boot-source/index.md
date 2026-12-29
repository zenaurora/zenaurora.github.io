---
title: "Firecracker 第三课｜换掉了内核文件，为什么还启动旧版本？"
description: "顺着一个文件句柄，读懂 Firecracker 的两个配置入口、资源所有权和内核加载。再翻三次真实提交，看看修改一处设计会牵动哪些模块。"
date: 2026-12-29T22:01:00+08:00
authors:
  - maokaihe
tags:
  - Rust
  - Firecracker
  - Sandbox
  - fully AI
---

<link rel="stylesheet" href="/static/firecracker/reading.css">

<nav class="fc-skip" data-toc-scroll-padding aria-label="课程快捷入口">
  <a href="/blog/firecracker-start/">第二课</a>
  <a href="#map">模块图</a>
  <a href="#lab">实验</a>
  <a href="#history">看提交</a>
  <a href="#design">设计练习</a>
  <a href="/blog/firecracker-memory/">第四课</a>
</nav>

假设你把一批 Agent 沙箱的 Linux 内核从 A 升到 B。新启动的两台虚机，一台报的版本是 A，另一台是 B。

你查了两次 `GET /vm/config`，两台的启动源里都写着同一行。

```json
{
  "kernel_image_path": "/kernel"
}
```

连宿主上那个文件你也检查过了。两个 Firecracker 进程看见的是同一个目录，现在打开 `/kernel`，读到的确实是 B。

这道题是我给[第二课](/blog/firecracker-start/)的开机脚本加的一个小故障。下面是完整的操作顺序。A、B 是两个不同的普通文件，放在同一个本地文件系统里，内容都是可启动的内核。两个进程都用 HTTP 配置，走 Linux/KVM 冷启动。

| 顺序 | 做了什么 |
| --- | --- |
| 1 | 给甲发 `PUT /boot-source`，路径填 `/kernel`。收到 204 |
| 2 | 把备好的 `/kernel.next` 改名为 `/kernel`，替换掉原来的文件 |
| 3 | 给乙发一模一样的 `PUT /boot-source`，也收到 204 |
| 4 | 先后给甲、乙发 `InstanceStart` |

**两台都是换完文件才按的开机键。** 如果开机时才按路径打开内核，两台理应都跑 B。如果配置时就把整个文件复制了一遍，甲倒是能跑 A，可哪儿存了这份副本？

翻仓库之前，我会在纸上写一个更容易查的问题。**从哪一行起，启动代码手里有了一个打开的文件？**

<div id="map"></div>

## 先认两个目录，再找那一行

打开 [Firecracker 4c4355622 的 src 目录](https://github.com/firecracker-microvm/firecracker/tree/4c4355622379786165d92128ee3c452cc8362fd1/src)。这次先看 `firecracker/` 和 `vmm/`。它们是两个 Rust crate，前者产出我们运行的程序，后者是它依赖的库。打开 [firecracker/Cargo.toml 第 34 行](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/firecracker/Cargo.toml#L34)，可以直接看到这条依赖。它们跑在同一个进程里。

下面这张图有两个入口。先沿左上角往下读，到了中间，分别看看查配置和按开机键会拿走什么。

<figure class="fc-source-map">
  <div>
    <small>PUT /boot-source</small>
    <a href="https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/firecracker/src/api_server/request/boot_source.rs#L11-L18">boot_source.rs</a>
    <span>解析一条请求</span>
    <span aria-hidden="true">↓</span>
    <a href="https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/rpc_interface.rs#L617-L623">rpc_interface.rs</a>
    <span>开机前控制器</span>
    <span aria-hidden="true">↘</span>
  </div>
  <div>
    <small>--config-file</small>
    <a href="https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/firecracker/src/main.rs#L585-L606">main.rs</a>
    <span>解析整份配置</span>
    <span aria-hidden="true">↓</span>
    <a href="https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/resources.rs#L199-L241">resources.rs</a>
    <span>逐项准备资源</span>
    <span aria-hidden="true">↙</span>
  </div>
  <div class="fc-common">
    <a href="https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/resources.rs#L470-L480">VmResources::build_boot_source</a>
    <span>打开文件，保存一份 BootSource</span>
  </div>
  <div class="fc-query">
    <span aria-hidden="true">↙</span>
    <a href="https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/resources.rs#L728-L734">config</a>
    <span>用户给的路径</span>
    <span aria-hidden="true">↓</span>
    <small>GET /vm/config</small>
  </div>
  <div class="fc-load">
    <span aria-hidden="true">↘</span>
    <a href="https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/builder.rs#L263-L265">builder</a>
    <span>打开的文件</span>
    <span aria-hidden="true">↓</span>
    <small>load_kernel</small>
  </div>
  <figcaption>箭头按数据流向画。点文件名可以读相应的源码。下半部区分查询配置和加载内核两种用途。</figcaption>
</figure>

### 同名的两个 boot_source.rs

搜文件名会遇到两个 `boot_source.rs`。怎么分辨自己该读哪一个？看文件顶上的 `use`。

[第一份在 firecracker/src/api_server/request/](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/firecracker/src/api_server/request/boot_source.rs#L6-L18)。它从 `vmm` 引入 `BootSourceConfig`，用这个类型读 JSON，再把结果装进消息 `VmmAction::ConfigureBootSource`。这个模块的[单元测试](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/firecracker/src/api_server/request/boot_source.rs#L24-L44)给了个 `/foo/bar`，断言生成的消息和预期相等。测试都没准备这个文件。

消息沿着[上节课的通道](/blog/firecracker-start/#source)到了 VMM 线程。[开机前控制器](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/rpc_interface.rs#L474-L478)收到动作，调用 `set_boot_source`，再交给 `VmResources` 准备资源。

[第二份在 vmm/src/vmm_config/](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vmm_config/boot_source.rs#L99-L125)。在这里，`BootConfig::new` 第 107 行终于做了我们要找的事。

```rust
let kernel_file =
    File::open(
        &cfg.kernel_image_path,
    )
    .map_err(
        InvalidKernelPath
    )?;
```

这发生在甲收到 204 **之前**。为了执行后来的开机请求，甲保留了一个指向 A 的文件句柄。改名改变了目录里 `/kernel` 这个名字的去向，已经打开的句柄仍然指向 A。轮到乙配置时，同一个名字找到的是 B。[Linux open(2)](https://man7.org/linux/man-pages/man2/open.2.html) · [rename(2)](https://man7.org/linux/man-pages/man2/rename.2.html)

所以甲启动 A，乙启动 B。这里还用不着复制内核。读过 [Linux VFS 那篇文章](/blog/firecracker-vfs/)的人，可以把编辑器保存文件的故事搬过来。这一次，提前打开文件的程序是宿主上的 Firecracker。

### 为什么还要留一份路径？

把[这三个结构体](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vmm_config/boot_source.rs#L31-L76)放在一起看。下面只摘跟内核有关的字段。

```rust
struct BootSourceConfig {
    kernel_image_path: String,
}

struct BootConfig {
    kernel_file: File,
}

struct BootSource {
    config: BootSourceConfig,
    builder: Option<BootConfig>,
}
```

`BootSourceConfig` 和 `BootConfig` 的名字只差一个词。读源码时，我给前者记了个批注「用户填了什么」，给后者记了个批注「这次拿到了什么」。外层的 `BootSource` 把两份东西放在了一起。

试着跟踪一次 [`GET /vm/config`](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/firecracker/src/api_server/parsed_request.rs#L94-L96)。开机前，控制器从 [VmResources 导出配置](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/resources.rs#L728-L734)，复制的是 `boot_source.config`。开机时，[builder 把这份配置复制进 Vmm](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/builder.rs#L382-L391)，以后[运行期查询](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/lib.rs#L441-L450)还能答出原来的路径。

这就解释了开头最容易把人带偏的那条证据。两次查询都忠实地回答了「当时填了什么」。要排查版本，得看实际启动的客体报告了什么，或查部署时记录的镜像版本。路径相同，推不出版本相同。

<details>
<summary>请求早就结束了，谁还在保管那个 File？</summary>

[开机前的函数](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/rpc_interface.rs#L411-L437)先创建一个局部变量 `vm_resources`，然后才开始循环收消息。[控制器的字段](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/rpc_interface.rs#L316-L323)是 `&mut VmResources`，借来修改。每轮处理请求用的是同一份资源。

等到 [组装虚机](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/builder.rs#L177-L194)，函数拿到 `&VmResources`，用 `as_ref()` 从可选值里借出 `&BootConfig`。文件还归那份资源所有。开机成功后，[函数返回 VMM](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/rpc_interface.rs#L459-L464)，局部资源离开作用域，原来的文件句柄随之关闭。内核已经装入客体内存，宿主无须一直开着镜像文件。

结构体旁的注释也解释了 `Option`。从快照恢复时，已有保存的机器状态，可以没有冷启动用的 `BootConfig`。选择冷启动却没有配置时，就会碰到第二课的 `MissingKernelConfig`。

</details>

<div id="lab"></div>

## 只改一个动作，能把甲也换成 B 吗？

现在只操作甲。先把 A 里的字节标成 `OLD`，新内容标成 `NEW`。下面的浏览器实验有两个开关。

第一步，选怎么更新。改名替换会引入文件 B。原地改写会把新字节写回文件 A。假设写入全部完成后才继续，加载期间没有人再写。

第二步，选要不要再发一次 `PUT /boot-source`。重发时内核路径仍填 `/kernel`。「重发失败」会多配一个不存在的 `initrd` 文件，也就是启动时可选的初始内存盘。

<div class="fc-lab" data-lab="boot" hidden></div>

<noscript>用新文件改名替换后，只有再次配置成功才读到 NEW，不重发或重发失败都读到 OLD。原地写入后，三种情况都读到 NEW。下面的 Rust 实验列出了每一种组合。</noscript>

<script type="module" src="/static/firecracker/concepts.js"></script>

建议先固定「改名替换」，依次试三种重发选项。然后停在「重发失败」，把第一项切到「原地改写」。两次都是 400，为什么最后读到的字节不同？

### 一条赋值语句能保住什么？

看 [resources.rs 的这次赋值](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/resources.rs#L470-L480)。我把参数名 `boot_source_cfg` 缩写成了 `cfg`。

```rust
self.boot_source = BootSource {
    builder: Some(
        BootConfig::new(&cfg)?
    ),
    config: cfg,
};
```

先沿着改名替换、重发失败那一组走一遍。

1. 旧的 `self.boot_source` 里还留着 A。
2. 右边的 `BootConfig::new` 打开 `/kernel`，这次拿到了 B。接下来[打开 initrd 失败](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vmm_config/boot_source.rs#L106-L111)。
3. 临时打开的 B 随着错误返回而关闭。`?` 让外层函数也提前返回。赋值没走完，左边的旧配置和 A 的句柄一起留了下来。[Rust 赋值的求值顺序](https://doc.rust-lang.org/reference/expressions/operator-expr.html#assignment-expressions) · [File 的释放](https://doc.rust-lang.org/std/fs/struct.File.html)

如果改为原地写，留下来的还是 A。可 A 的字节早就变成了 `NEW`。**保留旧句柄，只能保证继续读原来那个文件。** 想让任务稍后读到此刻的内容，还需保存独立副本，或使用写完后禁止修改的版本。

这个细节能直接用在配置热更新里。假如先把新路径写入 `self.config`，随后打开文件才报错，就可能出现查询接口报新路径、实际工作仍用旧文件的情况。把准备好的配置和资源作为一个值交给调用方，可以省掉这里的一套回滚逻辑。

### 另一处状态已经变了

能不能由此推断「配置失败，进程保持原样」？沿调用链往回退一层，看看第一行。

```rust
self.boot_path = true;
self.vm_resources
    .build_boot_source(cfg)
```

这是 [set_boot_source 的开头](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/rpc_interface.rs#L617-L623)。换一个全新的进程做思想实验，先不配置磁盘和其他设备，第一条请求就给一个打不开的内核路径。JSON 合法，所以它进了这个函数。打开文件失败时，`boot_path` 已经是 `true`。

现在试图加载一份快照。[load_snapshot 第 747 行](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/rpc_interface.rs#L741-L754)先检查这个标记，直接返回 `LoadSnapshotNotAllowed`。连恢复函数都还没调用。

再换成第一条请求就缺了必填的 `kernel_image_path`。[解析器](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/firecracker/src/api_server/request/boot_source.rs#L11-L18)在 API 线程里就报错了，控制器根本没有收到这个动作。单凭这次失败，快照路径还没被关上。

这是从这版源码推出来的行为。要判断是不是作者想长期保留的规则，还得看接口约定。读错误处理时，我现在会把问题问得很具体。**哪个对象保持了原样？有没有别的对象在它之前就被改过？**

<details>
<summary>回到电脑前，跑一次真的文件实验</summary>

[下载 boot-source.rs](/static/firecracker/boot-source.rs)。在保存文件的目录执行以下两行。只用 Rust 标准库，可在 macOS 或 Linux 运行。

```sh
rustc --edition 2021 \
  boot-source.rs -o boot-source
./boot-source
```

程序创建一个临时目录，用实际的打开、改名和写入操作走完六组实验。它用设备号和 inode 号区分同时打开的文件，再从原有句柄读三个字节。我在 macOS 上运行得到下面的结果。

```text
更新 重配 路径 句柄 读到
改名 跳过  B    A   OLD
改名 成功  B    B   NEW
改名 失败  B    A   OLD
原地 跳过  A    A   NEW
原地 成功  A    A   NEW
原地 失败  A    A   NEW
```

它只复现文件和赋值行为，没解析真实内核，也没启动 KVM。对照上游的 [test_set_boot_source](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/resources.rs#L2033-L2086)，看看作者为什么要比较 `st_ino()`。那个测试检查成功更新后持有的文件，没覆盖这里所有的失败组合。

</details>

## 从句柄到客体内存，谁懂内核格式？

沿着模块图的右下角走。到了 `InstanceStart`，[builder.rs 第 264 行](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/builder.rs#L263-L265) 做了一个很小的调用。

```rust
let entry_point = load_kernel(
    &boot_config.kernel_file,
    guest_memory,
)?;
```

停一下。光看参数和返回值，可以给这段代码画出多大的分工范围？

传进去的是文件和客体内存。加载器不用知道 HTTP、配置文件、甲和乙，甚至没收到 `/kernel` 这段字符串。它要把镜像装进客体内存，再交回一个 `EntryPoint`，告诉后面的代码从哪里、按什么启动协议开始执行。这里有一个容易漏掉的输出，**客体内存里的字节也变了**。

用编辑器跳到 `load_kernel`，可能看到两个定义。[arch/mod.rs](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/arch/mod.rs#L23-L44) 根据编译目标导出其中一个。这次读 [x86_64 版本](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/arch/x86_64/mod.rs#L500-L568)。

- 它对借来的 `&File` 调用 `try_clone()`，得到可供加载器操作的句柄。这个调用仍然指向原来的文件，连读写位置都共享。[Rust File::try_clone](https://doc.rust-lang.org/std/fs/struct.File.html#method.try_clone)
- 它先尝试 ELF。只有得到 `InvalidElfMagicNumber`，也就是开头的格式标记不符，才改试 bzImage。其他 ELF 加载错误会原样往上报。这样，一个已认出格式、却在后面损坏的 ELF 不会被另一次格式尝试盖掉错误。

还记得第二课里，配置和开机都可能返回 204 吗？两次成功之间，隔着一次镜像加载。仓库里有一对很适合放在一起读的测试。[test_boot_config](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vmm_config/boot_source.rs#L135-L149) 用一个空临时文件就能把启动配置建出来。[test_load_kernel_invalid_image_is_rejected](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/arch/x86_64/mod.rs#L835-L850) 把 8192 个零交给加载器，断言它会失败。所以 `PUT /boot-source` 拿到 204，只能说明启动源准备成功。`InstanceStart` 拿到 204，才知道内核镜像已加载、vCPU 也已恢复运行。

最后，[builder 把 EntryPoint 交给系统配置函数](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/builder.rs#L369-L380)，[x86_64 的实现](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/arch/x86_64/mod.rs#L229-L261)用它准备 vCPU 的启动状态。到这里就接回了第二课的 `resume_vm()`。

<div id="history"></div>

## 翻三次提交，看看设计是怎么长出来的

光读今天的代码，很容易觉得每个结构体一开始就长这样。下面三次改动都值得点开。每次先猜哪些文件需要改，再看实际的 diff。

### 第一次，配置为什么要单独放？

[2022 年的 b7108753d](https://github.com/firecracker-microvm/firecracker/commit/b7108753d3fd838922c21826de052a475fb2c6e4) 之前，`BootConfig` 自己带着一份 `description`。改完以后，描述和启动资源在 `BootSource` 里并排存放。现在要拿到配置，读 `config` 就行，不必先拿到装着文件的 `BootConfig`。

这里有一种常被漏掉的耦合。在 [lib.rs 第 441 行附近](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/lib.rs#L441-L450)，维护者专门写了一条注释，提醒这里的结果必须和 [resources.rs 里的转换](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/resources.rs#L728-L748)保持一致。两个函数分别为开机后和开机前服务，互相没有调用。

假设要给用户多展示一个配置字段，只查「谁调用了我」就会漏掉另一个实现。我会给同一个冷启动实例在开机前后各查一次 `GET /vm/config`，比较这个字段按约定应当保持一致的部分。某些设备参数会在启动时才确定，整份 JSON 直接判等会误报。

### 第二次，文件要早开，默认参数却要晚选

[2b9ac7ac0 的提交说明](https://github.com/firecracker-microvm/firecracker/commit/2b9ac7ac0eace495c49582b7856931a1df88b820)记录了一个具体的麻烦。以前，用户省略 `boot_args`，`BootConfig::new` 就填上默认命令行。等其他启动环境拿到它，已经分不出用户是没填，还是特地写了那串恰好与默认值相同的参数。

现在这里保留 `None`。[KVM 组装函数](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/builder.rs#L200-L206)按自己的需要选默认值，[Enclave 的组装函数](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/nitro_enclave/enclave_builder.rs#L119-L135)可以选另一套。

同一个构造函数里，文件路径尽早变成句柄，未填的参数却要一直保留到后面。这给了我一个判断时机的办法。**要让后续步骤用上同一个文件，就在这里打开。要让后续步骤按环境做决定，就把它需要的区别保留下来。**

### 第三次，多认一种内核，HTTP 要改吗？

[1abe0c97f](https://github.com/firecracker-microvm/firecracker/commit/1abe0c97f737798ca43df9686d565b78aa7a8d54) 给 x86_64 增加了 bzImage 启动支持。打开文件列表，六个文件都在 `src/vmm` 下。HTTP 解析、资源准备、通用的 `builder.rs` 都没动。

改动也没有完全藏进加载器。bzImage 的启动头需要交给后续代码使用，所以 [EntryPoint](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/arch/mod.rs#L147-L160) 多了 x86_64 专用的 `setup_header`。连手工构造 `EntryPoint` 的测试都要补字段。

这正是我喜欢拿提交记录读设计的原因。前面那一行 `load_kernel(&File, …)` 挡住了格式变化对上游的影响。顺着它的返回值往下看，又能找到哪些地方必须跟着变。

<details>
<summary>在本地仓库复查这三次改动</summary>

```sh
cd ~/firecracker
git show --stat b7108753d
git show 2b9ac7ac0
git show --stat 1abe0c97f
```

第二条提交的测试也很有意思。过去检查命令行是否等于某个默认值，后来改成检查 `cmdline.is_none()`。如果只改实现、保留原来的断言，测试就在强迫公共模块继续替下游做决定。

</details>

<div id="design"></div>

## 换你来改，第一刀落在哪里？

**练习一。** 一个旧客户端用 `image` 代替 `kernel_image_path`。现在只想让 HTTP 接口兼容这个别名，配置文件依旧严格校验。直接给 `BootSourceConfig` 的字段加反序列化别名，行吗？

<details>
<summary>先找模块图上两条路在哪里汇合</summary>

会多改一处行为。HTTP [直接按 BootSourceConfig 解析](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/firecracker/src/api_server/request/boot_source.rs#L11-L18)，而配置文件先在 [main.rs](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/firecracker/src/main.rs#L597-L606) 解析成 [VmmConfig](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/resources.rs#L98-L106)，里面也嵌着同一个类型。给共享类型加别名，两个入口都会接受它。

我会把兼容处理留在 HTTP 解析模块里，交给 VMM 的仍是原有配置。补两条测试，一条确认 HTTP 接受别名，另一条确认配置文件拒绝它。如果两个入口本来就想共享这条规则，直接改公共类型反倒合适。

两个入口最后都用 [build_boot_source](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/resources.rs#L235-L245)。如果删掉这个公共方法，打开资源、处理失败、替换现有配置的逻辑就得在两处维护。这部分值得共用。

</details>

**练习二。** 给 Agent 设计一个任务队列。用户提交 `/work/plan.md`，十分钟后才有空闲机器。产品要求读到提交时的文字。你会把什么放进队列？

<details>
<summary>对照路径、打开的文件和内容副本</summary>

只存路径，十分钟后可能打开了 B。提交时打开文件，之后依然可能读到被改写的 A。换一台机器执行时，原进程的文件描述符数字也没有直接用途。

如果只是短文档，我会让提交端把确认过的文本随任务一起交上来。文档很大，可以把确定的版本存进不可变存储，队列只带版本标识。原始路径仍然可以保留，方便向人解释这份输入从哪来。

再写两条测试。一条在排队后替换路径，一条原地覆盖。两次执行都应拿到旧文字。只有前一条测试，很容易让一个保存句柄的实现蒙混过关。

</details>

## 合上仓库，试着画回去

从 `BootSource` 开始画。往上画出 HTTP 和配置文件两个入口，往下画出查询配置和加载内核两条路。在箭头旁标清楚，传的是路径、打开的文件，还是入口地址。最后在那条可能失败的赋值旁标上，失败时哪份数据留下了。

下次读陌生项目，可以沿用这个办法。挑一个实际会变化的东西，跟着它换一次类型，再找一次真实改动，看影响传到了哪里。

[第四课](/blog/firecracker-memory/)接着读 `load_kernel` 的另一个参数 `guest_memory`。我们已经知道字节从哪个文件来。假如加载器要把它们写到客体物理地址 `0x100000`，宿主进程该往哪里写？等虚拟 CPU 来取指，KVM 又怎么找到同一块内存？

[回到模块图](#map) · [重做文件实验](#lab) · [系列课程表](/blog/firecracker-start/#roadmap) · [全部课程](/tutor/)
