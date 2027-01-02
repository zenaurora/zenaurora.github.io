---
title: "LayerFS 实作｜每次读写都加了锁，Bob 的修改怎么还会丢？"
description: "用 Rust 写一个能停在提交中途的工作区。挪动 Bob 出手的时刻，看看为什么 Alice 需要记住三份不同的版本。"
date: 2027-01-03
authors: [maokaihe]
tags: [LayerFS, Rust, "fully AI"]
---

<link rel="stylesheet" href="/static/layerfs/workspace.css">
<script type="module" src="/static/layerfs/workspace.js"></script>

[LayerFS 源码课](/blog/layerfs/)　·　[调整提交顺序](#interleave)　·　[下载 Rust 文件](#rust)　·　[对照真实实现](#upstream)

请你帮忙看一段代码。两个人从同一份目录出发。Alice 要改 `limit`，Bob 要改 `region`。他们各自有一份私有工作区，最后把结果交到同一条分支 `team` 上。

有人给分支头加了一把 `Mutex`。读取时锁一次，交回新版本时也锁一次。生成新目录可能要花很长时间，那段工作放在锁外。下面是把函数摊开后的写法。

```rust
let seen = {
    let head = branch.lock().unwrap();
    head.clone()
};

let candidate = build_from(&seen, my_edits);

{
    let mut head = branch.lock().unwrap();
    *head = candidate;
}
```

假设 `head` 里装的是指向不可变版本的 `Arc`。谁都拿不到绕过锁修改分支头的机会。Alice 从来没碰 `region`，两人也都收到了成功回复。最后 `region` 却从 Bob 写的 `us` 变回了最初的 `cn`。

**哪一行做错了？** 先给 Alice 加一行打印，把 `seen` 里的 `region` 打出来。

```text
Alice  拿锁，读到 H0，region = cn，放锁
Alice  正在 H0 上构造新目录
Bob    拿锁，交付 H1，region = us，放锁
Alice  拿锁，交付自己准备好的整个目录，放锁
```

最后一次加锁确实成功了。Alice 终于可以独占一份她**从未读过**的 H1。`*head = candidate` 却无条件写回了从 H0 算出的整棵树，连 `cn` 一起带了回来。

这是一个故意写坏的教学实现。真正在 LayerFS 里读到的是[检查历史前提的代码](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-persistence/src/history/graph/commit.rs#L141)。要理解作者为什么还要费力检查，我们先把错误留着，再给这两个人各发一个小工作区。

<div id="interleave"></div>

## 只让 Bob 换一个出手时刻

目录里有三个文件。每个文件只存一个很短的字符串。两个人打开工作区时都绑定在 H0。

| 哪一份 | limit | note | region |
| --- | --- | --- | --- |
| 起点 H0 | 10 | old | cn |
| Alice 打算提交的内容 | 12 | 已删 | cn |
| Bob 打算提交的内容 | 10 | old | us |

Alice 还做了一件容易被遗漏的事。她刚把这一轮要交的内容封存好，就在自己的目录里把 `limit` 从 12 改成了 **14**。这次修改留给下一轮。

下面把她的提交拆成三步。**准备**时，Alice 看一眼现在的分支头，把已封存的内容合进去。**发布**时，她请求推进分支头。**安装**时，她把这一次获准发布的版本当作新的本地基底，保留封存之后的写入。Bob 也做同样三步，只是让他一次做完。

先选中间的 ②，点「试着去掉版本检查」。只盯着分支那一列的最后两个字母。恢复检查以后，再从 ① 换到 ③。两人的提交都能成功，两次结束时 Alice 读到的 `region` 会一样吗？

<figure data-lfs-interleave hidden></figure>

<details>
<summary>我在纸上推演。给我三种顺序的答案</summary>

下表都保留版本检查。三个值依次是 `limit`、`note`、`region`，减号表示没有这个文件。每一行都从 H0 重新开始。

| Bob 什么时候提交 | Alice 的结果 | 最终的 team | Alice 最终读到 |
| --- | --- | --- | --- |
| ① 准备之前 | 接受 H2 | H2 · 12 − us | 14 − us |
| ② 准备之后，发布之前 | HeadMoved | H1 · 10 old us | 14 − cn |
| ③ 发布之后，安装之前 | 接受 H1 | H2 · 12 − us | 14 − cn |

② 去掉检查就回到开头。Alice 把 H1 覆盖成 H2，分支变成 `12 − cn`。③ 里 Bob 准备时已经看到了 Alice 的提交，所以他会保留 12 和对 `note` 的删除。

</details>

真正让我想在这里停一下的是 ① 和 ③。分支最后三个文件的内容完全相同。只看最终分支，你猜不出 Alice 的下一次读取会拿到什么。要知道答案，还得知道她**安装的是哪一份回执**。

这里给教学程序定一条简单的规则。准备时能合并已经看见的新版本。准备好以后分支再变，就直接拒绝这一次。LayerFS 的普通提交还有机会补做合并。本文中的 `HeadMoved` 等名称是小程序里的结果，最后会去对照项目的实际处理。

<div id="rust"></div>

## 一份能停在任意两步之间的 Rust 文件

<a href="/static/layerfs/workspace.rs" download="workspace.rs">下载 workspace.rs</a>。只用标准库，所有目录都在内存里。存到空目录后，可以这样编译运行。

```bash
rustc --edition=2021 workspace.rs -o workspace
./workspace
```

程序按顺序列出六个例子。先读 `early`、`race`、`late`，对应上面的 ①②③。右边的 `H0 + edits` 意思是「仍以 H0 为基底，加上自己的修改后读到这些值」。文中的表格是按代码推演的预期结果。

想换顺序，直接从文件末尾的 `run` 读起。把 `bob()` 从一行挪到另一行即可。这里用一个线程按指定顺序交错执行两人的动作。在去掉版本检查的代码里，只要有一种合法顺序会丢掉修改，就足以推翻「加锁后每次都正确」。换成两个线程反复 `sleep`，反而更难把同一处错误讲给别人看。

## 删了 note，为什么一读又回来了

`Tree` 是一棵完整的目录树，这里简化到只有一层。`Patch` 只存工作区想改变的名字。为了把注意力放在时序上，名字和值都取程序里的字符串常量。

```rust
type Name = &'static str;
type Value = &'static str;
type Tree = BTreeMap<Name, Value>;
type Patch = BTreeMap<Name, Option<Value>>;
```

把 `note` 删除时，如果只调用 `edits.remove("note")`，下一次查不到本地修改，就会回到 H0 把 `old` 读出来。那行代码做的是「撤销我对 note 的编辑」。

所以程序用 `edits.insert("note", None)` 表示「我决定它应该消失」。下面的两个 `None` 隔着一层 `Option`。

| `edits.get("note").copied()` | 对这个名字的决定 | 读到 |
| --- | --- | --- |
| `None` | 交给基底 | old |
| `Some(None)` | 明确删除 | 不存在 |
| `Some(Some("new"))` | 本地改写 | new |

给你一行看起来更紧凑的写法。先代入第二行的值。

```rust
self.edits.get(name).copied().flatten()
    .or_else(|| self.base.tree.get(name).copied())
```

`flatten()` 把「没意见」和「删掉」都压成了 `None`。`or_else` 于是又找回了 `old`。把外层匹配单独写开，删除才有机会提前结束查询。

```rust
fn read(&self, name: Name) -> Option<Value> {
    match self.edits.get(name) {
        Some(value) => *value,
        None => self.base.tree.get(name).copied(),
    }
}
```

这就是 [LayerFS 的 NameLayers](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-overlay/src/contract/types.rs#L224) 里 `Option<Option<u64>>` 值得保留的那层区别。真实目录绑定的是 serial，本文直接存了文件内容。[第 13 课](/blog/layerfs/generations/)把同一件事又推到了字节和截断上。

## 封存 12 的同时，怎样允许她继续写 14

刚才的 `edits` 只有一份。封存的时候如果只记一句「稍后来读」，等到构造者真的来读，`12` 可能已经变成 `14`。最直接的修法是复制整张修改表。现在手边还有一个更便宜的选择。

先给完整目录配一个版本号。假定只有一条分支，编号从 H0 开始，分支每成功接收一次新版本就加一。工作区能保留自己打开时的 `Head`，分支那边可以独立地换掉它目前指向的版本。

```rust
struct Revision {
    id: u64,
    tree: Tree,
}

type Head = Arc<Revision>;
struct Branch(Mutex<Head>);
```

接下来把 `Head` 和本地修改放在一起，封存时把两者一起交出去。

```rust
struct Workspace {
    base: Head,
    edits: Patch,
}

struct Captured {
    frozen: Workspace,
    late: Patch,
}
```

```rust
impl Workspace {
    fn capture(self) -> Captured {
        Captured { frozen: self, late: Patch::new() }
    }
}
```

方法收下 `self`，把原工作区移进 `frozen`，给后来者留一张空表。旧表的条目没有逐个克隆。在 `run` 里停在这个位置。

```rust
let mut c = alice.capture();
c.late.insert("limit", Some("14"));
```

```text
c.frozen.base        limit=10    note=old     region=cn
c.frozen.edits       limit=12    note=删除
c.late               limit=14
```

从第二行往上查，构造者读到 12。从第三行往上查，在挂载中工作的程序应该读到 14。这里最有用的 Rust 细节是，`alice.capture()` 之后，原来的 `alice` 已经被移动。再写一遍 `alice.capture()`，编译器会拦住你。下一次想提交，要等这一次把工作区交还回来。

但这个例子里 `c` 本身仍然可变，同一模块的代码可以直接改 `c.frozen.edits`。**移动所有权消除了旧入口，没把字段变成只读。** 真要把它做成库，我会把这些类型放进独立模块，隐藏字段，给调用者一个只能写入 `late` 的方法。再看真实的 [capture](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-overlay/src/generation/capture.rs#L51)，它推进代号，让旧行留在原来的代里，也要检查是否有未结清的票据。数据库行不会因为某个 Rust 变量被移动就自动封存。

## 三份版本，哪两份应该比较

把 Bob 放到 ①。Alice 和 Bob 都从 H0 起步。Alice 准备合并时，Bob 已把分支推进到 H1。假设最后 Alice 发布 H2。列出她接触到的三个版本，马上能排除一个看似谨慎的修法。

| 程序里的值 | 这一轮的值 | 拿来回答什么 |
| --- | --- | --- |
| `frozen.base` | H0 | Alice 从哪里开始改？ |
| `seen` | H1 | 构造这份候选时，已经考虑过谁的工作？ |
| `accepted` | H2 | 这次发布实际给了她哪一份新基底？ |

如果总要求「发布时分支仍等于 `frozen.base`」，① 也过不了。Alice 明明已读过 H1，还把 Bob 的修改合进候选了。现在要防的是她算完以后**又有人推进了 H1**。所以先用 H0 算清改动，再拿 H1 约束发布。H2 要到发布成功后才有。

### 用 H0 判断谁改过哪一格

先把 H1 整棵复制给 `merged`。逐个文件问三个问题。Alice 有没有改？双方是否已经一致？如果她改了、答案也不一致，Bob 有没有动过它？

```rust
fn prepare(self, branch: &Branch) -> Step<Prepared> {
    let seen = branch.head();
    let mut merged = seen.tree.clone();
    for name in FILES {
        let base = self.frozen.base.tree.get(name).copied();
        let ours = self.frozen.read(name);
        let theirs = seen.tree.get(name).copied();

        if ours == base || ours == theirs {
            continue;
        }
        if theirs != base {
            return Err(self.fold(Stop::Conflict));
        }
        match ours {
            Some(v) => { merged.insert(name, v); }
            None => { merged.remove(name); }
        }
    }
    Ok(Prepared { input: self, seen, merged })
}
```

按 `FILES` 的顺序走完 ①。

| 文件 | base | ours | theirs | 合并器做的事 |
| --- | --- | --- | --- | --- |
| limit | 10 | 12 | 10 | 只有 Alice 改了，写入 12 |
| note | old | 无 | old | 只有 Alice 删了，移除这个键 |
| region | cn | cn | us | Alice 没改，保留从 H1 复制来的 us |

14 一次也没出现。整个函数只问了 `self.frozen`。改成 `conflict` 剧本，Bob 抢先把 `limit` 改到 8。第一行变成 `10 / 12 / 8`。两个跳过条件都不成立，`theirs != base` 成立，模型拒绝这次提交。

这里还有两种很容易混淆的 `clone`。`branch.head()` 克隆的是指向不可变版本的 `Arc`，旧版本可以在放锁之后继续读。`seen.tree.clone()` 克隆的是整张 `BTreeMap`，要为每个键值对留位置。即使字符串只复制引用，条目数增加，开销仍会增加。这笔成本发生在准备阶段，正好解释了为什么我们想把工作放到锁外。真实项目会尽量[复用未动的树页](/blog/layerfs/extents/)，模型为了看清先后顺序，宁可复制三项。

### 用 H1 守住发布那一步

回到开头的代码。只要把下面这个判断放进**同一个**临界区，② 的坏结果就不再可能发生。

```rust
fn advance(&self, seen: &Head, tree: Tree) -> Result<Head, Stop> {
    let mut head = self.0.lock().unwrap();
    if head.id != seen.id {
        return Err(Stop::HeadMoved);
    }
    let next = Arc::new(Revision { id: head.id + 1, tree });
    *head = next.clone();
    Ok(next)
}
```

用手指按住 `let mut head`。从取得 guard 到替换 `*head`，另一个遵守这把锁的写者进不来。若先调 `branch.head()` 检查，放锁，再拿一次锁替换，Bob 只要站进两次拿锁之间的空隙，老问题就回来了。

② 里，Alice 准备时看到 H0，Bob 随后发布了 H1。比较失败，`advance` 不动分支。这样做可能拒绝一份本来有机会合并的工作。直接拒绝让这个模型非常容易验证。另一种做法是在看到 H1 后重新计算，还得给这次额外的工作设一个代价上限。等会儿会在源码里看到它。

<details>
<summary>把两次加锁改为一次，从读 head 到发布都不放锁，会不会也正确？</summary>

可以。只要所有分支写者都遵守同一把锁，Bob 进不来，就不可能在这段时间抢先。代价是 Alice 在构造整棵树时，Bob 连自己的短更新都得等。目录很小，竞争很少，我会认真考虑这个简单版本。

在这个演示程序里，如果持有 guard 时还在同一个线程里调用 `bob()`，它又会尝试拿同一把锁。这样的嵌套调用不能用来模拟「先让 Bob 等，Alice 做完再让他进来」。要把 `bob()` 挪到 guard 释放之后，或者让两个真正独立的线程去争。

</details>

### 拿自己的回执安装

现在把 Bob 挪到 ③。Alice 先成功发布 H1。`advance` 一份 `Arc` 放进分支，一份通过 `Ok(next)` 交回。然后 Bob 看见 H1，保留 Alice 的 12 和删除操作，加上 `region=us`，发布 H2。

此时 Alice 手里的 H1 还活着。猜一下，下面这个方法需要一个 `&Branch` 参数吗？

```rust
impl Published {
    fn install(self) -> Workspace {
        Workspace { base: self.accepted, edits: self.late }
    }
}
```

它甚至没法通过参数去查询最新分支。结果正是 H1 叠上 `limit=14`，所以 Alice 读到 `14 − cn`。如果写成 `base: branch.head()`，表面上她会更快看见 `us`，代价是安装了一个**没有和自己的后写一起检查过**的版本。

把 Bob 最后的修改换成删除 `limit`，问题就尖锐了。Alice 的 14 是针对原文件写的。现在应该让这个文件重现、保留删除，还是请人处理冲突？一次偷偷的重新查询，替用户做了一个根本没讨论过的决定。

<div id="overlap"></div>

## 合并明明成功了，为什么还不让发布

回到 ①。现在候选已经算好，分支也停在 H1。在 Alice 调 `publish` 之前，只给她加一笔后写。

```rust
p.input.late.insert("region", Some("eu"));
```

这就是 `overlap`。看这四行，试着找出应该交叉检查的两组名字。

```text
封存结果 ours       12  −  cn
合并结果 merged     12  −  us
合并改动了          region
封存后的写入        limit、region
```

最容易选错的是 `limit`。Alice 确实连续改了两次，但从 `ours` 换到 `merged`，`limit` 的基底值仍是 12。`region` 才是重叠项。`eu` 写下去时看到的还是 `cn`，马上要装进来的却是 `us`。

```rust
impl Prepared {
    fn publish(self, branch: &Branch) -> Step<Published> {
        let Self { input, seen, merged } = self;
        let overlap = input.late.keys().any(|&name| {
            input.frozen.read(name) != merged.get(name).copied()
        });
        if overlap {
            return Err(input.fold(Stop::LiveConflict));
        }
        match branch.advance(&seen, merged) {
            Ok(accepted) => Ok(Published { accepted, late: input.late }),
            Err(reason) => Err(input.fold(reason)),
        }
    }
}
```

把第三行集合与第四行求交集就能认出 `LiveConflict`。如果错拿 H0 和 `merged` 做差，即使没加 `eu`，`limit` 从 10 变到 12 也会被圈出来。于是第一轮原本能成功的提交都可能被误拒。

这里值得反驳一句。**我的小程序每次都写完整字符串，为什么不干脆让 eu 覆盖 us？** 在这个模型里可以选择这种语义。它对真实文件系统却不够用。

假设程序只覆盖了旧文件偏移 6 的一个字节，旧长度是 8，另一边把文件截成了 4。后写里还记着原先的长度和可继承范围。只说「让新写赢」没有交代偏移 4、5、7 的字节该从哪里来。再换成目录，原来只有 `x`，本地删掉 `x` 算出目录已空，另一边恰好添加了 `y`。拿旧计数覆盖新基底，目录里明明有 `y`，却可能被当作空目录。

模型在这里刻意保留更保守的拒绝策略，让我们能观察到第三类失败。

| 程序中的结果 | 被什么证据拦住 | 这次该查哪里 |
| --- | --- | --- |
| `Conflict` | 从同一份 10，两个候选分别改到 12 和 8 | 基底、封存结果、已观察的分支 |
| `HeadMoved` | 候选只考虑了 H0，临发布已是 H1 | 观察的版本和当前版本 |
| `LiveConflict` | 合并改变了 `region`，后写也依赖它 | 封存结果、合并结果、后写集合 |

## 拒绝 Alice 以后，谁把 14 还给她

如果 `publish(self)` 只回一个 `Err(HeadMoved)`，它已经拿走了 `self`。工作区里的那些值会跟着失败路径一起被丢掉。Rust 可以很忠实地帮我们释放掉用户还想要的东西。

所以模型给错误分支也留了位置。

```rust
type Step<T> = Result<T, (Stop, Workspace)>;
```

```rust
fn fold(self, reason: Stop) -> (Stop, Workspace) {
    let mut ws = self.frozen;
    for (name, value) in self.late {
        ws.edits.insert(name, value);
    }
    (reason, ws)
}
```

按 `race` 的输入做一次覆盖。先取回原来的 `limit=12` 和 `note=删除`。再把 `late` 里的 `limit=14` 插入同一张表，`12` 被替换。工作区回到 H0 加这两项修改，仍读到 `14 − cn`。下次提交有机会同时把 14 和对 `note` 的删除带过去。

如果只保留 `late`，删除会丢。若把两张表的覆盖顺序反过来，14 又会退回 12。**在确定没有发布时，折回前后逐个检查同一个挂载的可见内容，答案应该相同。** 这条要求不关心两张表最后剩几张。

这里的错误类型成立有个前提，三个 `Stop` 全发生在分支被本次操作修改之前。假如 `advance` 跨网络发给数据库，连接在对方提交后中断，单凭超时就返回一个可再次提交的工作区，会给调用者错误的暗示。那时我会在返回类型里另留一种结果，带上尝试标识和待确认的状态，先去查证。[第 16 课](/blog/layerfs/publish/#receipts)里还有已发布、本地安装被拒的情形，也不能套这段 `fold`。

<div id="upstream"></div>

## 去真实仓库里找一个能难倒它的例子

用 [LayerFS 2.0.2 的固定快照](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/Cargo.toml) 做对照。打开 [live_merge.rs 中的一个用例](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-store-service/tests/commit/live_merge.rs#L117)，暂时遮住 `expect_err` 以后的部分。

```text
起点                目录 d 里只有 x
Alice               改 a.txt，封存
Bob                 新增 d/y 并提交
Alice 的提交进行中    另一个写者在她的工作区删除 d/x
```

假如把三个路径看成三个独立的键，刚才那段 `overlap` 会得到什么？合并新增的是 `d/y`，后写删掉的是 `d/x`。两个集合没有交集。给小程序扩充几个文件名，它就会放行。

再往下读项目的断言。它要求这次拒绝里包含 **`/d`**。共同变化的是目录本身。Alice 删除 x 时算出的目录状态是在「这里只有 x」的前提下产生的。增加 y 会影响这个前提。

[active_overlap](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-overlay/src/generation/capture.rs#L91) 会查合并涉及的 serial 在新代有没有 inode 行，还会查以这个 serial 为父目录的名字行。即使两个名字不同，父目录也能把它们联系起来。

接着再看用例后半段。第一次 Alice 没有发布，x 在本地仍消失，`a.txt` 的编辑也还在。下一次提交把删除一起捕获进去，合并器可以把两个人的修改放在一起算。最后 x 不在，y 还在，试图删除 `d` 会因为目录非空而失败。这最后一个动作特别值得学。它检查了一个**依赖目录状态的后续操作**，比单独读出 `y` 多提供了一条证据。

### 为什么真实代码还要加一道 MutationHold

小程序把 `Prepared` 按值传进 `publish`。在没有共享可变入口的这段代码里，没人能在重叠检查之后再改 `input.late`。真实挂载却仍在接收内核请求。若最后一次检查完就放行所有写者，刚才的删除完全可以晚到一步。

读 [run.rs 里拿到 hold 的地方](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-store-service/src/workspace/commit/run.rs#L698)，再回到 [live.rs](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-store-service/src/workspace/commit/live.rs#L1)。前面有一次不阻挡写者的预查，能早点排除已经不可能成功的提交。最后一次检查会暂时挡住新的本地修改，并把这份保护延续到安装。此处保护的是本地后写。另一边，[条件推进分支的 SQL 调用](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-persistence/src/history/graph/commit.rs#L198) 保护的是共享历史。两个地方各放一个并发写者，你就能分别解释为什么需要它们。

仓库中还有一对很适合自己读的例子。先看 [commit_with_window](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-store-service/tests/commit/live_merge.rs#L44) 怎样把闭包留到某个阶段的开头，只调用一次。然后比较[写入合并涉及的文件](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-store-service/tests/commit/live_merge.rs#L163)和[另外新建一个文件](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-store-service/tests/commit/live_merge.rs#L275)。后一个例子会先从工作区读一次，再去分支读一次。看到两个不同结果时，你现在能判断哪一个请求越过了捕获边界。

### 带回项目之前，先划掉四个假设

| 小程序为了讲清楚做的选择 | 读真实代码时要补回什么 |
| --- | --- |
| 一条分支，版本号单调增加 | [实际身份](/blog/layerfs/history/)有 Layer、Commit、分支绑定和所属范围。真实 ID 无法按数值大小推断先后 |
| 准备后有人推进就拒绝 | 普通提交可以在[发布段里补合并](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-store-service/src/workspace/commit/run.rs#L549)，代价受[预算](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-store-service/src/workspace/commit/merge.rs#L29)约束。`race` 演示的是更严格的策略 |
| 每个文件是一个值，冲突就折回 | 项目能做[文本合并、移动和冲突标记](/blog/layerfs/merge/)。发生冲突时可能把合并结果装进本地，供人继续处理 |
| 每次要么明确成功，要么明确没发出去 | 已知成功才有条件[安装对应的根](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-overlay/src/generation/install.rs#L5)。[失败收尾](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-store-service/src/workspace/commit/settle.rs#L23)还要处理已发布但安装被拒、资源未释放和结果未知 |

这里没实现文件系统挂载、持久化和断电恢复。程序中的临界区只约束一份进程内存，真实 Store 的跨进程协调在[第 11 课](/blog/layerfs/store/)。

<div id="last-turn"></div>

## 最后一轮，region 绕了一圈又回到 cn

`aba` 是源文件最后一个剧本。Alice 仍然拿着根据 H0 做好的候选。Bob 已经写完 `us`，又有人把它改回了 `cn`。

```text
H0   10 old cn    Alice 准备时看见它
H1   10 old us
H2   10 old cn    Alice 要发布时看见它
```

两棵树里每个字节都相同。现在把 `advance` 的条件从 `head.id != seen.id` 换成 `head.tree != seen.tree`，你会批准这次改动吗？

<details>
<summary>先说调用者到底要求比较什么</summary>

用现有代码，H2 和 H0 是两个版本，Alice 收到 `HeadMoved`。若只比三份文件的内容，这一次会放行。把相等条件换掉，程序能给出的承诺也变了。

如果调用者只在意这三个文件的完整值，能证明计算只依赖这三个值，而且允许把新结果接在 H2 之后，那么重新使用这份计算有理由。若调用者明确要求「只能在 H0 上发布」，即使内容相同，也不能把 H2 当作 H0。项目中的 [required_head](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-persistence/src/history/graph/commit.rs#L143) 检查的是目标节点身份。

这个例子借用了 ABA 的形状，观察到的内容从 A 变到 B 又回到 A。这里讨论历史版本和内容的区别，全程有锁，也没有裸指针复用。

</details>

还有一个留给你的改动。把 `race` 里失败后的工作区直接拿去重新 `capture`，假设 Bob 不再写，忽略其他变化。这次分支上的 `limit` 会是 12 还是 14？

<details>
<summary>把第二次捕获的输入写出来</summary>

第一次明确失败，原先的 12 和后写的 14 已按先后折回，工作区保存的是 `limit=14` 和 `note=删除`。第二次捕获收下这两项。分支 H1 已有 Bob 的 `region=us`。干净合并后得到 `14 − us`。如果业务只批准发布第一次封存的 12，直接重做一次提交连输入都换了。那就得另行保存原候选，或者请调用者确认新输入。

</details>

<div id="reprepare"></div>

## 自己改一次，让分支仍然得到 12

还是 `race`。假如要求「接受 Alice 第一轮交的 12，同时保留 Bob 的 us 和 Alice 下一轮的 14」，你现在知道，等失败折回再重新捕获就太迟了。

打开 `run`，在时刻二的 `match` 后面找到单独一行 `p.publish(&branch)`。只替换这一行。在把 `p` 交给发布函数之前，允许自己多看一次分支。

```rust
let ready = if branch.head().id != p.seen.id {
    p.input.prepare(&branch)?
} else {
    p
};
ready.publish(&branch)
```

注意被复用的是 `p.input`。它还握着第一次封存的 12 和单独放着的 14。丢掉的只有基于旧 head 的计算结果。`?` 在这里能提前返回，因为 `prepare` 和 `publish` 即使成功类型不同，失败时都会交回 `(Stop, Workspace)`。

| 同一次竞争，改变恢复位置 | 分支最后读到 | Alice 最后读到 |
| --- | --- | --- |
| 保留原程序，第一次拒绝后就停 | 10 old us | 14 − cn |
| 等失败折回，再发起全新的提交 | 14 − us | 14 − us |
| 保留封存输入，再算一次候选 | 12 − us | 14 − us |

这次提前重查只是给成功多一个机会。检查结束后仍然可能来第三位写者，`advance` 里的锁内比较必须保留。这段改法也直接从第一次封存的输入重算。真实实现还可以[沿上一次合并结果继续算](/blog/layerfs/publish/)，并限制发布段里的工作量。

回到开头那段有锁的代码。下次有人把它递给你，试着在 `*head = candidate` 旁边写下这一句评语。

> 这份候选已经包含了哪个版本的工作？请在同一把锁里确认它仍是当前版本，再推进分支。若不再匹配，先保留本地编辑，再决定补合并还是拒绝。

能把这个问题问清楚，就能把加锁、版本比较和失败恢复串成一条别人可以检查的理由。

---

[回到第 15 课，读 Capture](/blog/layerfs/capture/)　·　[第 16 课，发布与收尾](/blog/layerfs/publish/)　·　[带着这份代码去模拟面试](/blog/layerfs/review/#interview)
