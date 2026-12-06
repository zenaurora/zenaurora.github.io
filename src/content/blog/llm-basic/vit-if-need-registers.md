---
title: "Vision Transformer 的 Register Token"
description: "整理 ViT 中高范数 token、register token 及相关研究。"
date: 2026-11-29
authors:
  - maokaihe
tags:
  - Vision Transformer
  - Representation Learning
draft: true
---

### vision transformer need registers

dino v2 对注意力进行可视化发现了很多伪影，但是在 v1 里面并没有这些问题。

并且有监督的 ViT 也有类似的伪影，发现这是 vit 模型的通病

这些伪影 token 的范数比其他区域大 10 倍，这些token出现在ViT的中间层周围，并且只有在对足够大的ViT进行足够长的训练后才会出现，而且发现这些异常token出现在与其邻域相似的patch中，说明这些 token 表示的信息表不多

当观察DINOv2训练过程中的规范分布时，发现这些异常值仅在训练三分之一后出现，并且只有比较大模型，训练到后期才会出现这个问题

高范数token出现在与邻域非常相似的patch上。这表明这些patch抵消了冗余信息，模型可以在不损害图像表示质量的情况下丢弃它们的信息，这与它们通常出现在均匀背景区域的定性观察结果相匹配。高范数token几乎不包含局部信息。

在patch embedding之后添加这些token，这些token的值是可学习的，类似于cls标记。在ViT前向过程结束时，这些token被丢弃，cls token和patch token像往常一样用作图像表示。

训练过程中模型会发现，让寄存器token的键与大多数patch的查询保持**低相似度**是有利的，这样可以避免干扰局部计算。因此，即使寄存器token的范数很大，它与局部patch查询的点积也可能很小（因为方向近乎正交）。
### SINDER: Repairing the Singular Defects of DINOv2

dinov2 里面的 singular defects 有两个特征：高范数和方向和输入无关，同一个图像这些伪影 token 的方向几乎一致，不同图像之前的缺陷 toekn 方向也相近

作者提出了一个技巧：单 token 假设下，把每个 transformer 层近似为线性变换，

解决方法：

对于网络中的线性变换，做 SVD 奇异值分解 ：
$W=U\Sigma V^T$

U 是输出空间的正交方向，Sigma 是奇异值，V 是输入空间的正交方向

在网络不断进行残差变换的时候某些方向对持续放大最终形成异常值




让空间平滑正则化，对于每个被检测为缺陷的 token，拉向周围正常的 token

取以 为中心的 **3×3 空间邻域** （在 patch 网格上，忽略越界）。邻域中的 token 可能包含正常 token 或其他缺陷 token。

$$c_{tt'}= \frac{\exp(-l_{t'}/\tau)} {\sum_{s\in\mathcal N_t}\exp(-l_s/\tau)}$$

1. $l_{t'}$ 越小，权重越大。也就是越不像异常方向的邻居，越值得参考。
2. 再乘上一个 Gaussian Kernel，让空间距离近的邻居权重更高。


构造学习目标：

$$\tilde x_t= \sum_{t'\in\mathcal N_t} \tilde c_{tt'}x_{t'}$$
然后计算平滑损失：

$$ \mathcal L_{\text{smooth}} = \frac{1}{|\mathcal D|} \sum_{t\in\mathcal D} \|x_t-\tilde x_t\|_2$$
sinder 认为缺陷是一种可以通过微调来消除的数值现象，而不是去改变模型的内在结构。
使用寄存器的方案存在一个问题：cls token 最终会把注意力全部关注在寄存器 token 上面，不再直接关注图像 token，这种间接的方式可能会影响全局的语义

作者只更新线性层奇异值 Sigma，U和 V是 frozen 的。限制模型修改的范围，每次发现第 i 层出现异常，将 i-9 ～ i 这些层解冻，然后每次只修复前向传播中遇到的第一个异常层

### Register and CLS tokens induce a decoupling of local and global features in large ViTs

提出 patch 整合假设，cls token 是所有 patch 特征的凸组合，因为注意力图可以解释模型看哪些图像区域来形成全局判断。现在引入了寄存器 token，虽然可以清理注意力图，但是会导致一个新问题：全局表征不再是来自 patch token 而是 register token

论文发现小模型中 patch 贡献更多，large 模型中 register 贡献占据主导：
small 和 base 模型：[CLS] token 将绝大部分注意力（>80%）放在 patch tokens 上，对 registers关注很少。large 模型则两者接近，registers略占优势。giant 模型注意力显著偏向 register tokens（中位数约 0.7~0.8），而且不同图像之间的方差很大——有些图像 [CLS] 几乎完全依赖 registers，有些仍主要看 patches。

实验发现高范数主要由少数特征维度产生，然后经过 layernorm 之后会把这些极端维度强烈的压缩。

最高范数 register token 在不同图像之间的**余弦相似度高达 0.9989**，表面上看非常“图像无关”。但图(b)解释了原因：少数极端维度在所有图像中都很大，主导了相似度计算。然而，**LayerNorm 会压制这些极端维度**，使得自注意力机制可以在剩下的、更图像相关的维度上计算相似度。因此，register token 并非真正图像无关，而是**图像相关信息编码在低维子空间中**，且需要经过 LayerNorm 后才能被有效利用。

在大型模型中，**全局表示几乎完全来自 register tokens**。大模型中，patch-only 输出与真实输出的表示几何严重脱节。因此，试图通过注意力图解释模型行为会得到误导性结论。

分别使用 patch only 和 register only 的得到的 clstoken 拿过来去训练一个线性分类器，oneshot 方法，发现
**small/base**的patch-only 准确率 约等于 完整准确率（~70-80%）；**large/giant**的patch-only 准确率骤降至 ~10%（随机水平），register-only 准确率接近完整模型水平。这说明，大模型中，patch-only 输出几乎不包含可分类的全局信息，任务相关信息被编码在 registers 中。

发现对于没有 register tokens 的模型，现象可能来自于残差连接。把上一层 cls 输出加到当前层的输出，由于残差连接的贡献远远大于注意力的贡献，因此 cls token1 的最终输出几乎不依赖于当前层的 patch 特征，这个现象在大型 模型情况下更明显：
（1） small/base中两者相当，残差略小或相近；
（2） large中，残差范数开始超过注意力范数；
（3）giant的残差范数 远大于 注意力范数（约 3~5 倍）。在 giant 模型中，最后一层的输出主要由残差（即上一层的表示）决定。

作者还看了一下每一层的 cls token 输出之间的相似度，发现
- **small/base/large**：相似度在前若干层较低，在最后几层迅速上升，尤其是最后一层有跳跃，这说明最后一层的注意力显著改变了表示。
- **giant**：相似度从中间层开始就很高，并且平滑增长，最后一层的相似度几乎为 ，这说明最终的 [CLS] 表示在较早的层就已经形成，最后一层几乎没有改变它。

作者认为是大型模型有足够容量，在中间层就能形成高质量的全局表示（例如线性可分的类特征）。一旦表示在某一层已经足够好，模型可以通过残差连接将其直接传递到后续层，而无需重新计算。后续层的注意力只需要学习小的残差修正，而不是从 patch 中重新整合信息。

这个现象和神经坍塌和隧道效应相关，深度网络在过参数化会提前形成最终表示

Register tokens 并未真正解决全局-局部特征对齐问题，只是将问题从 patch token 转移到 register token。在大型 ViT 中，[CLS] token 的注意力图不能用于解释模型行为。

设计建议是，未来模型应避免使用 register tokens 和 [CLS] token 的残差连接，或显式正则化 patch token 的表示。例如，强制 patch token 与其邻居保持相似性（如 SINDER 方法），可避免高范数 token 的出现。


### Vision transformers don't need trained registers

作者发现异常 token 是由少数稀疏神经元在 MLP 层产生的，作者称之为寄存器神经元

对于某一层 Transformer 的 MLP，权重矩阵 （768x3072）和 ​（3072x768）对所有 token 是一样的。前向计算时，每个 token 独立地乘以同样的 ，得到该 token 的中间向量 ​（维度 3072）。然后经过激活函数得到 。这里的“神经元”就是指 的**每一个维度**（共 3072 个）。对于 T 个 token，你会得到一个 的激活矩阵，其中每一列对应一个神经元在所有 token 上的响应。

注意力图使用的是Vision Transformer（ViT）最后一层（last layer）中 [CLS] token 对所有图像 patch token 的注意力权重，并在所有注意力头（heads）上取平均。忽略 [CLS] 对自身的注意力，只保留对每个图像 patch 的注意力权重。

异常token是指其输出范数（norm）超过一个预设阈值的patch tokens。论文中使用 **“均值 + 3x标准差”** 的统计准则

对于每一层 （从 0 到 top_layer），对于每个神经元 （共 个），算法**累加该神经元在所有异常token位置上的激活值**，然后除以异常token数量 和图像数量 做平均，
在所有层（0 ~ top_layer）的所有神经元中，选出**平均激活值最大**的top_k个神经元（不同的ViT网络，适宜的top_k的数量从5个到45个不等），作为寄存器神经元。

是不是训练好的ViT对所有图像的寄存器神经元都一样，如果不一样为什么还能对不同图像取平均呢？答案是确实都一样。寄存器神经元在异常位置上激活远高于普通位置。只有极少数神经元（OpenCLIP 中约 5 个，DINOv2 中约 25 个）有这种特性，因此 top_k 可以很小。

一旦识别出寄存器神经元，就可以主动干预寄存器神经元的激活图，使原本出现在图像背景等低信息区域的高范数异常token，强行出现在用户指定的任意 token 位置上（包括新添加的tokens）。

通常我们看到的 DINO Attention Map，是取 Transformer 最后一层的 Self-Attention 矩阵，提取 CLS Token 对所有图像 Patch Tokens 的注意力权重，再将这些权重还原成二维图像。

1. 为何完全清零寄存器神经元会严重损害性能？因为注意力汇消失后，[CLS] token 得不到 no‑op 保护，原本应该被“丢弃”在零空间的噪声会进入分类头，打乱表示。这对应实验中准确率从 71.3% 降到 55.6%。

2. 为何移动异常 token 到测试时寄存器能恢复性能？移动操作保留了高范数 token（注意力汇）和它的零空间方向，只是把载体从图像 patch 换成了额外的寄存器 token。因此 [CLS] 仍然能享受 no‑op 注意力，分类性能不变甚至略有提升。

3. 为何可以用注意力偏置替代寄存器神经元？推论 1 表明，寄存器神经元的净效果就是向每个 token 的 Value 添加一个固定向量 。论文在 Section A.2 中验证，将寄存器神经元归零后，直接向注意力中注入从测试时寄存器统计出的平均 ，就能完全恢复性能并清除异常。这直接证实了数学模型的预测。
