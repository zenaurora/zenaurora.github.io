---
title: "两个人改了不同行，删掉中间一行就冲突了？"
description: "手算 merge3 的公共边界，再把文件放大到 LCS 预算之外。看看移动、.lww、merge units 和两种合并入口怎样改变结果。"
date: 2027-01-01
order: 17
authors: [maokaihe]
tags: [LayerFS, Rust, "fully AI"]
---

<link rel="stylesheet" href="/static/layerfs/reading.css">
<script type="module" src="/static/layerfs/course.js"></script>

[全部课程](/blog/layerfs/)　/　第 17 课，共 20 课

Alice 只改限额，Bob 只改重试次数。假设三列都是 UTF-8 文本，行尾都有换行，没有命中覆盖规则，也没有文件移动。把光标放在中间那一行，先不要管两个人究竟改成了几。

| 原版 base | Alice 的 ours | Bob 的 theirs |
| --- | --- | --- |
| limit=10 | limit=12 | limit=10 |
| region=cn | region=cn | region=cn |
| retry=1 | retry=1 | retry=3 |

LayerFS 会合成 `limit=12`、`region=cn`、`retry=3`。现在做一次看起来和两处改动都无关的调整。假设项目一开始就没配 region，**把三列中间那一行一起拿掉**。两个人仍然各改一行，仍然没碰对方改的那一行。

<details>
<summary>现在合并后的两行是什么？</summary>

这一次留下一个冲突块。用短标签表示如下。

```text
<<<<<<< ours
limit=12
retry=1
=======
limit=10
retry=3
>>>>>>> theirs
```

</details>

为什么一行没人动过的配置会决定另外两行的命运？

## 在 base 上打两排勾

[merge3](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-content/src/merge/decide/text.rs#L43) 先分别拿 base 和两侧做行匹配。看这句，两个调用的第一个参数都是 `&b`。

```rust
let (mo, mt) = (match_lines_compact(&b, &o), match_lines_compact(&b, &t));
```

把原版的每行摆在上方。能在相应一侧保序匹配到，就在下面打勾。

```text
base          limit=10    region=cn    retry=1
跟 ours 匹配      ·             ✓           ✓
跟 theirs 匹配    ✓             ✓           ·
                                ↑
                      同一行有两个勾
```

`chunks` 往前走，只有同一条 base 行在两边都匹配，才用它切开问题。region 前面的那段，theirs 等于 base，就采用 ours。region 后面正好相反。如果同一段两侧改成完全相同的内容，也可以直接收下。

删掉中间一列勾之后，没有一条原始行同时被两边保留。剩下两行合成同一个待决定的片段。两边都改过，彼此也不同，于是得到刚才的冲突。

现在能预测一个更隐蔽的变化。保留三行，让 Alice 和 Bob **同时**把 `region=cn` 改成 `region=us`，其余两处各自照旧。两个人明明就 region 达成了一致，仍然可能冲突。新 region 没法给原版的那一行打上两个勾。只要找不到其他公共边界，整个片段依然不同。

代码还会拿同一组匹配结果跑两次 `chunks`。第一次让 `Measure` 统计字节和行数，第二次把结果写入预先分好容量的 String。规则只写一份，输出对象却可以换。读 Rust 泛型时，看看 `W: Write` 在两个调用点分别是谁，往往比先读完全部 trait 更快。

## 如果文件有三千行，怎样打这些勾

最长公共子序列（LCS）要找的是两边都按原顺序出现的行，允许跳过中间行。`[A,B,C]` 和 `[A,X,C]` 可以保留 A、C。设 `L[i,j]` 表示两份前缀的最长公共长度。末行相等就取左上加一，否则取上格和左格中的较大值。算出最后一格，再沿相应选择往回走，就能恢复一组匹配。

```text
           空    A    X    C
     空     0    0    0    0
     A      0    1    1    1
     B      0    1    1    1
     C      0    1    1    2
```

表要 `(m+1) × (n+1)` 格。[compare/text.rs](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-content/src/compare/text.rs#L29) 给它 1048576 格预算。1023 行对 1023 行刚好装满，1024 对 1024 就差一点。可三千行对三千行也可能很好处理。

先去掉两边相同的开头和末尾。假设头 1500 行、尾 1400 行相同，各只剩 100 行，10201 格就够。如果中间仍大，找两边都只出现一次、顺序相容的公共行作 anchor，再把预算花在锚点间的缺口。满屏重复的右括号和空行当不了这种锚。

仍然超预算的双边缺口会保守地记成一段删除和一段新增，后面的缺口仍有机会精确匹配。纯插入或纯删除不用二维表。`match_lines_with_exactness` 还可以告诉调用者是否降级。代价是 blame 可能把本可认出的旧行归进新版，冲突区间也可能变粗。

[large_text.rs](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-content/tests/compare/large_text.rs#L69) 里有一对很好的对照。2000 行里，ours 改 200 和 1300 两处，theirs 只改 600。首尾裁完，ours 侧仍有 1101 行，整表超限，借公共行仍能保住三处修改。只把 theirs 的改动从 600 挪到 1300，并让替换值与 ours 不同，这回出现一个很小的冲突块。超预算和整份文件冲突之间没有必然关系。

还有独立于格数的字节门槛。当前发布 lane 外逐行合并上限为 8 MiB，超过 1 MiB 的一侧还有 262145 行限制，lane 内则限 1 MiB。含 NUL 或不合法 UTF-8 的数据不能直接当作这里的文本处理。

## 倒退一步，为什么轮到这份文件做行比较

前面的例子给了我们三份刚好对齐的文本。真正的输入却是三棵树。

[页级 diff](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-content/src/compare/pages.rs) 先对有序树做比较。子页 ID 相同可以跳过整页，覆盖范围错开就按键推进，差异部分才继续下降。文件根不同，还要用 [same_file_bytes](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-content/src/compare/bytes.rs) 处理第 8 课的等价切片。字节相同的两侧仍可能有权限、时间和目录绑定差异。

假设 `src` 的 serial 为 19，里面的配置是 42。Alice 把目录改名为 `lib`，Bob 只编辑 42。按完整路径看，一边像删旧文件又加新文件，另一边像修改了已经被删的路径。按 [serial 遍历](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-content/src/merge/serial/walk.rs)，目录 19 可以采用新名字，42 可以采用新内容，最后两份工作都出现在 `lib` 下面。若同一目录被移去两个不同地方，或两个对象都抢同一个名字，仍有位置和类型问题。把 `mv` 换成复制再删除也可能换掉身份。

## 有些文件甚至不适合逐个选

先判断两边是否相同，或是否有一边等于 base。能直接选择就不用进冲突规则。确实双改时，可以查 [/.lww](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-content/src/merge/rule/lww.rs)。假设只有生成缓存适合择新，清单仍要仔细处理。

```text
cache/**
!cache/manifest.json
```

`*` 限一个名字，`**` 可以跨目录，最后匹配生效，`!` 取消此前匹配。因此 `cache/a/data` 和 `cache/manifest.json` 会走不同路径。命中时按 mtime 取更新一侧，平局选 ours。拷贝保留时间戳、两台机器时钟有偏差，都会让判定和人的意图偏离。

谁有权决定这一次采用哪份规则？显式 `branch.merge` 读目标侧 ours 的规则。工作区 merge-on-commit 读共享 Branch head，也就是 theirs 的规则。不能靠在自己的工作区临时改一行规则就决定这次共享冲突。

再考虑一个容易出错的发布方案。构建会成套生成 `index.bin` 和 `index.meta`。两边各生成一套，时间如下，仅供推演。

| 文件 | 方案 A | 方案 B | 逐文件择新 |
| --- | --- | --- | --- |
| index.bin | 10:04 | 10:03 | A |
| index.meta | 10:02 | 10:05 | B |

现在拿的是 A 的索引和 B 的描述。若调用者知道二者必须配对，可以在显式合并中用 [merge units](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-content/src/merge/rule/units.rs#L214) 把路径分组。重叠时先列的组优先。两侧都改了同组，按组的变更时间选一整侧，平局取 ours。输的一侧在这一组对应范围恢复到 base，再走普通合并。这样保住了配套关系，也可能舍弃原本可以单独留下的修改。

## 把第一张表交给值班工程师

回到开头保留 `region=cn` 那一版。Alice 和 Bob 各自都跑过自己的检查。三行文本合得干干净净，为什么值班工程师仍有理由拒绝上线？

现在补给你一条业务规则。假设 `limit` 是并发任务数，`retry` 是每个任务可追加的尝试次数。为了方便计算，今天团队只给**额外重试次数**设预算，要求 `limit × retry ≤ 30`。第一次执行不计入这份预算。

| 谁看到的配置 | limit | retry | 最多额外重试 | 是否合格 |
| --- | ---: | ---: | ---: | --- |
| base | 10 | 1 | 10 | 是 |
| Alice 单独修改 | 12 | 1 | 12 | 是 |
| Bob 单独修改 | 10 | 3 | 30 | 是 |
| 逐行合并的结果 | 12 | 3 | 36 | 否 |

把 `region=cn` 这一行删掉，反而可能碰到文本冲突。业务风险丝毫没变。靠人为把相关行挪在一起制造冲突，是把业务检查托付给排版。

**要不要把整个配置放进 `.lww`？** 在这四行数字里，选任意一边刚好都能过检查。代价是悄悄撤回了另一人的意图。若需求是同时把并发提到 12，又尽量满足 Bob 的重试需求，业务方或许更愿意选 `12 × 2 = 24`。两份输入里都没有这个答案。

**拆成两个文件，再给它们配 merge unit 呢？** 一起选择能避免拼出混搭版本。它依然只能按规则选择，无法从文件时间推导出 30 的预算。哪怕两边之一已经改坏了，整组选择也可以完整地选中坏版本。

我会把这条规则写成针对**合并后候选树**的检查，保存被检查的根、规则版本和结论。发版前若因竞争又补了一次合并，重新核对输入。除非能证明检查依赖的内容没有变化，否则原来的通过记录只能说明前一份候选合格。[最后一课](/blog/layerfs/review/)那份 `ok` 恰好缺这类证据。

## 冲突块到底放在哪儿

回到最初的两行文件。谁有一个还能继续编辑的目录，决定了冲突发生后能怎么处理。

[branch.merge](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/docs/architecture/api/sdk/branch.md#L182) 操作两份已保存的历史。可以推进目标，也可以用 `--into NEW` 另建结果。遇到冲突就拒绝，原分支保持原样，也不留下一个半成品新目标。

[Workspace Commit](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-store-service/src/workspace/commit/merge.rs#L132) 还有一个人可以接手的本地视图。安全时把合并结果装在这里，保留标记供处理，共享 head 不推进。二进制、类型和删除冲突要同时看结构化报告，有些没有文本标记。

[MarkerBlock](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/core/crates/layerfs-content/src/merge/decide/text.rs#L260) 按次序识别行首的 `<<<<<<< `、独占一行的 `=======` 和行首的 `>>>>>>> `。开头和结尾那串符号后有一个空格，行末可去掉 CR，因而兼容 CRLF。待处理范围里还存在完整块，下一次 Commit 会拦下。改名前后和硬链接的情况也要追踪。

如果是你来解开头的冲突，有一个文本算法替你做不了的决定。`limit=12` 与 `retry=3` 各自在原配置上跑通过，组合起来是否超出系统预算？哪怕把 region 那一行放回去，令合并自动通过，这个问题也原封不动。

---

[← 第 16 课](/blog/layerfs/publish/)　·　[全部课程](/blog/layerfs/)　·　[第 18 课 →](/blog/layerfs/branches/)
