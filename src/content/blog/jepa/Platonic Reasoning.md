---
title: "Platonic Reasoning｜用少量配对样本对齐文本与非语言模态"
description: "记录如何通过文本视图、自监督 JEPA 训练和少量配对样本，让语言模型读取其他模态的表征。"
date: 2026-12-10
authors:
  - maokaihe
tags:
  - JEPA
  - Representation Learning
draft: true
---

尝试改变跨模态学习的方式，很很多数据没有相应的文本标注，比如物理仿真，分子结构等等。

如果现在有一个比较强的非语言模态 encoder，还有大量不配对文本，能不能让 LLM 通过使用少数的配对样本，理解这个非语言模态。

方法分为三个阶段：

1. 搜索合适的文本视图，通过 LLM 生成不同的类型的文本改写，找到最适合与非语言模态对齐的文本表征方式
2. platonic jepa，完全不适用配对数据是，利用大量文本训练一个 jepa，使得表征空间尽可能接近目标模态的表征空间
3. 少量样本对齐和推理：使用少数的图文或者信号-文本配对样本，拟合一个线性映射，让 LLM 读取非语言模态的表征

也就是找到一个文本的变换方式，让文本通过自监督的学习形成一个和图像 encoder 相近的表征空间

**Platonic Representation Hypothesis（PRH，柏拉图表征假说）**：不同模型即使使用完全不同的数据模态进行训练，只要它们感知的是同一个真实世界，就有可能学到相似的潜在表征。

$$f(x_{\mathrm{text}})\approx Qg(x_{\mathrm{img}})$$

JEPA 的思想就是两个不同的数据，进行两个不同的数据增强，然后经过 encoder 变换之后，希望二者的潜在语义表征是一致的，同时使用正则化防止表征坍塌

目前的 JEPA 的 view 设计不好，对于文本来说，以前做法可能就是截断，mask，dropout 或者同义改写，也就是虽然改变了形式但是依然存在原始的措辞。而文本真正的情况是不同的句子，背后的含义可能是类似的。模型没有学习到文本背后真正的一个状态。因此我们需要一个新的 view 的生成方式——platonic view

作者对比了两种，之前的方法都是破坏性增强，而作者提出的新的是 imagination，也就是想象式增强，不改变当前输入的情况下，生成一个符合其语义的新观测。

方法就是让 LLM 扮演另一个观察者，然后想象同一个场景下的事情并重新描述，描述的角度可能会不一样，比如文本关注的细节和修饰词可能会不同，但是关键的语义细节是不动的。

并且 LLM 可能会对描述产生错误，比如衣服的颜色之类的，因为如果 anchor 本身就对颜色扰动具备不变性，那么颜色本身并不会损失需要对齐的信息

但是如果 anchor 是一个专门识别颜色的模型，这种 imagination 就会破坏对齐

| 符号       | 含义                 |
| -------- | ------------------ |
| $$x_1$   | 目标模态，这篇论文中主要是文本    |
| $x_2$    | 源模态，例如图像、EEG、物理仿真  |
| $g(x_2)$ | 冻结的 Anchor Encoder |
| $f(x_1)$ | 需要训练的文本 JEPA       |
| $b(x_1)$ | 文本能够预测的 Anchor 表征  |

-  无论使用什么训练方法，也无论有多少配对样本，目标模态都不可能恢复 Anchor 中自己无法观测到的信息，因为文本信息本身就不可能足够全面，也就是 anchor 本身决定的了对称上限
- 既然 Anchor 决定了对齐上限，那么有没有办法构造一种 View，使 JEPA 恰好达到这个上限？作者证明了对于任意的符合理论假设的冻结 anchor，都存在一类 platonic views，使得基于这些 views 训练的 JEPA 可达到理论上最佳的对齐程度
- Platonic Views Maximize the Reward，如何评断自己找到的 view 是不是好的，定义了一个奖励$$R(W)= \max_{Q\in O(k,d)} \mathbb E[ \langle f_W(x_1),Qg(x_2)\rangle ] $$
  经过最佳旋转后，两个 Encoder 的表征能够对齐到什么程度。作者证明了并且当且仅当 JEPA 的表征空间包含 Anchor 的主要可预测方向时，才能达到这个上限

方法：platonic view search

pvs 是一个自动化的数据增强策略搜索算法

首先生成候选的 view，使用 llm 生成候选的文本视图，然后每个 view 使用 bert-S LeJEPA 的训练方案训练多个 JEPA；

|Prompt|作用|
|---|---|
|Imagine|想象同一个对象，让另一个观察者重新描述|
|Paraphrase|同义改写|
|Literal|只保留原始对象本身能够体现的信息|
|Report|模拟自动分析器输出报告|
|Caption|模拟人工描述或标注|

现在我们已经获得了一堆配对的样本，然后用其中的一半学习 anchor 到 jepa 的旋转 矩阵，然后另一半数据计算 source to text 的 R@1

实验发现，LLM 想象出来的文本，比真实图片的其他人工描述更加适合训练 JEPA

得到冻结的 anchor g 和文本 jepa f 之后，训练一个线性映射

假设有少量配对样本：

$$\{(x_i^{\mathrm{source}},t_i)\}_{i=1}^{n}$$

分别提取：

$$z_i^s=g(x_i^{\mathrm{source}})$$

$$ z_i^t=f(t_i)$$

然后拟合一个线性映射：

$$\hat A= \arg\min_A \sum_{i=1}^{n} \|Az_i^s-z_i^t\|_2^2 +\lambda\|A\|_F^2$$

这里是 Ridge Regression。

最终推理时：

$$z_{\mathrm{source}} \xrightarrow{g} h_s \xrightarrow{\hat A} h_t$$

得到的 $h_t$ 就处于文本 JEPA 的表征空间中。
不过，作者并不是在所有情况下都使用 Ridge：

- Rotation：直接拟合正交旋转；
    
- Anchored Alignment：结合非配对样本辅助对齐；
    
- Ridge Map：使用正则化线性回归。

读取方式

A：检索

source input - anchor - linear map - 在文本 JEPA 的语料库检索最近邻


R@1 = Recall at 1，也就是 Top-1 检索召回率。

已经有了旋转矩阵 Q 之后，可以将图像特征映射到文本空间。然后做检索实验，对于一个图像 A，提取出图像特征之后，利用旋转矩阵得到一个新的特征，然后计算它和所有候选文本的特征的相似度，按照相似度从高到低排序，观察正确的配对的文本 A 所在的位置