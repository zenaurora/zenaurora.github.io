---
title: "一个没调用过 API 的进程，怎么也能改工作区？"
description: "沿文件访问和管理请求两条路径查权限。看 Home 如何判断旧操作，再用一次中断的备份区分看见文件和能够恢复。"
date: 2027-01-01
order: 19
authors: [maokaihe]
tags: [LayerFS, Rust, "fully AI"]
---

<link rel="stylesheet" href="/static/layerfs/reading.css">
<script type="module" src="/static/layerfs/course.js"></script>

[全部课程](/blog/layerfs/)　/　第 19 课，共 20 课

管理员把 Agent 的 API scope 设在 `/src`。调用文件 API 去读项目另一个目录，被拒绝了。随后管理员通过 `workspace exec` 启动了一个普通程序。它从 `/src` 出发，竟然还能沿 `..` 访问到上一级里有权限打开的文件。

假设没有伪造请求，没有泄漏令牌，程序也没有特殊权限。光靠这些条件，这两个结果完全可以同时发生。先看 `..` 这次交给了谁。

## 读同一路径有两套入口

```text
CLI / Node ── 读 Home 记录 ── 可选的 machine worker
       │                          │
       ╰───── 控制通道 ────────────╯
                   ↓
                 daemon ─── Store 与各自的 Overlay
                   ↑
普通进程 ── 路径与系统调用 ── NFS 或 FUSE
```

沿上半条线走，[scope.rs](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/api/crates/layerfs-api/src/dispatch/guard/scope.rs) 在调用分发之前检查允许的操作、项目和规范路径。它还能按 Branch namespace 改写名字。比如命名空间是 lab，作用域里输入的 `main` 可以指普通分支 `lab.main`。这就解释了为什么第 2 课里裸 `main` 的行为无法直接套在这里。

沿下半条线走，程序已经启动，`open` 向所在内核发请求。内核用进程看得见的目录和身份权限解析路径。API 可以决定 `exec` 的初始目录。子进程每次换目录都要重新询问 API 吗？不用。**初始工作目录本身没有把它关在里面。**

daemon 是两条线相遇的地方。它处理挂载、内核请求、状态和 Commit。外部启动的编辑器只要有路径访问权，一样能改动 Overlay，daemon 无需监听编辑器是由哪个 shell 启动的。

## 给部署方案提两个独立的问题

第一，执行代码的进程能看见哪些挂载和主机资源？第二，哪个管理端能让 daemon 对其中一个挂载执行 Commit？先答前一个。

Machine 确定内核和执行位置。Sandbox 管进程环境、启动、输出和退出。[backend 的差别](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/docs/architecture/control/sandboxes/backends.md#L51)会直接改变第一个问题的答案。

| 运行方式 | 哪些条件影响进程能看见的文件 |
| --- | --- |
| macOS process | 以当前用户的进程组运行，能继承主机能力。要盘点普通用户能访问的目录和凭据 |
| Linux namespaces | 通过挂载、PID、IPC 等命名空间区分进程视图，另有网络配置和 cgroup v2。还得查实际传入的挂载 |
| Docker 内的 Linux | Docker 提供运行平台，里面仍可使用 namespaces backend。容器拿到了什么宿主资源也要查清 |
| `--host` | 直接省去 Sandbox。程序使用主机这一侧的文件访问条件 |

Linux 普通用户 FUSE 默认限制访问者，`--allow-other` 会显式扩大潜在访问范围，仍受系统配置和文件权限约束。macOS 的回环地址与随机导出路径约束连接导出的入口。对已经挂好的目录，还要查访问者的用户身份和路径权限。各平台走哪条协议，可以回看[第 4 课](/blog/layerfs/mounts/)。

所以给不可信任务划范围时，要实际限制它能见的目录、凭据和其他挂载，逐项看运行后端的能力。把 folder scope 填成 `/src` 只解决部分 API 调用的范围问题。再对照上一课，导入时连 Git 忽略文件也可能带进来。原项目里的一份本地配置值得在导入之前处理。

## 谁能发出一次 Commit

回到上半条线。`LAYERFS_ROOT` 选中本机 Home。它保存机器、Store 位置、项目、Sandbox、Workspace 记录，连接需要的秘密和进行中的操作。数据库能告诉你一棵树里有什么，却没法单凭这棵树说出哪个 daemon 正在服务哪次挂载。

顺着控制请求读两处握手，留意它们回答的问题不同。

**调用者和机器 worker。** [guest/client.rs](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/control/crates/layerfs-machine/src/route/guest/client.rs) 连接调用者一侧的回环端点，先发 secret，等 [Hello](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/control/crates/layerfs-machine/src/route/guest/hello.rs) 核对协议 3 和适用的 bundle 身份，再发操作。普通 frame 是大端长度加 JSON，附加 frame 可以携带原始字节。中途能有进度事件，最后才有 value 或 refused。最后收到一条进度事件就断线，仍不能据此断定写操作没执行。

**控制器和 daemon。** [Bridge](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/docs/architecture/engine/bridge/README.md) 是两端的协议边界。[layerfs-protocol](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/engine/crates/layerfs-protocol/src/duplex/profile.rs)里双方预先持有对方静态公钥，用 Noise_KK 双向认证，再在受保护的记录里交换 Hello、Mount、Status、Commit 等。两个方向分别维护状态。Hello 还要核对 `expected_instance`，因为一条老记录里的地址可能已经属于重建后的实例。挂载令牌进一步指明操作针对哪一次挂载。昨天和今天都叫 blue，仍然不能把昨天的令牌当成今天的。

从这里能解释两种相反的故障。管理员能查询 Status，另一个用户的 shell 却打不开文件，可以先查下半条线。编辑器能修改文件，发起 Commit 却失败，则应查上半条线。`LAYERFS_CALLER` 是署名，不能替代机器 secret、通道身份，也不能替代操作系统用户。

## 进程已经死了，为什么仍然拒绝下一次操作

假设要替换一个 SQLite Store。这里有两个独立的风险。文件可能还被某个进程使用，上一次管理操作也可能已经换完文件却来不及报告结果。

**lease** 负责使用关系。记录 pid 还不够，进程死后编号可以复用。要一起核对启动时刻与 boot 身份。移动、替换和恢复都要检查相关使用者。

**Intent** 负责一次跨步骤的操作。在这个版本的 [intent.rs](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/control/crates/layerfs-home/src/record/intent.rs) 里类型叫 `Op`，放在实体记录的 `op` 字段。开始前先记动作、参数、owner 和阶段，推进时更新。成功时在同一次记录更新中写结果并清掉意图。外部效果不确定时则保留证据和 `uncertain` 标志。

把 `standing` 的两个输入并排放，就能看出「owner 已死」只排除了一种情况。

```rust
match (self.owner_alive(), self.uncertain()) {
    (true, _) => Standing::Running,
    (false, true) => Standing::Unresolved,
    (false, false) => Standing::Stale,
}
```

第一行仍在运行，新操作得到 Busy。最后一行已经不再占用操作位置。最值得停下来的是中间一行。owner 确实没了，外部效果却可能已经发生，新操作得到 Unresolved，要沿相应的查看与恢复入口核实。读状态本身不会悄悄清掉它。

[op_intent.rs](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/control/crates/layerfs-home/tests/records/op_intent.rs#L23) 里 `gone(false)` 和 `gone(true)` 都没有存活 owner。只改一个布尔值，后续操作能否开始就变了。删掉记录只会删掉最后那项证据，无法让文件系统退回操作之前。

## 最后拿一份备份来判断「完成」

本版本内置备份面向 SQLite。[创建流程](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/control/crates/layerfs-store/src/backup/jobs/create.rs)核对记录和租约，在 Store 所在机生成一致快照，必要时传回并核对摘要和大小。快照覆盖已保存历史。第 15 课里仍只在挂载可见的 14，不会顺便进入这份备份。

设快照 11 MiB，假设这个驱动单件最多传 4 MiB。小对象可以整件上传，这次按 [pieces.rs](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/control/crates/layerfs-store/src/backup/bucket/pieces.rs) 的方式分三片。各片带长度和 SHA-256，最后把 manifest 放到逻辑对象名下。

```text
.piece-000000    4 MiB    已上传
.piece-000001    4 MiB    已上传
                         ← 此时断线
.piece-000002    3 MiB    未上传
manifest                 尚未发布
```

如果是全新名字，桶里已经有 8 MiB，看得见两片，仍没有一份完成的新清单。换成覆盖同名旧备份，情况更微妙。旧清单可能还在，前两片却换成了新内容。即使现在能数到三片，下载方也必须按清单核对顺序、每片长度和摘要，最后再核对整文件摘要。恢复还要检查目标可用性、Store 状态和历史事实。

清单最后写能缩小读到未完成结果的机会，不能让多次对象请求获得一个数据库事务的原子性。要回答「能恢复吗」，最有用的证据是在独立目标按恢复流程得到所期望的那段历史。

## 为 2.0.2 做一次选型，哪些接口还值得依赖

读 [planned removals](https://github.com/Ephemeral-AI-Lab/layerfs/blob/2681bdcb9cb78f50b6315cfb91a884e4cf55e1ab/README.md#planned-removals) 时先看时态。这里使用的版本仍有机器管理、部分机器选项、内置 SQLite 备份和 `store move` 等实现，CLI 会给警告。已有入口包括 `home doctor --full`。`store export`、`store import` 及由用户自行安排对象存储传输，在这份快照里属于后续计划，没有给出移除日期。

如果现在为开头的 Agent 设计运行方式，我会先画出它能看见的真实目录，再单独列它能发出的管理请求。备份和迁移也各写下当前版本能做的事。这样一来，无论是 `cd ..` 成功、Status 被拒，还是上传停在第二片，你都知道该去哪一条路径找证据。

---

[← 第 18 课](/blog/layerfs/branches/)　·　[全部课程](/blog/layerfs/)　·　[第 20 课 →](/blog/layerfs/review/)
