---
title: "从一行隐藏状态到四个专家"
description: "观察 M3 中一个加号的实际路由，再看 M4 的文本和视觉为什么沿着分数矩阵的两个不同方向选专家。"
date: 2026-12-28
order: 6
authors:
  - maokaihe
tags:
  - LLM
  - MiniMax
  - Transformer
  - fully AI
---

<link rel="stylesheet" href="/static/minimax-architecture/reading.css">

[系列首页](/blog/minimax-architecture)　/　第 6 篇，共 8 篇

在 [M3 选块实验](/blog/minimax-architecture/msa)里，位置 3072 的加号已经读完历史。现在这一行长度为 6,144。到了第 3 层的前馈子层，它面对 128 个可以调用的前馈网络。按原始匹配分排序，第 53 号专家排第二。真正执行时，名单上却没有它。

这一篇先看一个专家内部算什么，再看模型怎样分配这些计算。最后我们把同一张分数矩阵换个方向做 Top-k，看 M4 为什么给文本和视觉用了不同的规则。

## 前馈网络怎样改变一行的表示

把注意力输出加回残差再做归一化，得到 $Z\in\mathbb R^{T\times D}$。普通前馈网络（FFN）先把每行投影到一组中间特征，经过非线性再映回主干。带门控的前馈网络多做一次投影，让输入自己决定哪些特征要通过。

以常见的 [SwiGLU](https://arxiv.org/pdf/2002.05202#page=2) 为例，先略去偏置。

$$
\begin{aligned}
A &= ZW_{\rm gate},\qquad B=ZW_{\rm up},\\
F &= \operatorname{SiLU}(A)\odot B,\\
Y &= F W_{\rm down}.
\end{aligned}
$$

$\operatorname{SiLU}(a)=a\sigma(a)$，$\sigma$ 是 sigmoid，$\odot$ 表示相同位置、相同通道逐元素相乘。$A$ 和 $B$ 都是 `[T, f]`。可以把 $B$ 看成待传递的特征，$A$ 控制特征在这次输入上放大、压低还是变号。SiLU 的输出可以大于 1 或略小于 0，所以这里的门是一个连续倍率。

在第一篇的 SmolLM2 第 23 层，加号这一行的中间特征里，绝对值最大的通道编号是 863。两路投影在这里分别给出约 5.73 和 2.11，乘过门以后变成 12.02。接下来 $W_{\rm down}$ 把这个数沿一整个方向写进输出。

$$
Y_i=\sum_{a=1}^{f} F_{ia}\,W_{\rm down}[a,:].
$$

这一步很有助于理解「特征」这个词。通道 863 的激活是一个数，它所乘的那行参数则决定往残差流的哪些维度加、往哪些维度减。一次观察还不足以断言这是某个专门做加法的神经元。[本次激活记录](/static/minimax-architecture/trace.json)

<details>
<summary>实现差异　为什么复算 M3 时不能直接套上面的 SiLU？</summary>

在这次使用的 M3 权重和 [vLLM 对应实现](https://github.com/vllm-project/vllm/blob/15ed2a49b51113cbb94e5f10b1c2ad35ef31a034/vllm/models/minimax_m3/nvidia/model.py#L395-L468)里，最初三个稠密 FFN 使用 [SwiGLU-OAI 变体](https://github.com/vllm-project/vllm/blob/15ed2a49b51113cbb94e5f10b1c2ad35ef31a034/vllm/model_executor/layers/activation.py#L208-L247)。对这次配置，上面的中间式需改为

$$
\begin{aligned}
a&=\min(A,7),\quad b=\operatorname{clip}(B,-7,7),\\
F&=a\odot\sigma(1.702a)\odot(b+1).
\end{aligned}
$$

门控分量只有上限，另一路上下都截断。这些细节已经写进 [M3 复算](/static/minimax-architecture/m3_layer.py)。M4 在[推理章节](https://arxiv.org/pdf/2612.11484v1#page=22)说明专家使用 SwiGLU。这里用标准形式解释矩阵流，没有把 M3 的截断值和激活常数推到 M4 上。

</details>

## 从一个 FFN 变成一组可选 FFN

M4 前四层用稠密 FFN。往后每层包括 384 个路由专家和 1 个共享专家。路由专家都能接收主干宽度 7,168 的向量，中间宽度是 5,120，最后回到 7,168。这里的 `up` 是投影分支的名字，单个专家的中间宽度完全可以小于主干宽度。[M4 §4.2](https://arxiv.org/pdf/2612.11484v1#page=26)

对文本位置 $i$，把共享专家记为 $E_s$，被选中的路由专家集合为 $\mathcal E_i$。

$$
\begin{aligned}
Y_i &= E_s(Z_i)+\sum_{e\in\mathcal E_i}g_{ie}E_e(Z_i),\\
X_{\ell+1,i}&=R_{\ell,i}+Y_i.
\end{aligned}
$$

每个文本 token 都经过共享专家，另外走 4 条可选路径。模型可以保存许多组不同的参数，而当前一行的矩阵乘法只用到其中很少一部分。这就是混合专家（Mixture of Experts，MoE）把总参数量与每 token 激活参数量拉开的方式。共享专家负责所有行，是否真的学到通用模式要用实验判断。专家编号本身也没有「语法专家」「数学专家」这类固定名称。

### 路由器先排名，再算混合权重

每行 $Z_i$ 经过路由投影，得到一张 `[T, 384]` 的表。单元格 $\ell_{ie}$ 经过 sigmoid，变成 $s_{ie}$。各列先独立打分，所以一整行此时没有和为 1 的要求。

$$
\begin{aligned}
s_{ie}&=\sigma(\ell_{ie}),\\
\mathcal E_i&=\operatorname{Top4}_e(s_{ie}+b_e),\\
g_{ie}&=\gamma\frac{s_{ie}}{\sum_{r\in\mathcal E_i}s_{ir}}
\quad(e\in\mathcal E_i).
\end{aligned}
$$

注意第二行有 $b_e$，第三行又消失了。这是每个专家的负载调节偏置。专家太忙，调低它在后续选择中的排名。专家很少被访问，反向调节。名单确定以后，用原始匹配分分配混合权重。倍率 $\gamma$ 决定路由输出整体的尺度。偏置仍能通过改变名单间接改变归一化分母。[M4 式 9](https://arxiv.org/pdf/2612.11484v1#page=9) · [负载均衡方法原文](https://arxiv.org/pdf/2408.15664#page=4)

回到开头的 M3 加号。下面各列按排名排列，最后一行顺序对应第二行。

| M3 第 3 层的查询 | 第 1 | 第 2 | 第 3 | 第 4 |
| --- | ---: | ---: | ---: | ---: |
| 只看 $s$ 的专家编号 | 67 | 53 | 40 | 15 |
| 用 $s+b$ 排名后的编号 | 67 | 40 | 15 | 97 |
| 入选后用 $s$ 计算的权重 | 0.818 | 0.447 | 0.411 | 0.324 |

第 53 号原始得分高于第 97 号，经过偏置修正却排到了它后面。末尾 128 个位置里，115 个位置的专家集合都受到偏置影响。这是同一段高度重复的 doctest 上的观测。权重合计约 2，来自 [M3 配置](https://huggingface.co/MiniMaxAI/MiniMax-M3/blob/8f11016727d9e05be3ca12d45ce8ad88ccb2bafe/config.json)中的 `routed_scaling_factor`。M4 式 9 保留了符号 $\gamma$，我没有假设它仍等于 2。[实际候选分数与偏置修正](/static/minimax-architecture/m3.json)

M4 的偏置有跨训练步的状态。若一个专家持续超载，带符号计数器会记录这种连续性，调整幅度逐步变大，直到预设上限。偏差方向反转时做纠正并重置计数。报告还明确写到文本侧的辅助均衡损失。这里借用了偏置调节的思路，不能据此推断所有辅助损失都被删了。[M4 §2.4.1](https://arxiv.org/pdf/2612.11484v1#page=9)

## 批量执行时，矩阵如何发出去再收回来

训练时，把批次里所有文本位置摊成 $N$ 行。路由结果是 `[N, 4]` 的专家编号和同形状的权重。真正执行时没有必要为每一行都算 384 次 FFN。

1. **分发。** 展开每个 token 的四条记录，保留原始行号、专家号和权重。按专家号排序，把同一个专家收到的行放在一起。专家分布在不同设备上时，这一步还要跨设备发送激活。
2. **分组矩阵乘法。** 专家 $e$ 收到 $n_e$ 行，只算自己的 `[nₑ, 7168] → [nₑ, 5120] → [nₑ, 7168]`。每个专家的两路输入投影可以合成一次较宽的矩阵乘法，再切分出 gate 与 up。
3. **合并。** 结果回到原设备，按保留的行号乘权重并累加。最后每个位置重新只占一行，共享专家输出和原始残差也在这里汇合。

这正是专家并行（EP）中的 dispatch 和 combine。即使所有 token 都选了 4 个专家，只要一个设备分到的 $n_e$ 特别大，其他设备就可能要等它。反过来，很多专家各收到一两行，矩阵又太窄，很难摊薄读参数的成本。[M4 专家与注意力分离部署](https://arxiv.org/pdf/2612.11484v1#page=22)

## 换成代码截图，视觉 token 是怎样来的

同一段 `def add(a, b)`，粘贴为代码时会经过分词器。截成一张图时，屏幕上的字形先被拆成图像块。想理解视觉路由，先要看这些行在进语言模型之前经历了什么。[M4 图 4](https://arxiv.org/pdf/2612.11484v1#page=7) · [视觉编码与压缩](https://arxiv.org/pdf/2612.11484v1#page=8)

假设截图调整后的高、宽分别为 280 和 560 像素。以下追踪一张图，省略批维和边界标记。

<a href="/static/minimax-architecture/vision.svg"><img src="/static/minimax-architecture/vision.svg" alt="280 乘 560 的静态截图复制成一对帧，形成 20 乘 40 的 patch 网格。经过视觉编码后四块合并，得到 200 个宽度 7168 的视觉向量。" width="720" height="412" loading="lazy" decoding="async"></a>

**时间维先配对。** M4 用同一套输入层处理图像和视频。把相邻两帧配成一组，奇数帧时重复末帧，静态图像直接复制一次。在每个网格位置取两帧中相同区域的 $14\times14$ 个 RGB 像素，展平后用一张无偏置的矩阵投影。等价于卷积核与步幅均为 $2\times14\times14$ 的三维卷积。这张图得到 $20\times40$ 个编码器输入向量。

**视觉编码器内保留空间关系。** 32 层视觉 Transformer（ViT）在同一个视觉段内做双向注意力。截图右下方的变量可以在编码时读左上方的函数签名。视频一段最多有 4 个压缩帧，也就是 8 个采样帧。每个注意力头宽 80，时间、高度、宽度分别有 26 维参与旋转，剩 2 维不转。把第一篇的二维旋转按轴分组，两个图像块的匹配就能分别使用相对时间、行差和列差。

**空间维最后合并。** 先把每个编码器输出 $h_i$ 投影到语言模型宽度，再按 $2\times2$ 邻域连续排好。四个向量沿通道轴拼接，交给第二个带 GELU 的多层感知机（MLP）。

$$
\begin{aligned}
z_i&=\operatorname{MLP}_{\rm proj}(h_i),\\
e_m&=\operatorname{MLP}_{\rm merge}
([z_{4m},\ldots,z_{4m+3}]).
\end{aligned}
$$

拼接前是 `[800, 7168]`，拼接后 `[200, 28672]`，融合后 `[200, 7168]`。如果先按整图普通行序展开，每四个相邻编号会来自同一行，根本凑不出 $2\times2$ 邻域。论文特意让合并窗口内的坐标变化得最快。最后这些连续向量填进语言模型的视觉占位符，和文本嵌入排成同一张矩阵，主干统一使用一维 RoPE。

## 为什么视觉路由要沿列选

想看一张截图的代码背景。相邻很多块都含相似的底色、行间距和编辑器样式。它们的分数行可能很像。如果每一行都独立拿前四名，同一批专家会收到大量近似输入。M4 对连续视觉块改用 **Expert Choice**，让每个专家沿自己的列挑位置。[原始 Expert Choice](https://arxiv.org/pdf/2202.09368#page=3) · [M4 式 10](https://arxiv.org/pdf/2612.11484v1#page=10)

设 $\mathcal B$ 是一段中间没有文本等其他类型 token 的最大连续视觉序列，$E$ 为路由专家数，$k$ 为名义每行预算。

$$
\begin{aligned}
c_{\mathcal B}
&=\min\left(\left\lceil\frac{k|\mathcal B|}{E}\right\rceil,|\mathcal B|\right),\\
\mathcal S_e&=\operatorname{TopK}_{i\in\mathcal B}
(s_{ie},c_{\mathcal B}).
\end{aligned}
$$

第一行把总预算大致平摊给每个专家，向上取整让实际分配次数可能稍多。第二行沿**位置轴**取分数最高的 $c_{\mathcal B}$ 行。接下来归一化又回到**专家轴**。对一个被选中的位置，令 $\mathcal E_i=\{e:i\in\mathcal S_e\}$，则

$$
g^{\rm EC}_{ie}=\gamma
\frac{s_{ie}}{\sum_{r\in\mathcal E_i}s_{ir}}
\quad(e\in\mathcal E_i).
$$

没有选中这行的专家权重为零。若一行没有任何路由专家选它，路由贡献就为零，无须对空集合做除法。共享专家和残差路径还在。用上面 200 个连续视觉向量、384 个路由专家和 $k=4$ 作形状示例，每个专家可选 3 行，合计 1,152 个分配名额。**固定每列的负载不等于固定每行的计算量**，小视觉块尤其能体现向上取整的影响。

### 把同一张表换个轴

为隔离选择方向，我拿 M3 上面 128 个文本位置对 128 个专家的原始 sigmoid 分数，先去掉偏置，两次只改 Top-k 的轴。这是把两种算法应用到**同一份文本激活**的对照。它没有使用图片或 M4 的视觉权重。

<div data-arch="route" role="group" aria-label="切换按行和按列选择，比较同一份真实 M3 原始分数下每个专家或每个 token 分到的计算量"></div>
<script type="module" src="/static/minimax-architecture/reader.js"></script>

两次恰好都是 512 个配对。按行选 4 个专家，最忙的专家收到 47 行，85 个专家一行也没收到。按列各选 4 行，所有专家一样忙，但有 15 行无人选，3 行各被 23 个专家选中。末尾的加号从 4 条路由变成 2 条。按行和按列的差异，用这一张真实矩阵就能看出来。[配对编号与逐行计数](/static/minimax-architecture/m3.json)

最后分清这里的三个边界。

| 名称 | 什么决定它的范围 | 用来做什么 |
| --- | --- | --- |
| ViT 视觉段 | 一张图片或一组相邻视频帧 | 控制视觉编码器内的双向注意力 |
| MoE 视觉块 | 一段连续的视觉 token | 限制专家挑选位置时的竞争范围 |
| MSA2 的块 | 连续 16 个主干位置 | 选取历史、搬运主 KV |

如果专家把整段交错序列都拿来比较，后面一张图里的高分位置可能挤掉前一张图里的位置，进而改变两张图之间的文本表示。按连续视觉块独立比较就隔开了这条路径。另外，M4 只用文本负载更新偏置与辅助均衡损失，避免视觉分布改变未来文本的路由状态。

下一篇回到投影矩阵。刚才为了执行效率把多个专家或多个头放到一起，更新参数时又为什么要把它们拆开？

---

[← 让第 12 层的 KV 提前到达](/blog/minimax-architecture/systems) · [系列首页](/blog/minimax-architecture) · [怎样训练这些矩阵 →](/blog/minimax-architecture/training)
