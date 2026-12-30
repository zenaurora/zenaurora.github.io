---
title: "INTELLECT-4 压缩上下文后，Python 变量还在吗？"
description: "从三行乱序日志出发，跟着一次修复走过 Python 内核、工具调用和训练样本。用官方渲染器数一遍 token，再复算报告里的 14 项成绩。"
date: 2026-12-31
seriesIndex: true
authors:
  - maokaihe
tags:
  - LLM
  - Agent
  - Reinforcement Learning
  - fully AI
---

<link rel="stylesheet" href="/static/intellect-4/reading.css">

假设我们要修一段统计失败请求的程序。日志里每一行依次写着请求名、尝试编号和结果。一次请求可以重试，**以编号最大的那次为准**。日志从几台机器汇过来，行的顺序靠不住。

```text
r7 2 OK
r7 1 ERR
r8 1 ERR
```

`r7` 第一次失败，第二次成功。最后失败的只有 `r8`。程序却报了 2。

编程助手已经用 `readlines()` 把整份日志读进 Python 变量 `rows`。刚找到这三行，模型的上下文窗口就快满了。它写下一句交接说明。

> 原始日志还在 `rows` 里。先看 `rows[:3]`，注意 r7 的两次尝试。

下一轮模型读到这句话，发起一次工具调用。

```python
print("".join(rows[:3]), end="")
```

会打印出三行，还是报 `NameError`？

在 [INTELLECT-4 技术报告](https://www.primeintellect.ai/papers/intellect-4.pdf#page=15)描述的 `nano-rlm` 里，只经历一次正常的上下文压缩，能打印出来。换一个条件，交接说明一字不改，重启 Python 内核再试，这个变量就没了。

我读这份报告时，最感兴趣的正是这两次运行的差别。**模型忘了刚才读过的内容，程序还记得。程序丢了变量，模型却可能还记得变量名。** 要训练一个能连续工作几个小时的助手，得教它分清手边还剩什么，必要时再去取。

这篇用同一个日志错误走一遍。日志和对话是我构造的，分词和消息拼接用公开代码实跑。接下来两篇分别追踪[写到一半换了模型权重](/blog/intellect-4/systems/)和[训练时为什么要找回没抽中的 token](/blog/intellect-4/replay/)。

想对照报告读，可以打开[完整中译和附录选读](/blog/intellect-4/report/)。跟这三行日志关系最密切的是[第 3.1.3 节里的持久内核](/blog/intellect-4/report/#report-313智能体运行框架)和[附录 G.4 里的交接规则](/blog/intellect-4/report/#report-g4上下文压缩)。

## 三行日志到底放在哪儿

模型写出上面的代码，谁去执行？在模型外面有个程序，负责把代码交给 IPython，拿到输出，再把输出放进下一次模型请求。这个程序常叫 **harness**。同一个模型接不同的 harness，能做的事就会变。

<div data-i4="state" role="group" aria-label="切换压缩、重启和子任务，观察三处状态"></div>
<script type="module" src="/static/intellect-4/experiments.js"></script>

依次点「压缩上下文」和「再重启内核」。图里假定原文件一直在磁盘上，重启后没有重新读文件。可以沿三个方向查。

- **这回模型读到了什么？** 每个 Agent 有自己的引擎，负责组装请求、记录对话、处理重试和压缩。新窗口从系统提示和交接摘要开始。旧消息仍有日志可查，模型可以写代码调用 `rlm.history()`，并不会自动读到全部旧消息。
- **这行代码在哪儿跑？** 每个 Agent 有一个持久的 IPython 内核。变量、导入的包、定义过的函数，都能跨轮次复用。子 Agent 和父 Agent 共用工作区，各有各的内核。把文件名交给子 Agent 有用，光把变量名交给它就不够了。
- **谁还在等测试跑完？** 外面的 supervisor 管后台任务、收件箱、子 Agent 和模型调用的排队。内核重启，已经交给它的后台任务仍可继续。它会发来有新事件的通知，模型再决定读哪段结果。[图 12 和附录 G](https://www.primeintellect.ai/papers/intellect-4.pdf#page=16)

这个分工还能解释一个奇怪的接口。训练用的 `nano-rlm` 只给模型直接暴露两个工具，`ipython` 和 `wait`。每一步最多调其中一个。可一段 Python 里就能遍历文件、跑十个测试、只留下失败的三条。发起子 Agent 也可以写成一次函数调用。论文称它为递归语言模型（RLM），一个 Agent 在程序里又能请另一个 Agent 做一部分工作。

从领题到交卷，完整跑一遍叫一次 **rollout**。同一次尝试里，根 Agent、子 Agent 和写摘要的请求共用四个模型调用名额。跑测试、睡眠等事件时不占名额。四个名额限制的是同时向模型要回答的数量，不能据此断定最多只能创建四个子 Agent。[附录 G.3](https://www.primeintellect.ai/papers/intellect-4.pdf#page=43)

## 少给模型看一千行，能省下什么

先把日志放大。上面三行原样保留，再追加一千个一次成功的请求。这里 `rows` 是带换行符的字符串列表。

```python
rows = ["r7 2 OK\n", "r7 1 ERR\n", "r8 1 ERR\n"]
rows += [f"r{i} 1 OK\n" for i in range(1000, 2000)]
```

我手写了四条消息。用户问最终失败数，助手调 `show(rows)`，工具送回文本，助手答 `1`。这里用 `show` 代指展示日志的函数。两次渲染只换工具送回的那条消息。一次返回整份文件，一次仅返回前三行。先猜一下，**多出来的部分里，有多少个 token 要求助手学着把它们写出来？**

| 用官方渲染器实测 | 整份文件 | 前三行 |
| --- | ---: | ---: |
| 工具正文的字节数 | 11,026 | 26 |
| 工具正文的 token 数 | 7,018 | 18 |
| 四条消息合起来的 token 数 | 7,083 | 83 |
| 渲染器标为助手生成的 token 数 | 26 | 26 |

恰好少了 7,000 个。后加的每一行都长得像 `r1000 1 OK`，连换行在内刚好占 7 个 token。其他日志得重新数。

表里最后一行没变。训练模型模仿这段对话时，工具输出给后面的答案提供条件，输出本身由工具负责。模型需要学会写出调用和答案。那 7,000 个位置虽然不用逐个交预测答案，仍要进入前向计算，后面的回答也可以依赖它们。

这里故意让两次答复都写成 `1`，方便隔离消息长度的影响。我没有让模型猜答案。**凭前三行不能推出整个文件只失败了一次。** 只要把最后一行的 `OK` 换成 `ERR`，前三行完全相同，答案就得改成 2。

所以我希望助手把这三行拿来定位问题，再让 Python 在整份数据上算一次。模型只需要看几行反例和最后的统计结果。

<details>
<summary>在本机复核这四条消息，约需 10 MB 的分词器文件</summary>

下载 <a href="/static/intellect-4/render.py" download="render.py">render.py</a>，在同一目录运行。用的是 Python 3.12、[固定版本的 renderer](https://github.com/PrimeIntellect-ai/renderers/blob/87efbcee7e47da1d08b2e053620f3c70b4593bfd/renderers/intellect4.py#L201-L245) 和 [INTELLECT-4 分词器](https://huggingface.co/PrimeIntellect/INTELLECT-4/tree/77108025f8f549cb7a31a0d344ad4ce10ad46812)。脚本只渲染手写消息，不用下载模型权重。下面用 uv 创建临时环境。

```bash
curl -fL https://huggingface.co/PrimeIntellect/INTELLECT-4/resolve/77108025f8f549cb7a31a0d344ad4ce10ad46812/tokenizer.json -o tokenizer.json
uv run --no-project --python 3.12 --with tokenizers==0.22.2 \
  --with 'renderers @ git+https://github.com/PrimeIntellect-ai/renderers@87efbcee7e47da1d08b2e053620f3c70b4593bfd' \
  python render.py tokenizer.json
```

脚本用一个单线程适配器把 `split_special_tokens` 传给分词器。`sampled_mask` 标明哪些位置来自助手，数据清洗还可以另外屏蔽其中的某几轮。这里沿用了渲染器默认的系统字段，没另加系统提示、工具定义和其他历史，数字只适用于这四条消息。

</details>

### 两段长得一样的文字，为什么一个占 1 格，一个占 5 格

助手调完工具，要把控制权交回去。INTELLECT-4 用一个特殊 token `<｜return｜>` 表示这件事。假设我们排查的恰好是聊天程序，日志里也印出了 `<｜return｜>`，会提前结束这轮吗？

我把工具返回值换成这串字，跑了第三次。两边用的都是全角竖线。

```text
交还控制权    [128016]
工具里的文字  [30, 28217, 3916, 28217, 32]
```

[附录 B 的表 8](https://www.primeintellect.ai/papers/intellect-4.pdf#page=35)列了 17 个专用标记。渲染器自己写结构时直接放入对应的 ID，处理工具正文时则把标记拆作普通文本。交给模型之前，两者就分开了。这能防止日志里的同形文字在编码时变成控制标记。模型读了日志里的一句话会不会照着做，得另外测。

还有一个很有用的检查。前两条消息共 49 个 token，最后一个是 128016。接上工具结果后，原来的 49 个 ID 应该原封不动地在最前面。

```python
before = renderer.render(turns[:2]).token_ids
after = renderer.render(turns).token_ids
assert after[:len(before)] == before
```

普通的多轮调用只往末尾加东西，推理服务就有机会复用前面的计算，训练器也能把各轮串成一条序列。压缩上下文或分出子 Agent 时，下一轮要读的前文变了，这才需要另起一条分支。[报告图 8](https://www.primeintellect.ai/papers/intellect-4.pdf#page=10)把记录这些分支的程序放在了沙箱外面。

## 交接说明怎么学

先看一个会被我打回去的摘要。

> 已经定位到 r7，修改后跑测试。

看起来没错。可下一轮得重新找文件，重新判断 `r7` 有什么特别。更有用的摘要可能只有这么长。

> `rows` 来自 `requests.log`。`r7` 的第 2 次成功排在第 1 次失败前。`failed` 目前按文件顺序覆盖。先补一个交换两行顺序的测试，再按整数编号取最大值。

这几句话恰好跨在两个训练样本的接缝上。沿着时间读一遍。

| 上一个窗口 | 下一个窗口 |
| --- | --- |
| 读需求、查日志、看见两行反序 | 读系统提示和刚才的摘要 |
| 助手**生成**交接说明 | 助手**根据**交接说明写测试 |
| 摘要是这一段要学着写的内容 | 摘要成了下一段的已知条件 |

[监督微调数据](https://www.primeintellect.ai/papers/intellect-4.pdf#page=18)按上下文分支拆分。假如只保留第二段，模型可以学会拿到好摘要以后怎么办，第一段里怎么写出好摘要的示范却丢了。

到了强化学习，写摘要本身也可能让整次尝试失败。训练时只给一次机会。摘要要正常结束，只有文本，不能夹带工具调用。违反格式就跳过任务判分，给固定奖励 $-1$，失败的摘要仍然参加训练。格式正确却忘了写文件名，过得了这关，后面能否修好还得看任务结果。[第 17 页](https://www.primeintellect.ai/papers/intellect-4.pdf#page=17)和[附录 G.4](https://www.primeintellect.ai/papers/intellect-4.pdf#page=44)分别讲了这两步。

<details>
<summary>模型有 1M 窗口，为什么还要压缩？</summary>

[模型](https://www.primeintellect.ai/papers/intellect-4.pdf#page=3)支持 1M 上下文。[RL 训练](https://www.primeintellect.ai/papers/intellect-4.pdf#page=8)把序列打包到 256k。另有一个跨 Agent、跨压缩的预算，整次 rollout 至多用 1,000 万个新 token，包括生成和未命中的输入。三个数分别约束单次上下文、训练装箱和整次任务。

按[附录 G.4](https://www.primeintellect.ai/papers/intellect-4.pdf#page=43)，运行时从服务端读到窗口长度 $W$，给写摘要预留 $B=\min(24{,}576,\lfloor W/2\rfloor)$ 个 token。提示长度超过下面的值就开始压缩，服务端报告溢出也会触发。

$$
\max(W-B-8{,}192,\lfloor W/2\rfloor).
$$

举例取 $W=262{,}144$，门槛是 229,376。余下的 32,768 里，24,576 给摘要及其推理。万一空间仍然不够，先缩掉旧工具输出，再删旧推理，尽量保留工具调用记录，最后才省去中间整段交互。

</details>

## 要教它修程序，先试试判卷程序

把日志按到达顺序写入字典，就是开头报 2 的实现。下面的 `rows` 已经拆成三元组，尝试编号转成了整数。

```python
def last_seen(rows):
    latest = {rid: status for rid, attempt, status in rows}
    return sum(s == "ERR" for s in latest.values())
```

只交换 `r7` 两行的位置，这个实现就能过测试。怎样让它再也蒙混不过去？三行日志一共只有六种排列，干脆全跑一遍。

```python
from itertools import permutations

rows = [("r7", 2, "OK"), ("r7", 1, "ERR"), ("r8", 1, "ERR")]
print([last_seen(p) for p in permutations(rows)])
# [2, 2, 1, 1, 2, 1]
```

改成只允许编号更大的那次覆盖，再跑，六个结果就都是 1 了。

```python
def failed(rows):
    latest = {}
    for rid, attempt, status in rows:
        if rid not in latest or attempt > latest[rid][0]:
            latest[rid] = (attempt, status)
    return sum(status == "ERR" for _, status in latest.values())
```

这套测试还有一个洞。试着把函数体换成 `return 1`。

<details>
<summary>再添两条测试，分别抓住一个不同的错误</summary>

```python
assert failed([("r7", 10, "OK"), ("r7", 2, "ERR")]) == 0
assert failed([("r7", 1, "OK"), ("r7", 2, "ERR")]) == 1
```

第一条挡住恒定返回 1，也提醒我们别按字符串比较 `"10"` 和 `"2"`。第二条能挡住「只要有一次成功就算成功」。这里约定一个请求内的尝试编号互不重复，不讨论同号冲突。

</details>

这就接近了报告里制作软件工程训练题的工作。收一道题之前，要试原仓库、参考补丁、看似合理的错解，还得查测试会不会错杀另一种正确实现。用参考模型跑八次给题目分档。参考模型八次全错的那一部分，作者报告 INTELLECT-4 在强化学习期间能解出约 40%。八次全错只描述参考模型的这八次尝试。[表 4](https://www.primeintellect.ai/papers/intellect-4.pdf#page=20)

实际训练从 DeepSeek-V4-Flash-Base 起步。这个混合专家模型总共 2,840 亿参数，每个 token 激活约 130 亿。Prime Intellect 团队在它上面做了两轮性质不同的训练。

1. **监督微调（SFT）。** 看别人怎样解题。公开权重模型产生的轨迹经筛选后，留下约 526 万条序列。渲染后共 740 亿个 token，其中 355 亿个是预测目标。报告又说 SFT 训练了约 1,360 亿个 token，这两个数不冲突。[表 5](https://www.primeintellect.ai/papers/intellect-4.pdf#page=21)中每步约 3,770 万个位置，乘 3,600 步约为 1,357 亿，算的是训练期间累计处理的位置。
2. **强化学习（RL）。** 让模型自己动手。同一道题做多次，比较谁通过了验证、各花了多少 token。约 2.14 万道任务里有 1.45 万道软件工程题。这个阶段在 456 张 B200 上跑了约 9.5 天，更新 1,130 步，做了超过 500 万次尝试。沙箱崩溃、判卷超时这样的故障不计分。如果一律填 0，机器恰好坏在哪份答卷上，哪份答卷就会被当成错解。[表 3](https://www.primeintellect.ai/papers/intellect-4.pdf#page=19)和[第 3.4 节](https://www.primeintellect.ai/papers/intellect-4.pdf#page=22)

这轮训练到底多解出了几道题？[图 13](https://www.primeintellect.ai/papers/intellect-4.pdf#page=23)在训练途中反复测同一批 113 道 DeepSWE 任务，每题尝试八次。比较第 0 步和最后五个检查点的均值，高推理预算 `max` 下，pass@1 从 38.0% 到 56.6%。更有意思的是，结束时的低预算 `low` 也有 43.6%，超过了起步时的 `max`，平均每次尝试还少用 33% 的 token。这里比的是一次尝试的通过率，不能把八次里最好的一次拿出来算。

到这里可以先去看[一份答卷如何送进训练器](/blog/intellect-4/systems/)。我想先核对一个更容易被忽略的问题。假如真的拿到了训练好的权重，在自己的编程助手里能看到报告里的成绩吗？

## 把权重固定，只换外面的程序

[图 14](https://www.primeintellect.ai/papers/intellect-4.pdf#page=26)拿同一份 INTELLECT-4 权重，在 Terminal-Bench 的一个子集上换了三套 harness。费用按报告给定的统一单价估算，包含命中缓存的输入。

| 同一份权重接到哪里 | 通过率 | 平均每次费用（美元） |
| --- | ---: | ---: |
| Pi | 63.0% | 0.054 |
| Prime Agent | 71.6% | 0.067 |
| Claude Code | 66.7% | 0.192 |

从 Pi 换到 Prime Agent，通过率高了 8.6 个百分点，每次平均多花 0.013 美元。换成从 Claude Code 出发，费用和通过率两个方向都对 Prime Agent 有利。这里换的是整套程序。要把其中多少分归给持久内核，得再做一组只关掉内核持久化的对照。

训练中用到的 `nano-rlm` 是 Prime Agent 的轻量版本，另外也用其他 harness。上表用的是评测时的 Prime Agent。真想自己试，先留意[报告列出的限制](https://www.primeintellect.ai/papers/intellect-4.pdf#page=27)。模型只读文本，截图需要借助工具转成文本。作者在评测时用 `top_p=0.95`，提到设为 1 时偶尔会重复生成。

### 总榜第一，去掉一项评测会怎样

我把[表 6](https://www.primeintellect.ai/papers/intellect-4.pdf#page=24)的 14 项成绩抄进了 [CSV](/static/intellect-4/table6.csv)。先按原文把 RuneScapeBench 那一行除以最高值 5.26 再乘 100，FutureSim 乘 100，其他行沿用百分制。每个评测集算一票，算术平均。

从 14 项里暂时拿掉一项。先试 DeepSWE，再试 AutomationBench v1.0.6。下面显示两个模型各自的均分，选「全部计入」可恢复原表。

<div data-i4="scores" role="group" aria-label="按原表复算均分，观察去掉一项评测后的变化"></div>

完整表里，INTELLECT-4 得 54.32，Inkling 2 Small 得 53.97。两者相差约 0.35，乘 14，合计只差约 4.93 分。光是 AutomationBench 一项，前者就高出 $74.5-64.1=10.4$ 分。去掉它，剩下 13 项的平均分就变成了 52.77 和 53.19。

我把每一项都试着拿掉一次，能让这两个模型交换名次的还有 APEX-Agents。这个检查只说明排序对任务组合敏感，没给出统计置信度。按原表的分组单看五项编程，均分分别是 43.19 和 45.81。看七项知识工作，则是 62.03 和 59.81。

另一个更贴近训练起点的参照是 DeepSeek-V4-Flash-0731。两者沿用同一个基座，INTELLECT-4 在 14 项里有 13 项更高，例外是 Terminal-Bench 2.1。表里有些分数来自发布方，有些来自团队自测，两者都有时取高值。模型配的 harness 也会变。这组结果比较的是交到读者手里的多套系统，不能直接算出某项训练技巧值多少分。

<details>
<summary>复算 14 项均分、三行日志和后文的梯度</summary>

把 <a href="/static/intellect-4/check.py" download="check.py">check.py</a> 和 <a href="/static/intellect-4/table6.csv" download="table6.csv">table6.csv</a> 放在同一目录，运行 `python3 check.py`，只用标准库。程序同时数出独占第一的 6 项，加上 PI-OfficeQA v2 的并列第一，共 7 项。

读首页的图 1 还要留意横轴。纵轴总分覆盖 14 项，横轴理论成本只对有完整 token 记录的 10 项取几何平均。成本算式给新增输入乘 0.25，还要乘激活参数量和注意力系数。图 14 则对未缓存输入、缓存输入和输出分别计价。这两幅图的横坐标不能直接换算。[附录 N.2](https://www.primeintellect.ai/papers/intellect-4.pdf#page=53)

</details>

回到开头。现在我会把「记住 `rows`」改成一个更好验收的要求。让助手写完摘要，重启内核，只给它保留摘要和工作区。再把日志末行改成 `ERR`。它得能找到原文件，重新读出数据，算出 2，还得保证把文件倒过来读也是 2。

如果它只记住了上次的答案，交接说明写得再详细，也过不了这次测试。

[英文报告，53 页](https://www.primeintellect.ai/papers/intellect-4.pdf) · [模型权重](https://huggingface.co/PrimeIntellect/INTELLECT-4) · [nano-rlm](https://github.com/PrimeIntellect-ai/nano-rlm) · [Prime Agent](https://github.com/PrimeIntellect-ai/prime-agent)
