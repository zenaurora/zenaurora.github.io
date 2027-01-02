---
title: "LayerFS 源码课｜四个 Agent 共用一份项目"
description: "20 课，跟着一份配置从挂载目录走到主线。看看哪些字节能共享，谁决定冲突，以及为什么合并后的测试报告可能已经过期。"
date: 2027-01-01
seriesIndex: true
authors: [maokaihe]
tags: [LayerFS, Rust, "fully AI"]
---

<link rel="stylesheet" href="/static/layerfs/reading.css">
<script type="module" src="/static/layerfs/course.js"></script>

```
$ layerfs file read book/race main /conf/limits.txt
1  limit=11
$ layerfs file read book/race main /out/report
1  ok
```

这是最后一课能读到的两行。两次读取之间没有人再发布，main 一直指着同一个版本。假如你负责发版，能据此断言「限额改成 11 以后通过了测试」吗？

先留意一个细节。报告和配置在**读取时**属于同一棵文件树。生成报告的程序当时用的是哪一棵树，输出里没写。

把时间拨回一天开始的时候。四个 Agent 都从 `limit=10` 出发。Alice 把它改到 12，Bob 把文件搬进 `conf/`，Chao 改成 8。Dana 的任务最简单，只要跑完测试，把结果放进 `out/report`。如果你给他们四份目录，改动能互不干扰，收回来时却得自己处理四份目录的差异。要是目录里还有几 GiB 依赖，连「给每人一份」都值得单独算笔账。

LayerFS 试着让普通程序照旧用 `open`、`read` 和 `rename`，同时让管理这些程序的人能选择从哪个版本开始、保留哪些结果、怎样合并。下面 20 课就用这四个人的工作把实现拆开。结课实验会用一行 `ok` 代替真正的构建报告。

[从一次命令行实验开始](/blog/layerfs/tour/)　·　[查看全部课程](#lessons)　·　[直接看四人实战](/blog/layerfs/review/)

## 先认清三处能读文件的地方

假设只有 Alice 在写。她把 10 改成 12。以下每一步都等上一步成功，挂载的读数取自同一个工作区。

| 她刚做完什么 | 在挂载里 cat | 从分支读 | 从 main 读 |
| --- | --- | --- | --- |
| 打开工作区 | 10 | 10 | 10 |
| 写入已进入工作区 | 12 | 10 | 10 |
| 提交工作区 | 12 | 12 | 10 |
| 发布分支 | 12 | 12 | 12 |

读源码时带上这张表。碰到 `publish`，先找这一段代码能改变哪一列。等读到[第 15 课](/blog/layerfs/capture/)，把第二次写入插在提交中间。你会看到同一行也能填上三个不同的数。

## 可以从手上的问题读起

**我会写 Rust，想知道文件系统怎么调用到我的代码。** 从 [03 一次 LOOKUP](/blog/layerfs/ports/) 读到 [05 缓存](/blog/layerfs/visibility/)，再看 [14 编辑器保存](/blog/layerfs/requests/)。跟着一次查找，看 Rust 的返回值怎样把一项责任交给发回复的人。

**大文件改回原样，怎么还有 diff 要做？** 从 [06 对象身份](/blog/layerfs/objects/) 到 [10 打包](/blog/layerfs/packs/)。中间有一个可以自己算的 [FastCDC 切点](/blog/layerfs/fastcdc/)，还有一个[只改一字节的反例](/blog/layerfs/extents/)。这里要分清「文件还叫这个名字」「内容没变」和「存储里是同一个对象」。

**提交过程中又写了一次，这次写入算哪一轮？** 先看 [13 截断与扩展](/blog/layerfs/generations/) 的八个格子，再动手换一次 [15 捕获时机](/blog/layerfs/capture/)。如果丢的是操作的回复，翻到 [11 Store](/blog/layerfs/store/) 和 [16 发布与恢复](/blog/layerfs/publish/)。这时最危险的动作可能恰好是再按一下提交。

**在给 Agent 选运行环境。** 先用 [02 历史图](/blog/layerfs/history/) 认清分支和主线，再看 [17 冲突](/blog/layerfs/merge/)、[18 发布](/blog/layerfs/branches/)、[19 谁能进挂载](/blog/layerfs/control/) 和 [20 设计评审](/blog/layerfs/review/)。带着开头那两行输出去看最后一课，试着给报告补一个足够有用的字段。

## 读到同一个英文词，先看看谁在用它

比如搜索 `publish`，会找到好几处都像是在「发布」的代码。把它们放回第一张表，作用就清楚了。

| 在源码里碰到 | 用哪件事来认 |
| --- | --- |
| [publication ticket](/blog/layerfs/visibility/) | 这次修改在挂载里已经生效，协议适配器还欠一次回包尝试 |
| [publish lane](/blog/layerfs/publish/) | 两个写者都想推进分支，谁有机会核对并更新 head |
| [branch publish](/blog/layerfs/branches/) | 哪份已经提交的工作可以进 main |
| [base Layer](/blog/layerfs/history/) 和 [base root](/blog/layerfs/generations/) | 一个回答分支从哪一层起步，另一个回答这次挂载拿哪棵树补齐本地修改 |
| [inode serial](/blog/layerfs/inodes/) 和 [ObjectId](/blog/layerfs/objects/) | 文件改了内容还能追到原身份吗？两个不同文件能共用同一份内容吗？ |

## 对照哪一份代码

源码链接固定在 [LayerFS 2681bdcb9](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/README.md)，[工作区版本 2.0.2](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/Cargo.toml)。文中的 `rg` 命令从 LayerFS 仓库根目录执行。CLI 记录来自 macOS Apple Silicon 上的 2.0.2 发布包，长 ID 和临时路径有省略。字母编号、缩小的文件和交互图用来推演机制。最后一课引用的性能报告有自己的版本和测量条件。

空闲时读一节就好。页末点「标记本课已读」，下次回到这里会提示第一篇未读的课。进度保存在当前浏览器里。

<div id="lessons"></div>
