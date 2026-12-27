---
title: "用 PyTorch 验算 GRPO、Dr. GRPO、DAPO 和 GSPO 的梯度"
description: "先把四种损失和手算结果逐项核对，再训练一个只有两个参数的模型。损失明明是零，为什么答对的概率能从 50% 升到 55%，甚至越过 60%？"
date: 2026-12-28
order: 8
authors:
  - maokaihe
tags:
  - GRPO
  - PyTorch
  - fully AI
---

第一次跑 GRPO，程序打印出 `loss = 0.000000`。这时你可能怀疑，模型是不是白训练了一步？

我们先让程序算出这个零，再动手把一个小模型答对的概率从 50% 调到约 55%。最后还可以试一试，把步子迈大一点，概率能不能超过裁剪对应的 60%。

只需要 PyTorch，用普通电脑的 CPU 就能跑，不用下载语言模型。可以<a href="/static/grpo/grpo_example.py" download="grpo_example.py">下载完整的 Python 代码</a>，在安装了 PyTorch 的环境中执行 `python grpo_example.py`。也可以按顺序把文中的 Python 代码放进同一份文件。只想看计算过程的话，跳过代码框也能读。

## loss 等于零，怎么还会有梯度？

先把模型放一边。在纸上画一条直线 $y=2x-2$。当 $x=1$ 时，$y=0$，这条直线刚好穿过横轴。可是它在这里仍然是斜的。把 $x$ 往右挪 0.01，$y$ 就会增加 0.02。

- **函数值**告诉我们现在有多高。刚才是 0。
- **导数**告诉我们在这里往右挪一点，高度会怎样变。刚才是 2。

模型的损失（loss）也是一个函数。它有许多能调的输入，叫参数。固定其他输入，只看一个输入变动时损失怎么变，得到一个**偏导数**。把各个输入对应的偏导数排在一起，就是**梯度**（gradient）。所以「现在损失为零」和「从这里往哪走，损失都没有一阶变化」是两件独立的事。

再记住一个符号。前面几篇希望模型把目标 $J$ 变大，常用的优化器却默认往损失变小的方向走。我们在代码里取 $L=-J$，这样把 $L$ 变小，也就把 $J$ 变大了。后面读到负号，先想想它来自哪里。

## 先算对第一个 token 的偏导

沿用[长度那一篇](/blog/grpo/normalization)的四份回答。甲答对，另外三份答错。为了方便手算，假设甲乙各有 2 个 token，丙丁各有 4 个。

| 答卷 | 奖励 | 减去均值 | 再除以总体标准差 |
| --- | --- | --- | --- |
| 甲 | 1 | $0.75$ | $\sqrt3\approx1.732$ |
| 乙 | 0 | $-0.25$ | $-1/\sqrt3\approx-0.577$ |
| 丙 | 0 | $-0.25$ | $-1/\sqrt3$ |
| 丁 | 0 | $-0.25$ | $-1/\sqrt3$ |

平均分为 $1/4$，总体标准差为 $\sqrt3/4$。如果想看 1.732 从哪来，[这里有完整的计算](/blog/grpo/objective)。Dr. GRPO 用倒数第二列作优势，只减去平均数。下面另外三种方法都用最后一列。

现在只看甲的第一个位置。假设它写的是 `7`。旧模型和当前模型看到同一个题目，给同一个 `7` 打出概率。取自然对数后，分别记为 $\ell_{\rm old}$ 和 $\ell$。新概率除以旧概率，就是

$$
\rho=\frac{e^\ell}{e^{\ell_{\rm old}}}
=e^{\ell-\ell_{\rm old}}.
$$

还没更新时，两个数一样大，$\rho=1$。但如果现在只把 $\ell$ 增加 0.01，旧记录原地不动，比率就会变成 $e^{0.01}\approx1.01005$。可见它虽然此刻等于 1，却会随当前模型改变。

用导数表达同一件事。指数函数的导数还是它自己，所以 $\partial\rho/\partial\ell=\rho$，恰好在起点等于 1。

### 甲的第一个位置占多少？

GRPO 先在甲自己的两个位置里求平均，再在四份回答之间求平均。这一个位置分到的系数就是 $1/2\times1/4=1/8$。这时比率还在裁剪范围内，它对总损失贡献了

$$
-\frac18\,\rho\sqrt3.
$$

现在对 $\ell$ 求导。$-1/8$ 和 $\sqrt3$ 都是常数，比率 $\rho$ 的导数在起点是 1，最后得到 $-\sqrt3/8\approx-0.216506$。前面的负号来自 $L=-J$。如果能单独提高这个位置的对数概率，损失就会往下走。

换个算法，还可以这样逐项算。表里的 $\ell_{1,1}$ 仍然是甲的第一个位置，四个结果一会儿都会拿去和程序比对。

| 方法 | 第一个位置怎么分 | $\partial L/\partial \ell_{1,1}$ |
| --- | --- | --- |
| [GRPO](https://arxiv.org/pdf/2402.03300#page=13) | 先除以 2，再除以 4 | $-\sqrt{3}/8$ |
| [Dr. GRPO](https://arxiv.org/pdf/2503.20783v2#page=6) | 优势为 0.75，统一除以 $4\times4$ | $-3/64$ |
| [DAPO](https://arxiv.org/pdf/2503.14476v2#page=4) | 整组有 $2+2+4+4=12$ 个位置，一起除以 12 | $-\sqrt{3}/12$ |
| [GSPO](https://arxiv.org/html/2507.18071v2#S4) | 甲的两个对数比先平均，再取指数，四份回答等权 | $-\sqrt{3}/8$ |

第一行和最后一行刚好相同。为什么？设甲的两个对数比是 $a,b$。GRPO 在没触发裁剪时用的是 $(e^a+e^b)/2$，GSPO 用的是 $e^{(a+b)/2}$。起点 $a=b=0$，两个式子对 $a$ 的导数都等于 $1/2$。等两步的比率开始有高有低，结果就可能分开。

到这里我们只算了**损失对某个对数概率的偏导**。语言模型内部的某个参数可能同时影响成千上万个对数概率。要知道该参数究竟怎么动，还要把这些影响合起来。最后一个小实验会走完这一步。

## 第一段，把四份长短不一的回答放进一张表

PyTorch 用**张量**（tensor）存数。这个例子只需要三种，一个单独的数、一列数、一个有行有列的表。形状 `[4, 5]` 表示 4 行、5 列。每行一份回答，每列一个位置。

甲只有两个位置，怎么和丙放在同一张表里？剩下的格子先用占位符填齐。这个操作叫 **padding**。我们故意再多补一列，让最后一列全是占位符，等会儿检查就算修改这一整列，结果会不会偷偷跟着变。

| 位置 | 1 | 2 | 3 | 4 | 5 |
| --- | --- | --- | --- | --- | --- |
| 甲 | 1 | 1 | 0 | 0 | 0 |
| 乙 | 1 | 1 | 0 | 0 | 0 |
| 丙 | 1 | 1 | 1 | 1 | 0 |
| 丁 | 1 | 1 | 1 | 1 | 0 |

这张表叫 `mask`，即掩码。1 表示计入，0 表示跳过。代码中分别写成 `True` 和 `False`。**按有效 token 求平均**（只数本次需要计算损失的回答位置，跳过题目和为对齐长度而补的空位），就是把标记为 1 的各项加起来，除以 1 的个数。这里分母是 12。表格有 20 个格子，另外 8 个都不算。

题目本身仍然会影响每一步的预测，只是我们把题目部分提前切掉，表里只保留回答。Dr. GRPO 下面约定的长度上限 `C=4` 指回答最多生成 4 个 token。为了测试而补出来的第五列不会改变这个上限。

```python
import math
import torch

mask = torch.tensor([
    [1, 1, 0, 0, 0],
    [1, 1, 0, 0, 0],
    [1, 1, 1, 1, 0],
    [1, 1, 1, 1, 0],
], dtype=torch.bool)
old = torch.full((4, 5), -2.0, dtype=torch.float64)
rewards = old.new_tensor([1, 0, 0, 0])

assert mask.sum(dim=1).tolist() == [2, 2, 4, 4]
assert mask.sum().item() == 12
```

`old` 是生成回答时存下来的对数概率表。为了集中检查损失函数，我们直接把每个格子填成 $-2$，对应的概率约为 $e^{-2}=0.1353$。各格子来自不同的回答或不同的前文，每格只存那个实际抽中的 token 的概率。因此一行加起来没有等于 1 的要求。这里用双精度浮点数 `float64`，让手算和程序更容易核对。

`assert` 的意思是「我预计后面这件事成立」。成立就继续执行，不成立，程序就停在这一行。第一句沿着每一行的列求和，检查四份长度。第二句把所有行列一起加，检查总数。

## 第二段，把四种损失写在一起

先只读函数的前三行。`logp` 是当前模型重新算的对数概率，`old_logp` 是原来存好的那一份。两张表同一格必须对应**同一段前文后，同一个已经选过的 token**。例如旧模型抽到的是 `7`，当前模型哪怕最想填 `9`，我们仍然要查它给 `7` 的概率。

这段代码从回答已经生成、分数已经给定的地方开始。所有方法都暂时省去 KL 项，便于单独比较策略损失。DAPO 演示单组的 token 平均和不对称裁剪，另外两步动态补组与超长惩罚放在[前文](/blog/grpo/normalization)和[论文算法 1](https://arxiv.org/pdf/2503.14476v2#page=7)里讲。

```python
def policy_loss(logp, old_logp, mask, rewards, method, C=4):
    G = logp.shape[0]
    lengths = mask.sum(dim=1)
    assert (lengths > 0).all() and C > 0
    delta = logp - old_logp.detach()
    delta = delta.masked_fill(~mask, 0)

    r = rewards.detach()
    adv = r - r.mean()
    if method != "dr_grpo":
        std = r.std(correction=0).clamp_min(1e-8)
        adv = adv / std

    def clipped(ratio, a, low, high):
        return torch.minimum(ratio * a, ratio.clamp(low, high) * a)

    if method == "gspo":
        seq_ratio = (delta.sum(dim=1) / lengths).exp()
        return -clipped(seq_ratio, adv, 0.9997, 1.0004).mean()

    upper = 1.28 if method == "dapo" else 1.2
    terms = clipped(delta.exp(), adv[:, None], 0.8, upper)
    sums = terms.masked_fill(~mask, 0).sum(dim=1)
    if method == "grpo":
        return -(sums / lengths).mean()
    if method == "dr_grpo":
        return -sums.sum() / (G * C)
    if method == "dapo":
        return -sums.sum() / lengths.sum()
    raise ValueError(method)
```

### 读这段代码，容易停下来的四个地方

**为什么要 `detach()`？** 它保留现在的数值，求导时把它当成常数。我们只想调当前模型，不能让旧记录也跟着动。分数也已经由外面的判卷程序打好，所以 `rewards` 同样当作常数。

**为什么标准差里写 `correction=0`？** 这里按总体标准差计算，四份答卷就除以 4。`clamp_min(1e-8)` 是给分母设一个很小的下限。要是四份全得 1 分，减去平均之后，四个分子都是 0，标准差也是 0。分母改成至少 $10^{-8}$，就能得到四个 0，避开 $0/0$。若某条回答连一个可用位置都没有，函数开头的断言会先报错。

**为什么 `adv` 后面有个 `[:, None]`？** 原来只有四个数，形状是 `[4]`。增加一维后，变成四行一列，形状是 `[4, 1]`。它和四行五列的表相乘时，PyTorch 会自动把每行的那一个数用到这一行的五个位置。这个规则叫**广播**（broadcasting）。甲的一行共用甲的优势，乙的一行共用乙的优势。

**为什么两次都要用 `~mask`？** 波浪号表示把真假反过来，选出那些原本想跳过的格子。第一次把这些格子的对数比清零，GSPO 在行内求和时它们就没有贡献。但是在另外三种方法中，接下来要取指数，$e^0=1$，空格子又会冒出一个比率 1。第二次把这些位置算出来的目标清零，保证它们真的消失了。

最后再读一次 `clipped`。`clamp` 把比率限制在给定的上下界内。我们把原来的比率和限制后的比率分别乘上优势，最后才取两者中较小的一个。优势为负时，乘完负数会改变大小关系。[正负两种情况可以在这里拖动对照](/blog/grpo/ppo)。

## 第三段，请 PyTorch 核对手算结果

现在要检查两件事，函数算出的损失是多少，损失对每个格子的偏导又是多少。PyTorch 可以一边计算，一边记下加、减、乘、除等操作，最后倒着应用求导法则。这个功能叫**自动求导**。

`requires_grad_()` 告诉 PyTorch 从这里开始记录。`torch.autograd.grad(loss, logp)` 让它返回损失对整张 `logp` 表的偏导。Python 的行列编号都从 0 开始，所以我们刚才手算的甲的第一个位置在 `grad[0, 0]`。

```python
def check(method, values, scores=rewards):
    logp = values.detach().clone().requires_grad_()
    loss = policy_loss(logp, old, mask, scores, method)
    grad, = torch.autograd.grad(loss, logp)
    return loss.item(), grad


expected = {
    "grpo": -math.sqrt(3) / 8,
    "dr_grpo": -3 / 64,
    "dapo": -math.sqrt(3) / 12,
    "gspo": -math.sqrt(3) / 8,
}

for method, target in expected.items():
    loss, grad = check(method, old)
    assert math.isclose(grad[0, 0].item(), target, rel_tol=1e-6)
    if method in ("grpo", "gspo"):
        assert abs(loss) < 1e-6

    # 改动所有占位符，损失和梯度都应保持原样
    assert (grad[~mask] == 0).all()
    same, other = check(method, old.masked_fill(~mask, -100.0))
    assert same == loss and torch.equal(other, grad)

    # 大家同分，只有策略项时没有更新信号
    for scores in (torch.ones_like(rewards), torch.zeros_like(rewards)):
        zero, flat = check(method, old, scores)
        assert zero == 0 and (flat == 0).all()

    # 让所有位置的比率一起升到 1.5，或一起降到 0.5
    _, up = check(method, old + math.log(1.5))
    _, down = check(method, old + math.log(0.5))
    assert up[0, 0] == 0 and up[1, 0] > 0
    assert down[0, 0] < 0 and down[1, 0] == 0
    print(f"{method:8s}  loss={loss: .6f}  grad={grad[0, 0]: .6f}")

# 只改甲的两个位置，比率一升一降
mixed = old.clone()
mixed[0, :2] += old.new_tensor([1.25, 0.8]).log()
assert check("grpo", mixed)[1][0, 0] == 0
assert check("dapo", mixed)[1][0, 0] < 0
assert check("gspo", mixed)[1][0, 0] < 0
```

运行到这里，会看到四行结果。程序每行只打印一个 `grad`，也就是甲的第一个位置对应的偏导。

| 方法 | `loss` | `grad` |
| --- | ---: | ---: |
| `grpo` | 0.000000 | −0.216506 |
| `dr_grpo` | 0.062500 | −0.046875 |
| `dapo` | 0.192450 | −0.144338 |
| `gspo` | 0.000000 | −0.216506 |

### 为什么只有两行的 loss 是零？

先看 GRPO。每份答卷内部的比率都等于 1，甲的两个位置各自拿到 $\sqrt3$。取平均，还是 $\sqrt3$。丙虽然写得长，四个位置取平均以后也只算一份 $-1/\sqrt3$。最后把四份答卷的结果加起来。

$$
\sqrt3-\frac1{\sqrt3}-\frac1{\sqrt3}-\frac1{\sqrt3}=0.
$$

GSPO 在起点也给每份一个比率 1，四份答卷等权，结果也是零。可是如果只让甲的第一个位置增加一点，乙丙丁的数没有同步改变，上面这个抵消关系就被打破了。这就是那一行 `loss=0` 的旁边为什么还能有 `grad=-0.216506`。

再看 Dr. GRPO。甲有两个位置，各算 $0.75$。其他三份一共 $2+4+4=10$ 个位置，各算 $-0.25$。把这些数加起来是 $1.5-2.5=-1$。除以固定的 $4\times4$，再取负号，损失就是 $1/16=0.0625$。

DAPO 也让甲贡献两项，另外三份贡献十项，但优势换回了标准化后的那列，分母也换成了 12。

$$
L=-\frac{2\sqrt3-10/\sqrt3}{12}
\approx0.19245.
$$

四份答卷完全相同，只是平均的方法和优势的算法变了，屏幕上就出现了三个不同的损失值。所以不能把这四个数从小到大排一遍，就说谁训练出来的模型比较好。

### 最后三句断言为什么一条等于零，两条小于零？

这次故意把甲的两个概率比分别改成 1.25 和 0.8。甲的优势为正，我们希望模型更常写出甲的回答。

- **GRPO** 在第一个位置取 $\min(1.25,1.2)=1.2$。再多涨一点，仍然只记 1.2。这个位置的偏导为零。
- **DAPO** 的演示用[上界是 1.28](https://arxiv.org/pdf/2503.14476v2#page=8)。1.25 还没到这里，继续涨一点还能让目标增加，也就能让损失减小。所以偏导小于零。
- **GSPO** 把两个位置合起来算，$\sqrt{1.25\times0.8}=1$，还在[论文用的 0.9997 到 1.0004 之间](https://arxiv.org/html/2507.18071v2#S5.SS1)。第一个位置也仍然可以让损失减小。

如果你看代码时在 `[1][0, 0]` 停住了，先把 `check` 的两个返回值分别写成 `loss, grad`。第一个 `[1]` 取的是第二个返回值 `grad`，后面的 `[0, 0]` 才是取第一行第一列。

## 第四段，让一个模型真的学一步

刚才我们把对数概率表里的各个数当作可以单独调整的输入。现在造一个小到只需要两个参数的模型，看看从参数到概率，到损失，再回到参数的完整一圈。

只让模型在 `75°` 和 `90°` 之间选一次。每个选项各有一个可以调整的分数 $z_1,z_2$，模型里常叫 **logits**。这两个数可以是任意实数。我们把它们分别取指数，再除以两个指数的和，就能得到两个加起来为 1 的概率。这一步叫 **softmax**。

$$
\begin{aligned}
p_1&=\frac{e^{z_1}}{e^{z_1}+e^{z_2}},\\
p_2&=\frac{e^{z_2}}{e^{z_1}+e^{z_2}}.
\end{aligned}
$$

开始时两个分数都是 0，两个指数都是 1，所以各有 50% 的机会。假设旧模型恰好抽到一份 `75°` 和一份 `90°`，各有一个动作。奖励是 $(1,0)$，平均 0.5，标准差 0.5，优势就是 $(+1,-1)$。我们把两份回答交给刚才同一个 `policy_loss` 函数。

这一次要对 `logits` 求导。`log_softmax` 一步算出归一化以后的对数概率。算完梯度后就按下面的规则改一次参数，叫一次**梯度下降**。

$$
z_{\rm new}=z_{\rm old}-\alpha \frac{\partial L}{\partial z}.
$$

$\alpha$ 称为**学习率**，决定这次沿着降低损失的方向迈多大一步。下面跑两次独立的实验，每次都从 50% 重新出发，先走一小步，再试试从起点迈一大步。

```python
def take_one_step(lr):
    logits = torch.zeros(2, dtype=torch.float64, requires_grad=True)
    old_pair = logits.detach().log_softmax(dim=0)[:, None]
    pair_mask = torch.ones((2, 1), dtype=torch.bool)
    scores = logits.new_tensor([1, 0])

    def evaluate(z):
        logp = z.log_softmax(dim=0)[:, None]
        return policy_loss(logp, old_pair, pair_mask, scores, "grpo")

    loss = evaluate(logits)
    grad, = torch.autograd.grad(loss, logits)
    assert loss.item() == 0
    assert torch.allclose(grad, logits.new_tensor([-0.5, 0.5]))

    # 改动参数一次，保留原来采样时的概率记录
    updated = (logits - lr * grad).detach().requires_grad_()
    p = updated.softmax(dim=0)[0].item()
    next_grad, = torch.autograd.grad(evaluate(updated), updated)
    print(f"lr={lr}  p={p:.6f}  next_grad={next_grad[0]:.6f}")
    return p, next_grad


small_p, small_grad = take_one_step(0.2)
large_p, large_grad = take_one_step(0.6)
assert 0.5 < small_p < 0.6 and small_grad[0] < 0
assert large_p > 0.6 and (large_grad == 0).all()
```

两次实验的输出放在一起看。`lr` 是学习率，`p` 是更新后选中 75° 的概率，最后一列是更新后再求一次导，看看第一个分数还有没有继续上调的动力。

| `lr` | `p` | `next_grad` |
| --- | ---: | ---: |
| 0.2 | 0.549834 | −0.495033 |
| 0.6 | 0.645656 | 0.000000 |

### 小步从 50% 到 55%，这两个数怎么来的？

刚开始两个选项的比率都是 1，损失还是 0。求出来的两个梯度分别为 $-0.5$ 和 $+0.5$。这里要减去梯度，所以第一个分数会往上走，第二个往下走。

学习率取 0.2。更新后 $z_1=0-0.2\times(-0.5)=0.1$，$z_2=0-0.2\times0.5=-0.1$。再把两者放回概率公式。

$$
p_1=\frac{e^{0.1}}{e^{0.1}+e^{-0.1}}\approx0.549834.
$$

**第一步的损失是 0，答对的概率却从 50% 升到了约 55%。** 程序里的 `next_grad` 是走完这一步之后，拿同一批样本再问一次「接下来还有没有动力继续提高第一个分数」。这里仍然是负数，说明还有。

<details>
<summary>想自己算出 −0.5 和 +0.5，可以从哪里开始？</summary>

两个旧概率都是 0.5，因此两个比率分别为 $2p_1$ 和 $2p_2$。在起点附近没有触发裁剪，两份优势一正一负，损失为

$$
L=-\frac{2p_1-2p_2}{2}=1-2p_1.
$$

最后一步用到 $p_2=1-p_1$。把 $p_1$ 写成 $1/(1+e^{z_2-z_1})$，分别对两个分数求导，会得到 $p_1(1-p_1)$ 和 $-p_1(1-p_1)$。起点 $p_1=0.5$，这两个数就是 $0.25$ 和 $-0.25$。再乘上损失里 $p_1$ 前面的 $-2$，就是 $-0.5$ 和 $+0.5$。

</details>

### 设了 1.2 的上界，为什么还能从 50% 跳到 64.6%？

旧概率 0.5 乘以 1.2 是 0.6。第二次实验把学习率改成了 0.6，在起点算出的梯度仍然是 $(-0.5,+0.5)$。一步迈出去，两个分数直接变成 $(0.3,-0.3)$，换成概率就是约 64.6% 和 35.4%。

裁剪发生在**计算目标**的时候。上一次算目标时，两个比率都是 1，那时根本没有触发裁剪。更新参数时，代码也没有把新概率硬改回 60%。

现在拿这批旧样本再算一次。正例的比率约为 $0.645656/0.5=1.2913$，超过上界 1.2。负例的比率约为 $0.354344/0.5=0.7087$，低于下界 0.8。继续抬高正例概率、压低负例概率，两项都不会再多给分，所以 `next_grad` 才变成 0。

还记得 [DAPO 那个 1% 的例子](/blog/grpo/normalization)吗？旧概率是 0.01，上界是 1.2，对应的新概率就是 0.012。新概率涨到 0.015 也完全可能，只是对于这份正优势样本，这一项的得分和 0.012 时一样。这里的 50%、60% 和 64.6% 讲的是同一件事。

最后检查一下 `old_pair` 放在哪里。它在 `evaluate` 外面，只在最开始算了一次。如果把它挪到里面，每次都用当前的 `logp.detach()` 当旧记录，新旧两个数永远相同。即便概率已经从 50% 涨到了 64.6%，比率看起来依旧是 1。只检查第一步的损失，看不出这个错误。再用同一批回答算一次梯度，才有机会发现它。

## 再用代码看看「所以」和「等等」

[第四篇的 DAPO](/blog/grpo/normalization#normalization-2-dapo-还改变了进入训练的样本)留下了一件可以直接验证的事。在某个前文后，模型说 `所以` 的概率有 80%，偶尔选择 `等等` 回头检查的概率只有 1%。两种选择如果都在各自的正确回答里出现，同样把概率提高 1 个百分点，能从这条正确回答继续学到的东西一样吗？

只验算一个位置。每次单独拿一个候选词做实验，把它和「其他所有选择」简化成两个选项。假设这一次恰好抽中一份正例和一份负例，前者答对，后者答错。两个优势分别是 $+1$ 和 $-1$。和前面一样，保留生成时的旧概率，模拟训练几步后新概率发生变化。

这次看的是正例那一格的对数概率梯度，和第三段对应。它能告诉我们**这条记录在这里还会不会直接鼓励这个词**。第四段对模型的两个参数求导，那时同一组参数会同时改变两个概率，所以两种导数不要混用。

```python
def positive_grad(before, after, method):
    old_p = torch.tensor([before, 1 - before], dtype=torch.float64)
    new_p = torch.tensor([after, 1 - after], dtype=torch.float64)
    old_logp = old_p.log()[:, None]
    logp = new_p.log()[:, None].requires_grad_()
    keep = torch.ones((2, 1), dtype=torch.bool)
    scores = logp.new_tensor([1, 0])
    loss = policy_loss(logp, old_logp, keep, scores, method)
    grad, = torch.autograd.grad(loss, logp)
    return grad[0, 0].item()


cases = [
    (0.80, 0.81,   -0.50625, -0.50625),
    (0.01, 0.02,    0.0,      0.0),
    (0.01, 0.0125,  0.0,     -0.625),
    (0.90, 0.999,  -0.555,   -0.555),
]
for before, after, target_grpo, target_dapo in cases:
    g = positive_grad(before, after, "grpo")
    d = positive_grad(before, after, "dapo")
    assert math.isclose(g, target_grpo, abs_tol=1e-9)
    assert math.isclose(d, target_dapo, abs_tol=1e-9)
    print(f"{before} -> {after}  GRPO {g:.5f}  DAPO {d:.5f}")
```

| 这一个词的概率 | 比率 | GRPO 偏导 | DAPO 偏导 |
| --- | --- | --- | --- |
| 80% 到 81% | 1.0125 | −0.50625 | −0.50625 |
| 1% 到 2% | 2 | 0 | 0 |
| 1% 到 1.25% | 1.25 | 0 | −0.625 |
| 90% 到 99.9% | 1.11 | −0.555 | −0.555 |

第一行和第二行都只加了 1 个百分点。原本高频的 `所以` 还能从这条样本得到鼓励，低频的 `等等` 却已经碰到了两种方法的上界。第三行把步子缩小一点，刚好能看到 DAPO 多保留的那一段。

算一下第三行为什么是 $-0.625$。DAPO 在这里还没触发裁剪，比率的导数是 1.25，正例的优势为 1。两条回答各有一个有效 token（这里各自只有一次要计入损失的选择），共两个。把目标除以 2，再取负号，就得到 $-1.25/2=-0.625$。

最后一行更直观。从 90% 一直涨到 99.9%，比率还只有 1.11。给所有词相同的比率上界，给它们留下的概率变化空间可以相差很大。

这张表没有模拟重新抽取整批回答。真实训练中，低概率的选项还得先被抽到，恰好跟着一份好答案拿到正优势，才有机会走到表里的计算。[回到那 16 次续写的实验](/blog/grpo/normalization#normalization-熵坍塌时为什么采了-16-份却只像做了一遍)，就能看到在算梯度之前，许多可能的解法已经被错过了。

[上一篇 · 采样与信用分配](/blog/grpo/sampling) · [回到系列目录](/blog/grpo)
