---
title: "提交成功，为什么还警告我去分支上看结果？"
description: "让同一条分支在构造期间前进两次。逐项代入 force 和 required_head，再追一次发布成功、安装被拒的恢复路径。"
date: 2027-01-01
order: 16
authors: [maokaihe]
tags: [LayerFS, Rust, "fully AI"]
---

<link rel="stylesheet" href="/static/layerfs/reading.css">
<script type="module" src="/static/layerfs/course.js"></script>

[全部课程](/blog/layerfs/)　/　第 16 课，共 20 课

同事把提交结果贴了过来。里面有新 Commit ID，还有一行 [warning](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/control/crates/layerfs-workspace/src/machine/values.rs#L203)。

> The Workspace kept its previous base and local edits. Check the Branch for the current view.

他从 blue 读到了别人的新文件，在自己的挂载里却找不到。「刚才到底成功没有？再交一遍行吗？」

先把「成功」拆成两件能分别查验的事。共享历史是否接受了本次修改？本地有没有把合并后的树换成新的基底？这两件事发生在不同的地方。让另一个线程恰好在中间做一次 LOOKUP，就有机会拿到上面这条警告。

## 三个改动，两次合并

Alice 从 H0 挂载，在 `limits.txt` 里把 10 改成 12，捕获并构造出候选树 O。构造期间 Bob 提交了一份说明，blue 走到 H1。Alice 正在比较三棵树时，Chao 又提交了一个互不冲突的文件，blue 走到 H2。为便于推演，先假设这三处都能干净合并。

```text
Store      H0 ──── H1 ──────────── H2 ─────── H3
                    ╲              ╲          ↑
Commit     O ────── 合并得 M1 ───── 补合并 M2 ──┘
Workspace  封存 G ─────── 新写入 G+1 ───────── 安装
```

上面一行记的是共享历史节点，中间一行记的是候选树，最下面记的是 Alice 的私有工作区。这里的 Publish 推进 blue，Install 换掉 Alice 的基底。至于 main，整张图走完它也可以原地不动。

在 [commit_admitted](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-store-service/src/workspace/commit/run.rs#L185) 里找 `refuse_markers`、`require_head`，再往后读合并部分。下面接近伪代码，`root(H)` 表示从历史节点取树根。

```text
第一次     M1 = merge(base=root(H0), ours=O,  theirs=root(H1))
第二次     M2 = merge(base=root(H1), ours=M1, theirs=root(H2))
```

第二次的 base 变成了 H1。把 Bob 的说明放到两条式子里看。M1 和 H2 都已经包含它，这一步只需要判断 H1 以后新到的变化。如果此时 Chao 恰好是在 Bob 的说明上继续改，拿 H0 比较会把双方已有的那份说明当成两次从无到有的新增，凭空制造冲突的机会。

## 为什么不先拿到锁再合一次

如果锁住发布通道再从 H0 开始，Alice 正在处理几 GiB 数据时，Bob 连提交一页说明都可能在排队。于是构造、第一轮合并、Save 的大批工作、逻辑统计、准备绑定提示与校验尽量在 lane 外做。

进发布临界区后再确认。如果 head 仍是 H1，直接用 M1。如果变成 H2，才做第二轮。[merge.rs](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-store-service/src/workspace/commit/merge.rs) 给这一步设了界限。常规预算按后到的变化 serial 算，最多 1024 个，仅内联的 mode 或时间变化等情况可以放宽。文本逐行合并在 lane 内限 1 MiB，外面允许更大。让后来的大文本竞争返回 Busy，能避免把整条队伍拖进昂贵的比较。

这张图也有[快捷路径](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-store-service/src/workspace/commit/fused.rs)。适用时把 Save 尾批、绑定提示和历史提交放进同一写事务，在事务里断言绑定的 head，少读一次远端状态。构造出的对象集合要足够覆盖验证需要，因为尾批还没单独发布。若这次竞争失败，只有能确定事务没写入的情形，才可以继续走处理竞争的分支。结果未知不能这样处理。

如果「读 head 的时候已经加过锁」仍然让你有点犹豫，去[选读篇的时间表](/blog/layerfs-workspace/#interleave)选 ②，再临时去掉版本检查。观察 Bob 写的 `us` 在哪一行消失。小程序把重查失败直接交还给调用者，拿它和这里的第二轮合并比较，就能看出多做这一步换回了什么。

## force 究竟放松了哪项检查

这次把 Chao 的提交推迟到 Alice 临近写历史时。在 [commit_branch](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-persistence/src/history/graph/commit.rs#L123) 里找下面三段。用第 2 课读过的 `map_or` 先把当前分支表示成一个可比较的节点。

```rust
let moved =
    branch.base_layer != request.expected_base || branch.head_commit != request.expected_head;
let answered = branch
    .head_commit
    .map_or(NodeId::Layer(branch.base_layer), NodeId::Commit);
let refused = (moved && (!request.force || branch.base_layer != request.expected_base))
    || request
        .required_head
        .is_some_and(|required| required != answered);
```

读布尔式时，把 `force` 设成 true，亲手消去 `!request.force`。还剩两种能拒绝的原因，base Layer 变了，或者明确要求的 `required_head` 和 `answered` 对不上。整个右半段一点没被消掉。

| Alice 的要求 | 当读到 H1 | 临近发布又到 H2 |
| --- | --- | --- |
| 普通提交，无钉住的 head | 尝试合并 H1 | 在限制内补合并，否则拒绝 |
| 显式 `--expected H0` | 直接 HeadMoved | 无需走到这里 |
| 显式 `--expected H1` | 当前匹配，还要照常处理本地改动 | 事务内前提不再匹配，拒绝 |
| force，未指定 expected | 跳过合并，钉住亲眼读到的 H1 | `required_head=H1`，拒绝覆盖没见过的 H2 |

表里 `HeadMoved` 是内部判断。拿 `--expected` 去调用 [workspace.commit](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/docs/architecture/api/sdk/workspace.md#L519)，约定的 head 不匹配，对外是 `Conflict`。这次不需要先做文本合并，也就不必去文件里找冲突块。`Conflict` 的原因还要看相应的详情。

如果 Alice 强制提交时看到了 H1，之后无人再抢先，base Layer 没变，候选又确实不同，那么新记录可以仍以绑定时的 H0 为 parent，把被顶掉的 H1 记入 `displaced`。这就是「允许覆盖已经见到的版本」具体留下的痕迹。

[commit_required_head.rs](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-persistence/tests/history/commit_required_head.rs#L93) 把条件压得更小。请求要求 `Some(NodeId::Layer(genesis))`，有人抢先创建了第一条 Commit。分别代入两种 force，右半段都成立。都要报 `HeadMoved`，`actual_head` 给出抢先者，分支保留抢先者的提交。

事务还核对项目、scope、profile、预期根。候选等于当前有效根可以返回 `UpToDate`。若确实产生新记录，最后的 `ADVANCE_BRANCH` 仍只接受本事务读到的那一行，影响 0 行就不能算成功。这里的 CAS 是 compare-and-swap，比较后有条件地替换。[第 6 课](/blog/layerfs/objects/) 同样三个字母指的是内容寻址存储。

## 历史决定好了，为什么还不能直接换根

若只装回自己捕获的 G，等 `base_readers == 0`，工作区把结果设成新基底，`installed` 前进到 G。后写的 G+1 仍在上面。等待中的安装会让新来借基底的读者让路。

换成合并，事情变了。让 Bob 的修改从写说明换成截短文件。Alice 的捕获结果有 8 字节，她的程序随后在 G+1 按旧长度写了偏移 6。合并却要把基底换成一个只有 4 字节的文件。

```text
Alice 构造 O      A B C D E F G H
后写 G+1          · · · · · · Z ·     依赖旧长度和继承上限
拟安装的合并根    A B C D
```

直接叠上去，到底要不要把文件重新扩回 8？若扩展，后半段从哪继承？G+1 的行存着在旧视图上算出的绝对长度和继承边界，合并文本本身再干净，也没回答这两个问题。

所以 [live.rs](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-store-service/src/workspace/commit/live.rs) 先列出「合并相对 O 改了哪些 serial」，按这些 serial 查新代有没有对应的 inode 行或变更目录下的名字行。每个 owner job 至多探 512 个，发现重叠可报 `LiveConflict`，对外通常是 Busy，最多列 16 条路径。先在 lane 外预查，最后再拿 `MutationHold` 检查并保护发布到安装的这一段。若在发布前拦住，共享 head 还没被本次操作推进。

### 只插入一次 LOOKUP，就能把拒绝推迟到发布以后

启用内核 writeback 时，还得问内核是否仍引用合并改过的普通文件。即使程序没有新的写操作，内核也可能持有旧大小和旧页。关键在于 `MutationHold` 挡住了修改，**第一次 LOOKUP 仍可能通过**。

```text
最后一次受保护检查    文件没有内核引用
另一个线程 LOOKUP    内核现在可能缓存旧大小
发布历史             blue 已到 H3
准备安装             在交换根的同一个 owner job 内再查引用，拒绝
```

这里能确定的是已发布的 H3 还在，本地没有把根换过去。若只搜 [LiveConflict 到 Busy 的映射](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-daemon/src/workspace/failure.rs#L223)，很容易预测错调用者会收到什么。还得往外走一层，看 daemon 是否把这份内部失败当作已经完成的提交来答复。

<div id="receipts"></div>

## 一张回执里，谁有资格说「已经发布」

把[回执的构造](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-store-service/src/workspace/commit/outcome.rs)与 [settle_failure](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-store-service/src/workspace/commit/settle.rs) 放在一起读。代码保留 phase、intent、capture、saved、published、释放与本地收尾状态。Custody 记录还有哪些资源由这次操作保管，结果明确后显式先释放 CapturedReader，再释放 OperationOwner。Rust 可以在 Drop 时归还内存，它没法替远端数据库断定是否提交。

| 已掌握的证据 | 本地可以做什么 |
| --- | --- |
| 明确未发布，本地安全 | `resolve_failed` 安排 FOLD，把 G 的贡献折回 G+1 下方，保留后写。处理完相应资源才回到 Idle |
| 已发布，且 writeback 安装确定在改变本地视图前拒绝 | 特定的安全折回路径保住旧本地根，另记 `merge_base = Some(ours)`。下轮把已经发布的候选作为比较基准，只让后写算新工作 |
| 发布未知、释放不确定或本地不安全 | 保留失败证据，不能自动重发或重复安装。会话可能被隔离，工作区可能进入 Broken |

现在打开 [dispatch 的这条 match 分支](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-daemon/src/workspace/route/dispatch.rs#L377)。把四个条件依次翻译一遍。

```rust
failed.locally_settled
    && !unreleased
    && update.is_ok()
    && failed.published.is_some()
```

本地有了明确的收尾结果，该归还的都归还了，控制状态更新成功，手上还有这次历史发布的结果。四项同时成立，daemon 会取出已经存在的 outcome，回 `Reply::Committed { folded: true, … }`。再由控制层补上开头那条 `warning`。**提交有结果，本地仍保留原基底和编辑。** 若收尾或释放也失败，不能借用这条成功分支。调用者要查失败详情中的 `detail.published` 和工作区状态，工作区可能已进入 Broken。

### 为什么要额外记一个 ours

设 O 比 H0 多一个 `note`。H3 已经接纳这次新增，但 Alice 收到了警告，本地依旧看得见 `note`。后来 Bob 在 H4 把它删了。Alice 只改了 `todo`，再提交时，该让 `note` 回来吗？

| 下一次比较 note | 比较基准 | Alice 现在看到的 | H4 | 得出的解释 |
| --- | --- | --- | --- | --- |
| 错用 H0 | 无 | 有 | 无 | 以为 Alice 又新增了它 |
| 记住 O | 有 | 有 | 无 | Alice 没再碰它，Bob 删除了它 |

第二行才保住 Bob 的决定。`merge_base = Some(ours)` 保留的是本次已经算入历史的那份本地贡献。H3 里还可能有 Alice 这份挂载从未安装的其他人改动。若把 H3 冒充她亲眼见过的本地版本，又可能把那些没见过的文件误判为她删除的。

若是**明确的内容冲突**，还有一条留给人的路径。共享 head 不动。能安全安装时，带 marker 的合并结果进本地基底，历史绑定记住已经比较的 head，`PendingMerge` 保存待处理信息。下一次提交检查冲突路径和曾被标记的文件，包括改名或其他硬链接，完整标记块仍在就拒绝。[下一课](/blog/layerfs/merge/)拆这个判断。

## 删掉最后一份回包，现在还知道什么

先做一个容易答错的判断题。普通路径里，`Save::finish` 报告一次不确定的存储错误。这就说明 blue 可能已经被这次调用推进了吗？

看[失败阶段的定义](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/docs/architecture/engine/commit/README.md#L169)。普通路径还没走到 `commit_branch`，即使不知道最后一包对象到底落没落库，也知道本次没改历史。排除另有本地不确定性，走明确未发布的收尾，答 `Failed`。若故障发生在包含 `commit_branch` 的事务提交之后、确认到达之前，才不能从调用端推断这次发布有没有发生。把日志里「unknown」后面的宾语补全，非常管用。

### 让下次故障有东西可查

沿用第一课隔离环境里的项目名，假设 `host:blue` 还挂着，确实准备提交它当前的全部更改。下面会真实推进分支。先把 [attempt](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/docs/architecture/api/sdk/workspace.md#L505) 写到工作区之外，记下路径。若只想做纸上推演，读完这两段命令就够了。

```bash
receipt=$(mktemp) || exit 1
python3 -c 'import secrets; print(secrets.token_hex(16))' > "$receipt" || exit 1
printf 'attempt file %s\n' "$receipt"
attempt=$(cat "$receipt")
layerfs workspace commit host:blue --attempt "$attempt" --detail --json
```

假设最后这条命令的回复丢了。用原来留存的文件查，换了终端就把 `receipt` 设成刚才打印的路径。不要重新执行生成步骤。

```bash
layerfs commit get book/api --attempt "$(cat "$receipt")" --json
layerfs workspace status host:blue --detail --json
```

查到匹配的 Commit，即使 blue 后来又前进过，也能定位这一次。**查不到仍然没有结论**。操作可能尚未结束，也可能没有生成新 Commit。attempt 是一次调用的查询凭据，每次新调用都要用新值。它没有赋予调用者反复发送同一次请求的权利。

回到开头，把给同事的回复压缩成三句话。

> 你拿到的是带警告的提交结果，这次发布已有回执。先按返回的 Commit ID 看历史，再单独核对挂载里的后续修改。不要为了让挂载看起来一样就重复提交，更不要带着未保存的后写直接卸载。

现在把开头的回执换成发布前明确的 `LiveConflict`。这次常见答复是 `Busy`，先让重叠写入停下来，等收尾后可以重新提交。再换成 `Unknown`，前两种回复都不能照搬，要回到刚才的查证步骤。

---

[← 第 15 课](/blog/layerfs/capture/)　·　[全部课程](/blog/layerfs/)　·　[第 17 课 →](/blog/layerfs/merge/)
