---
title: "main 明明在分支列表里，为什么挂不上？"
description: "从列表里的 11、12、32 三种前缀入手，读懂 main 的解析顺序、空分支的起点和 CommitId 的来历。"
date: 2027-01-01
order: 2
authors: [maokaihe]
tags: [LayerFS, Rust, "fully AI"]
---

<link rel="stylesheet" href="/static/layerfs/reading.css">
<script type="module" src="/static/layerfs/course.js"></script>

[全部课程](/blog/layerfs/)　/　第 02 课，共 20 课

接着上一课，在同一个终端运行 `layerfs branch list book/api`。这轮实验得到的两个 ID 如下，只保留前几位。

```text
BRANCH  COMMIT
blue    12668fae36c8fa
main    32cb785746e8f8
```

如果照第一列的名字写个脚本，逐个调用 `workspace mount`，它会在第二行出错。

```bash
layerfs workspace mount book/api main --host
```

这里会得到 `InvalidInput`，并提示先 fork。奇怪的是，`file read book/api main /limits.txt` 明明读得到文件。要解开这个疑问，用不着先读挂载代码。**看看第二列的头两个字符。**

## 列名叫 COMMIT，值有两种类型

[历史模块](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-history/src/identity.rs#L380)给能出现在历史图里的节点定义了一个枚举。

```rust
pub enum NodeId {
    Commit(CommitId),
    Layer(LayerId),
}
```

写进记录时两者都是 33 字节。第一个字节是类型，其余 32 字节是摘要。`12` 是十六进制的 `0x12`，表示 Commit。`32` 表示 Layer。于是上面两行可以重读成「blue 现在给我一个 Commit，main 现在给我一个 Layer」。

但如果写脚本的人据此改成「只有 `12` 开头的行能挂载」，还会错。想想上一课刚 fork、还没写 12 的那一刻。

## 刚 fork 时，没有一条新 Commit

给各版本起短名字。`L0` 是导入生成的 Layer，`C1` 改了限额，`C2` 新增测试结果，`L1` 是最终发布的 Layer。横向表示时间，记录里的父指针指向过去。

```text
main    L0 ─────────────────────────── L1
         │                              │
         └─ blue ── C1 ── C2 ◀──────────┘ source_commit
                  改成 12  新增 result.txt
```

把[记录定义](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-history/src/records.rs)打开，按第一课的操作填下面四行。留意两个会移动的字段。

| 操作完成后 | LayerStack.head_layer | blue.base_layer | blue.head_commit |
| --- | --- | --- | --- |
| 导入 | L0 | 尚无 blue | 尚无 blue |
| fork blue | L0 | L0 | None |
| 两次提交 | L0 | L0 | Some(C2) |
| publish blue | L1 | L0 | Some(C2) |

一个 Project 的 `LayerStackRecord` 保存名字、分配身份用的 scope、格式 profile 和最新的 Layer。各个 `LayerRecord` 顺序相连。L1 的父是 L0，`source_branch` 和 `source_commit` 另记这次发布取自哪里。发布可以重新处理 mtime，[第 18 课](/blog/layerfs/branches/)会说明为什么 L1 和 C2 的根可能不同。

`BranchRecord` 还需要一种能力。刚 fork 出来的 blue 应当立刻可读、可挂载，尽管它还没有提交。在 [commit_branch](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-persistence/src/history/graph/commit.rs#L141) 中，负责给出当前节点的恰好是这三行。

```rust
let answered = branch
    .head_commit
    .map_or(NodeId::Layer(branch.base_layer), NodeId::Commit);
```

把 `NodeId::Commit` 当作一个函数读。`Some(C2)` 交给这个函数，得到 `NodeId::Commit(C2)`。`None` 选择左边的默认值 `NodeId::Layer(L0)`。**因此一条真正可写的分支，也可能给出以 32 开头的节点。** 类型前缀告诉你读到了什么，不能告诉你允许对这个名字做什么。

每个节点都有文件系统根。要读 C2 里的一个文件，可以从 C2 的根向下找，无需从 L0 开始回放每一条修改。

## 真正决定 main 含义的是一次提前返回

[CLI](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/api/crates/layerfs-cli/src/parse.rs) 把位置参数交给调用接口。文件读取走的 [context_target](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-store-service/src/families/args.rs#L118) 能认出 `ContextTarget::Main`。再看更一般的[历史引用解析](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-store-service/src/history/resolve.rs#L209)，把下面这个判断放到查询数据库之前，意义就很清楚了。

```rust
if text == MAIN {
    return Ok(Named::Main);
}
```

在这个引用位置，保留名 `main` 先被认出，取的是 `NodeId::Layer(stack.head_layer)`。其他名字先查同名 Branch。名字没匹配上，才考虑完整的节点 ID，或至少 8 个十六进制字符且能唯一确定节点的前缀。显式要求传 ID 的参数另有解析规则。这里用的是未加命名空间的输入，[第 19 课](/blog/layerfs/control/)再看 scope 怎样改写名字。

于是就能解释四个入口的行为。

- [列表](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-store-service/src/history/listing.rs#L233)为了方便查看，把主线和分支排在一起。
- [fork](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-store-service/src/history/branch.rs#L75)可以从 main 取起点，但不允许给新分支取这个保留名。
- [挂载](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/control/crates/layerfs-workspace/src/route/send.rs#L225)需要可写分支，[文件修改](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-store-service/src/filesystem/change/run.rs#L307)也会拦住对 main 的直接写入。要让主线向前走，得发布。

还有一个看似能推翻这段解释的输出。执行 `layerfs branch get book/api main --detail --json`，你可能真会找到一个 `11` 开头的 Branch ID。

[main_item_with](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-store-service/src/history/listing.rs#L155) 揭示了拼装过程。Init 可以留下同名的内部 Branch 记录。列详情时，代码可以借那条记录填 `id`，却从 stack 的最新 Layer 填 `commit` 和 `base`。因此公开语义里的 **main 是 Layer 主线**。同名记录存在与否都不改变前面那次提前返回。

## 两次提交的内容一样，ID 也一样吗

假设写一份审计日志，团队要求记录「交付的是哪一次提交」。只记一棵树的 root 就够吗？

翻到 [CommitId::derive](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-history/src/identity.rs#L326)，看传给 BLAKE3 的字段。按调用次序缩写如下，方括号里的整段按条件追加。

```text
layerfs/commit/v3\0
  root, optional(parent), base_layer
  [second-parent tag, NodeId]
  meta tag, optional(branch), via, message length, optional(message)
  optional(merged_from), optional(displaced)
  [attempt tag, attempt] [author tag, caller length, caller]
```

`parent: Option<CommitId>` 给出第一父。C2 的第一父是 C1，第一条 Commit 没有 Commit 父时，还能沿 `base_layer` 回到 L0。显式合并的另一边可能是分支，也可能就是主线，因此 `second_parent` 用范围更宽的 `Option<NodeId>`。

接下来 `via` 区分 Workspace、Files 和 Merge。message 带长度和有无标记。适用的发布尝试还带 16 字节 `attempt`，回包丢失时可据此查找。源码里字段已叫 `caller`，哈希里的标签仍拼作 `author`，否则同一条旧记录重算就会换 ID。

这里有个很便宜的读码方法。假设只改一个字段，沿着 `hasher.update` 找它第一次进入摘要的位置。

| 只改这个 | 对派生的影响 |
| --- | --- |
| 第一父或提交说明 | 直接改变输入，即使 root 相同 |
| Commit 的 time_ms、统计、LWW 决策或 units | 没有直接进入这段派生 |
| 文件 mtime | 若它改变树根，第一项 root 就会跟着变 |

这是在比较两条确实被构造出来的记录。对着干净工作区只换个 message 再提交一次，可以直接得到 `UpToDate`，连第二条记录都没有。

## 两次读 main，拼出一个从未发布过的版本

设一个工具按顺序读取 `limits.txt` 和 `format.txt`。L0 的两份内容为 `(10, v1)`。有人在 L1 把它们一起改成 `(12, v2)`。这次不碰挂载、不看缓存，只用两次独立的 `file read`。

```text
工具       解析 main 得到 L0  →  读 limit 得 10
发布者                         追加 L1
工具                                      解析 main 得到 L1 → 读 format 得 v2
```

每次读取都正确，工具拿到的 `(10, v2)` 却从未一起发布。把发布改成原子操作也修不好这件事，因为上图本来就只有一次完整的发布。

看 [ContextTarget 的默认读取逻辑](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-history/src/catalog/contract.rs#L145)。下面摘出 match 的两臂。

```rust
ContextTarget::Main => NodeId::Layer(stack.head_layer),
ContextTarget::Node(node) => *node,
```

前者每次求当前值。后者已经带着答案。给工具做设计时，我会从第一次读取的长格式结果取出完整 `commit`，后续读取都用 `--at` 指定这一次解析出的节点。可以先把它用在第一课的两个文件上。以下命令供自己推演，前提是 blue 仍保留那次包含两个文件的提交。

```bash
snapshot=$(layerfs file read book/api blue /limits.txt --detail --json |
  python3 -c 'import json,sys; print(json.load(sys.stdin)["commit"])')
layerfs file read book/api blue /result.txt --at "$snapshot"
```

要保证节点仍可读，适用的路径移除规则也没有变化。如果它失去可用性，我希望工具明确失败，免得它退回最新版本，把两代数据拼在一起。[文件读取参数与分页](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/docs/architecture/api/sdk/file.md#fileread) · [读取节点和路径移除记录](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-store-service/src/filesystem/root.rs#L107)

追问往往是「那我要写回去呢？」固定读取版本只解决了输入一致性。假如修复工具按 10 算出 11，而别人已把目标分支改成 12，写回时还需要声明对目标 head 的预期，或接受一次有明确规则的合并。读时固定版本和写时检查前提各保护一半，[第 16 课](/blog/layerfs/publish/)把它们合在一起。

<details>
<summary>报告里留路径、内容根、Commit ID，三选一就够吗？</summary>

要定位一个版本里读的是哪份文件，可记项目、完整节点和路径。要跨改名追同一份文件，还要知道它在分配域里的 serial。要复核程序实际看到的输入，若允许在有未提交修改的目录里跑，单记 Branch head 甚至记 Commit ID 仍然不够。最后一课会用这个缺口检查测试报告。

</details>

## 带着 Git 的经验回来

Git 的 branch 是移动的 ref，通常指向 commit。这里的 Branch 还得表达 `base_layer` 和可空的 `head_commit`。Git commit 引用 tree、父节点和元数据，LayerFS 这棵树还能记录 inode 关系以及导入的依赖和忽略文件。Git tag 可以给既有对象取名字，带注释的 tag 自身也是对象。一个 Layer 还占据主线上的确定位置，有自己的发布来源。即便项目里包含 `.git`，做一次 `git commit` 也只是改了挂载内的一批文件，blue 还要另行提交。

回到那个遍历分支的脚本。用一个未加 scope 的新名字 green 从 L1 fork。尽管列表里的节点和 main 都是 L1，green 有自己的可写分支记录，脚本应该保留它。要跳过的是保留的主线目标。

最后把执行脚本时会遇到的几个名字放到一处。**Home** 保存本机的登记记录、凭据和锁。里面的 **Store** 条目告诉程序怎么连到真正存放对象和历史的 Store，换一个 Home 不会复制远端 PostgreSQL 数据。**Machine** 决定在哪里运行，**Sandbox** 提供运行环境，可以容纳多个挂载。上课用的 `--host` 省去了 Sandbox。**Workspace** 既可以指控制端管理的挂载记录，也可以指程序实际读写的视图。下一课我们站在后者里面，从一次 `open` 往下看。

---

[← 第 01 课](/blog/layerfs/tour/)　·　[全部课程](/blog/layerfs/)　·　[第 03 课 →](/blog/layerfs/ports/)
