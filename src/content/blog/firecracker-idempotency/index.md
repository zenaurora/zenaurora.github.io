---
title: "幂等与重试｜数据库里只有一个结果，为什么用户收到了两条通知？"
description: "用两个 SQLite 文件模拟一次跨服务投递。把进程退出的位置挪一行，看看事务发件箱、幂等键和轮次检查各能保护到哪里。"
date: 2026-12-30T01:15:22+08:00
authors:
  - maokaihe
tags:
  - Firecracker
  - Linux
  - Sandbox
  - fully AI
---

<link rel="stylesheet" href="/static/firecracker/reading.css">

<nav class="fc-skip" data-toc-scroll-padding aria-label="Firecracker 概念选读">
  <a href="/blog/firecracker-start/#concepts">概念选读</a>
  <a href="/blog/firecracker-sandbox/">第十二课</a>
  <a href="#lab">动手试</a>
  <a href="#followup">再问一步</a>
</nav>

Agent 做完了 J7，读出来的第一行是 `build`。调度程序存下结果，网页右上角的通知栏多了一条。

过了几秒，又多了一条。

```text
J7 已完成    build
J7 已完成    build
```

你去查了三个地方。虚机只启动过一次。任务表里只有一条 J7。连发送程序的待办表里，也只找到一行。

**最后那个 1，怎么变成了 2？**

## 先看看一个数据库能帮多少忙

[第十二课的实验](/blog/firecracker-sandbox/#crash)里，宿主先把结果存好，才向 Agent 确认。万一确认丢了，Agent 再交同一份结果，调度程序认得出来。两次都可以回成功，任务表只改变一次。

这种性质就叫幂等。说它之前最好加上宾语。这里重复的是「为 J7 登记同一份结果」。换成「往通知栏末尾加一条」，连做两次，你已经看到了后果。

最容易想到的写法，是只在第一次登记成功时发送通知。

```python
if save_result_once("J7", "build"):
    publish("J7 已完成")
```

在两行之间让进程退出。重启后再交一次，第一行认出结果已经存过了，于是跳过第二行。用户再也看不到通知。把次序反过来，先发再存，同样让进程在中间退出。现在用户可能看见两条。

如果通知栏和任务表都在同一数据库，我会先考虑把两条写入放进[同一个事务](https://www.sqlite.org/lang_transaction.html)。今天特意改一个条件。通知栏归另一个服务管，有自己的数据库，调度程序只会调用它的接口。

## 把「得发一条通知」也存起来

给调度程序添一张 `outbox` 表。接受 J7 的那一刻，同时写下以后要办的事。这叫事务发件箱。

```python wrap
with writer(path) as db:
    changed = db.execute(
        "UPDATE jobs SET result='build' WHERE id='J7' AND result IS NULL"
    ).rowcount
    if changed:
        db.execute("INSERT INTO outbox(event_id, body) VALUES ('J7:done', 'build')")
```

这里把主课里的身份、轮次和输入版本检查都略去了。`event_id` 是主键，`sent` 默认 0。[实验脚本的 `writer`](/static/firecracker/outbox.py) 在进入 `with` 时开启写事务，退出时一起提交。若插入失败，两处修改一起回滚。调度程序一旦提交成功，就算还没发消息进程就退出，重启时也找得到这份待办。

回到开头。发送程序拿到唯一的那行，会做三件事。

| 时刻 | 调度程序的库 | 通知服务的库 |
| --- | --- | --- |
| 查到待发事件 `J7:done` | `sent = 0` | 空 |
| 调用成功，通知服务提交了自己的事务 | `sent = 0` | 第 1 条 |
| 确认丢了，调度程序重新投递 | `sent = 0` | 第 2 条 |
| 这次收到确认，标记已发 | `sent = 1` | 仍有两条 |

遮住最右边。单看第二列，第一行和第二行完全一样。发送程序没法靠自己的表判断另一个库发生了什么。要是先标记已发、再发请求，只要进程退出的位置挪到两步之间，故障又从重复变成了遗漏。[事务发件箱的重复投递问题](https://docs.aws.amazon.com/prescriptive-guidance/latest/cloud-design-patterns/transactional-outbox.html)

<div id="lab"></div>

## 让通知服务认出同一次投递

把结果固定成一条，发件箱也固定成一行。先试着丢掉第一次确认。再打开接收端去重，盯住投递次数，看看它有没有回到 1。

<div class="fc-lab" data-lab="idempotency" hidden></div>
<noscript>确认到达时只投递一次。丢确认后投递两次，接收端不去重就有两条通知，去重则只有一条。</noscript>
<script type="module" src="/static/firecracker/systems.js"></script>

[下载 outbox.py](/static/firecracker/outbox.py)，用 `python3 outbox.py` 跑一遍。脚本在临时目录里建两个 SQLite 文件，每一步重新连接。它用一次普通函数调用代替网络请求，故意跳过第一次写回 `sent`，不会联系任何真实用户。最后两行应该是

```text
丢确认 True 去重 False 投递 2 通知栏 2
丢确认 True 去重 True 投递 2 通知栏 1
```

打开 `receive`，看接收端的这条语句。

```sql
INSERT INTO seen(event_id, body) VALUES (?, ?)
ON CONFLICT(event_id) DO NOTHING
```

[SQLite 让唯一约束决定哪一次插入生效](https://www.sqlite.org/lang_upsert.html)。第一次占到 `J7:done`，就在**同一个接收端事务**里追加通知。第二次没插进去，先查原来的正文。仍是 `build`，就把这次当成已办妥，正常确认。要是带回 `other`，报冲突。程序末尾特意试了这个分支。

还有个更省事的做法。如果唯一的效果就是插入一行通知，直接给通知表加唯一的 `event_id` 就行。实验多放了一张 `seen` 表，方便你做下一步改动。把「记住事件号」和「追加通知」拆成两次提交。设想在中间退出，重试时又会漏掉什么？

## 为什么不用虚机 ID 去重？

同一件事，可能涉及好几个看似很独特的编号。

| 编号 | 换一台虚机重试，变不变 | 它要回答的问题 |
| --- | --- | --- |
| `J7` | 不变 | 用户要做哪一件事 |
| `attempt = 1` | 变成 2 | 哪一轮还有资格提交 |
| `J7:done` | 不变 | 这一次任务完成通知已经写入了吗 |
| 单次投递的请求号 | 可以每次都不同 | 哪次调用超时了 |

假设 J7 在系统内唯一、只允许一次最终完成。若改成每个输入版本完成都要通知，键里就要能区分版本。若各租户都能有自己的 J7，还得有租户范围。决定用哪个键之前，先把那两条完全相同的通知放在一起，问用户希望留下几条。

这里的轮次检查和幂等键也不能互换。第一轮迟到时，就算从来没交过结果，也可能已经失去提交资格。一个从未出现过的事件号，证明不了它有资格覆盖第二轮的文件。[番外篇里的旧预览图](/blog/firecracker-workspace/)就是这个问题。

<div id="followup"></div>

## 再问一步，把通知栏换成发邮件呢？

接收端现在要调用一家外部邮件服务。它先记下 `seen`，再调用发送接口。只要自己的事务还没提交就能回滚。这样能保证邮件恰好发一次吗？

<details>
<summary>把断点打在邮件服务已经接受请求的那一刻</summary>

不能。邮件服务已经接受请求，本地随后回滚，重试又能拿到这个事件号。把 `seen` 提前提交，则有机会只记下事件号，一封也没发。

得继续确认邮件服务是否接受稳定的幂等键、保留记录多久、能否查回那一次的结果。若这些能力都没有，自动重试之前就得决定重复和遗漏哪一种更难接受，哪些结果不明的任务需要核查。实验能保证的是接收端本地通知表的写入效果，不能替更远的服务作承诺。

</details>
