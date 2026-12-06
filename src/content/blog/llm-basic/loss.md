---
title: "KoLeo Loss 笔记"
description: "记录 KoLeo loss 通过最近邻距离约束特征分布的计算方式。"
date: 2026-12-02
authors:
  - maokaihe
tags:
  - LLM
  - Loss Function
draft: true
---

----

Koleo loss：

对于 batch 内部的每一个特征，寻找距离它最近的一个特征：

$$
d_i=\min_{j\neq i}\|\hat z_i-\hat z_j\|_2
$$
然后要求最大化最近邻距离：

$$
\mathcal L_{\text{KoLeo}} = -\frac{1}{B}\sum_{i=1}^{B}\log(d_i+\epsilon)
$$
----
