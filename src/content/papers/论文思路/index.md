---
title: "时间序列预测论文思路"
description: "记录时间序列预测中的动力学、多尺度 patch 和变量关系研究思路。"
date: 2026-12-03
authors:
  - maokaihe
tags:
  - Time Series
  - Research Ideas
draft: true
---

physics former 里面引入的物理先验

基于气象站的空间位置构建一个 KNN 时空图

论文通过 KNN 构建空间图，利用相邻气象站的状态差异近似计算空间梯度：

$$\nabla u_i\approx \sum_{j\in\mathcal N(i)} \frac{w_{ij}}{\sum_{j\in\mathcal N(i)}w_{ij}} (u_j-u_i)W_\nabla $$

随后将原始状态和近似空间梯度共同输入模型：

$$f_\theta(X_t,\nabla X_t)$$


基于微分方程的演化，不直接预测未来的状态，而是学习系统的动态演化函数，通过数值积分来获得未来的状态

论文使用 GNN 参数化 Neural ODE：

$$\frac{dX_t}{dt}=\Phi_\theta(X_t,\nabla X_t)$$

通过四阶 Runge–Kutta 进行数值积分：

$$X_{t+1}=X_t+\int_t^{t+1}\Phi_\theta(X(s),G)ds$$

分解为基础动力学演化和复杂残差修正
$$ \hat X=f_{phys}(X)+f_{res}(X)$$
跨变量动态一致性 约束：
论文通过气压与风速之间的关系构建损失：

$$\mathcal L_{pw} =\sum_{i,t} \|\Delta P_{i,t}-\alpha_i\Delta V_{i,t}\|^2$$

其中 $\alpha_i$是可学习参数，用于表示不同气象站的局部气压–风速敏感性。



线性动力学+非线性残差。动力学是使用一个潜在空间的演化轨迹；演化轨迹的内在动力学是逐个通道调整的，残差项也包含逐通道的潜在空间/频域空间/原始观测空间的修正

如果考虑不同的 patch：使用 pathformer
这个论文里面写的相关工作包括非 transformer 和 transformer 和 multi scale modeling，在多尺度多分辨率下面的探索

pathformer 里面就是块内做一次 embedding，然后获得 qkv，计算块内的 attention；然后在把这么多拼接起来作为内部注意力；然后在 patch 之间做注意力，捕捉全局相关性。different series may prefer diverse scales, depending on their specific temporal characteristics and dynamics.

然后把 x 经过离散傅里叶变换，选择幅度最大的 K 个基来保持频域的稀疏性。然后通过 dft 逆变换为周期性模式；然后 x-趋势就是残差项，残差项我通过卷积核进行 avgpool，用 1,2,，，N 个不同的卷积核进行卷积，然后 Xtrend=Softmax⁡(L⁡(Xrem))⋅(Avgpool​(Xrem)kernel1,…,Avgpool​(Xrem)kernelN),

softmax 是控制不同卷积核的权重。然后我们把 trend 和 sea 与原始 X 相加，再进行 linear 映射，得到 $X_{trans}$

然后基于这个 X trans，用一个路由器得到一个路径权重，由此确定当前数据所选取的 patch 的大小。

----

基于物理规律的物理关系

在原始输入的基础上，根据物理的规律构造一些辅助特征

1. 状态的变化速度
2. 状态的变化的加速度
3. 多个变量之间的变化量约束
4. 系统的整体的周期性模式
5. 微分方程，学习动态演化函数，通过数值积分来得到未来的状态
$$X_{t+1}=X_t+\int_t^{t+1}\Phi_\theta(X(s),G)ds$$
6. 将状态进行分解，包含物理层面的动力学演化模式和残差修正
$$\hat X=X^{phys}+\Delta X^{res}$$
7. 针对不同的通道，在最终的预测结果和网络中间层进行适配，不同的通道需要不同程度的修正，不同通道的演化模式也是不同的，使用一个共享的

----


codev17 先用预训练编码器把 336 点历史按 24 点切成 14 个 patch，经 MLP 历史混合器得到末端的 64 维历史特征；四个**参数各自独立**的变化 MLP 读取同一份历史特征，分别预测四段未来相对最后一个历史 patch 锚点的 Δz；各段加上同一锚点后由共享解码器并列解出，

| H   | codev17 | DUET          |
| --- | ------- | ------------- |
| 96  | 0.3669  | 0.3522（+4.2%） |
| 192 | 0.4189  | 0.3980（+5.2%） |
| 336 | 0.4513  | 0.4145（+8.9%） |
| 720 | 0.4678  | 0.4366（+7.1%） |
| 平均  | 0.4262  | 0.4003（+6.5%） |

----

## 12/6 新设计


1. 多尺度 patch，内部每个都用动力学演化（如果可以，可以每个 patch 内部都有 k 个不同的动力学演化模式）
2. 对于其中一个 patch尺度，我们基于当前的  patch 得到的 input avg pool feature，生成 一个 softmax 权重调控当前 patch 内部的多个动力学演化的加权输出
3. 对于当前的整体的 input（没有经过 patch 的原始数值），经过一个 linear 层得到一个总体特征之后，生成一个多个 patch 之间的一个 softmax 权重，加权多个尺度 patch 内部加权之后，再 patch 之间加权的输出
4. 然后我们还需要使用 smooth loss 去约束每一个动力学内部演化的表征平滑性；以及 cka loss 去约束一个 patch 中，多个动力学演化的相似度，要求每一个演化可以学到不同的内在模式
5. 最终还有一个可选的 mae/mse/hubor 的预测空间 loss，但是基于 latentTSF 的说法可能存在负优化；
6. 因此需要考虑在潜在空间做点对齐？
7. 如何保证不同演化以及不同的 patch，有些模式不会被使用极低的权重项？如何辅助监督？
8. 对于不同的 patch 下，可以利用大 patch 引导小 patch的方向对齐
9. 我的原始输出还应该走一个新的网络形成一个误差修正项 ，但是这个我认为 应该从频域特征入手。


a:
$$\hat z_t=\sum_k\alpha_k z_t^k$$
专家独立演化，最后混合轨迹。
b:
$$\dot z_t=\sum_k\alpha_k f_k(z_t)$$
每一步融合不同专家的变化方向，再更新状态。
方案 A 更接近传统的 MoE 预测模型；方案 B 更接近一个具有条件化向量场的动力系统。


最大 patch 为 24，应该使用 6 12 24 这样的 patch，（针对 etth1 数据集，一个 12 的 patch 就已经尺度很大了）


预测方式包括：
1. RK4 积分
2. 线性动力学+非线性残差：
$$\boxed{ \frac{dz}{dt} = A_kz+f_{\theta_k}(z,c) }$$

将动力学分为两部分：
$$\underbrace{A_kz}_{\text{结构化基础演化}} + \underbrace{f_{\theta_k}(z,c)}_{\text{非线性动态修正}}$$

平滑项：

smooth loss：使用二阶差分平滑
$$\mathcal L_{\rm smooth}^{(2)} =\sum_t \|z_{t+1}-2z_t+z_{t-1}\|_2^2$$
进一步，我更建议使用真实潜空间轨迹作为监督，而不是盲目追求平滑。

$$Z^*=E_{\rm target}(Y)$$

定义动力学变化对齐：

$$\mathcal L_{\rm velocity} = \sum_t \left\| (\hat z_{t+1}-\hat z_t) -(z^*_{t+1}-z^*_t) \right\|_2^2$$

还可以定义加速度对齐：
$$\mathcal L_{\rm acc} = \sum_t \|\Delta^2\hat z_t-\Delta^2z_t^*\|_2^2$$
CKA loss：
希望不同的专家学习不同的模式：（DUET 是如何做到的呢）

预测 loss：两种：ponit 误差，还有一种是我自己想的，使用预测结果的 ema 结果和真实未来 ema 结果再来做 mae 误差

然后我预测 720 的时候，可能 720 里面的前面的 96 的预测效果可能比只预测未来 96 那样的效果还要差？这个需要实验验证一下，然后我们的动力学演化是否可以解决这样的问题呢？

咱们使用了 patch 作为方案，是不是应该引入 transformer 呢？？以及 CNN？ 只使用 linear 和 MLP 是不是具有局限性？

我如果用潜在空间 mse 对齐，是不是和 leWM 和 JEPA 的东西太像了，还要引入一些 EMA encoder？还是说用先 encoder+predictor 训练，然后冻结之后训练 decoder这样的已经存在的方式，LeJEPA？

针对小 patch 使用低频滤波？



duet 使用了 ones 初始化
```python
	self.Linear_Seasonal = nn.Linear(self.seq_len, self.pred_len)
	self.Linear_Trend = nn.Linear(self.seq_len, self.pred_len)

	self.Linear_Seasonal.weight = nn.Parameter(
		(1 / self.seq_len) * torch.ones([self.pred_len, self.seq_len])
	)
	self.Linear_Trend.weight = nn.Parameter(
		(1 / self.seq_len) * torch.ones([self.pred_len, self.seq_len])
	)
```


之前还想过：如何利用不直接使用通道交互的方式来实现通道交互？
1. 使用 lora 微调预测头，我的lora 参数是基于当前 input 的信息生成的？让 FFN 内部隐式学习信息；但是这样肯定没有显式 attention 好。所以还有一个想法是基于当前的信息，为每一个通道都单独做一次调整？或者让模型内部增加一个维度表示当前的是哪一个通道？

然后针对前面提到的大小 patch 的问题，我认为如果借鉴 dino 的思想，然后让大 patch 做一下掩码，但是依然需要保证语义的一致性，因为少量掩码不影响时间序列（比较长的 patch）的一个总语义，但是可以辅助模型去减少噪声的干扰，


相关系数 loss 可以作为候选，但不能单独代表预测准确性：它也不约束各变量的水平和幅度；接近常数的序列会让它不稳定。
我觉得可以同时试一个更直接的“相对结构”基线。对尺度可比较的变量，比较预测差值和真实差值：
$$ \mathcal L_{\rm rel} = \frac{1}{H|E|} \sum_{t=1}^{H}\sum_{(i,j)\in E} \left| (\hat y_{t,i}-\hat y_{t,j}) - (y_{t,i}-y_{t,j}) \right|$$
