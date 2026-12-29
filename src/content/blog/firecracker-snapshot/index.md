---
title: "Firecracker 第十一课｜虚机已经暂停，快照怎么还会漏掉一次中断？"
description: "追踪一条还没收尾的读盘请求，找出设备、KVM 和内存必须按什么顺序保存。再把快照搬到另一台宿主，清点哪些资源得自己准备。"
date: 2026-12-29T23:38:00+08:00
authors:
  - maokaihe
tags:
  - Rust
  - Firecracker
  - Sandbox
  - fully AI
---

<link rel="stylesheet" href="/static/firecracker/reading.css">

<nav class="fc-skip" data-toc-scroll-padding aria-label="课程快捷入口">
  <a href="/blog/firecracker-jailer/">第十课</a>
  <a href="#lab">换顺序</a>
  <a href="#restore">恢复</a>
  <a href="#check">自测</a>
  <a href="/blog/firecracker-sandbox/">第十二课</a>
</nav>

第一课，我们让虚机读 `/work/plan.md` 的第一行。这一回，手快一点。等虚拟磁盘已经把读请求交给宿主，趁客体还没看到完成记录，按下暂停。

调度程序给这台虚机做一份快照，关掉原进程，稍后在新进程里恢复。你希望那行字接着出现在屏幕上。

现在假设有个奇怪的故障。恢复后，客体还在等那次读盘。检查内存，数据已经到了，完成队列里也有那条记录。再看中断控制器，本该叫醒客体的那次中断却没了。

**CPU 都停了，谁还能在做快照的途中改变机器状态？**

这个例子来自一次[真实的修复](https://github.com/firecracker-microvm/firecracker/commit/67ba7a20692a5d1a2fd9218523a9b3ccde9e4a37)。我们读的是修复后的 [4c4355622](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/README.md)，选用 x86_64、KVM、VirtIO MMIO、异步块设备和一份完整的文件快照。先跟着那次读请求走完，最后再把机器搬走。

## 暂停成功时，还有谁在工作？

[第五课](/blog/firecracker-vcpu/)读到过，一条 vCPU 线程可以停在明确的位置。翻到 [Vmm::pause_vm](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/lib.rs#L539-L550)，它等 vCPU 们停下来，设置实例状态 `Paused`。运行期的 [ApiServerAdapter](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/firecracker/src/api_server_adapter.rs#L68-L94) 也换了工作方式，暂停期间继续处理管理请求，停止正常轮询设备事件。

但在你按下暂停键以前，[第七课](/blog/firecracker-block/)的块设备就已经把一次 I/O 交给宿主内核了。把发请求的线程停下来，宿主内核仍然可以完成那次读。此时要分别问两件事。

- 宿主有没有把数据放进客体缓冲区？
- Firecracker 有没有处理完成事件、把描述符还给客体，必要时再发中断？

这两件事之间的时间差，就是这节课要处理的麻烦。[快照文档也单独提到了还在途中的异步 I/O](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/snapshotting/snapshot-support.md#L219-L228)。

### 一份快照里，哪几样东西必须互相对得上？

可以先读 [MicrovmState](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/persist.rs#L96-L107)。里面能找到 vCPU、虚机、KVM 和设备的状态，却翻不到一大块装着所有客体字节的数组。

这是因为 [create_snapshot](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/persist.rs#L148-L183) 分开写两份文件。状态文件记录怎么把机器组装回去，内存文件保存客体 RAM 的内容。完成环恰好放在客体 RAM 里。磁盘镜像还要另算，稍后再说。

只看一项完成记录，就有三处可能被这次收尾改动。

| 在哪儿看 | 这次读盘留下了什么 |
| --- | --- |
| 客体 RAM | 读回的数据、请求状态和 used 环里的完成记录 |
| VirtIO MMIO 传输层 | 如果需要通知，设备的中断状态也会变化 |
| KVM 管理的虚机状态 | 中断控制器里可能多出一条等待客体处理的中断 |

假如保存第一处时请求已经完成，保存后两处时却还没发出中断，三份局部都可能读得出来。拼在一起，就得到开头那台让人摸不着头脑的机器。

<div id="lab"></div>

## 做一次故意排错顺序的快照

假设只有这一条未收尾的读请求，开始时没有待处理中断，客体在保存期间一直暂停。设备在收尾时发布完成记录。为了看清一个变量，下面让传输层总在收尾后保存，只移动 KVM 那一步。

这里的「保存 KVM」把两处读状态的操作合在了一起。x86 的本地中断控制器 LAPIC 跟着 [vCPU 状态](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/arch/x86_64/vcpu.rs#L820-L835)保存，PIC 和 IOAPIC 则在 [VM 状态](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/arch/x86_64/vm.rs#L357-L385)里。只翻名字很像的 [kvm_state](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/kvm.rs#L75-L96)，看到的却是能力配置。

先选「先 KVM」，然后把通知切到「已抑制」。猜猜只跑第二种测试，能不能发现这个错误？

<div class="fc-lab" data-lab="snapshot" hidden></div>

<noscript>需要通知时，先保存 KVM、再让设备处理完成队列，会漏掉后来才发出的中断。若这次通知被抑制，两种顺序的测试都可能通过。</noscript>

<script type="module" src="/static/firecracker/course.js"></script>

练习里的「先 KVM」是假设的旧顺序。今天的实现做了两层安排。

**先看设备内部。** [块设备的 prepare_save](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/device.rs#L792-L807) 根据运行方式直接让 worker 收尾，或让工作线程停下来处理。在 [worker.rs](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/worker.rs#L297-L320)，异步引擎排完在途操作，还要处理完成队列。这里就可能产生一条新中断。

[保存 MMIO 设备的函数](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/device_manager/persist.rs#L325-L341) 特意把这两行放在一起。

```rust
locked_device.prepare_save();
let transport_state =
    mmio_transport_locked.save();
```

如果这两行换个位置，文件里就可能留下旧的中断状态。[PCI 这条路](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/device_manager/pci_mngr.rs#L634-L644) 也有相同的顺序要求。

**再往上看整台机器。** [Vmm::save_state](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/lib.rs#L594-L613) 先让设备管理器保存状态，再保存 vCPU 和 KVM 相关状态。这样，刚才收尾时产生的中断也能被记住。

我喜欢把这两处改动放在一起读。你可以给一百个结构体都实现好序列化，照样没回答一个问题。**调用 A 的保存函数时，它还会改到 B 吗？** 如果会，谁最后读 B 就成了设计的一部分。

<details>
<summary>读测试时，怎样避免只测到「碰巧不用通知」？</summary>

仓库的 [test_prepare_save](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/device.rs#L2372-L2390) 分别用同步、异步引擎提交五个刷盘请求，调用 `prepare_save` 后[检查完成索引、每条记录的长度和成功状态](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/device.rs#L2285-L2302)。它没有检查恢复后的中断。

如果要验证开头的跨模块问题，我还会安排一条确实需要通知的异步请求，检查恢复后客体能否观察到完成，且不依赖下一次无关 I/O 来唤醒它。再做一轮通知抑制，检查完成记录依旧可见。这是我会追加的测试思路。

</details>

<div id="restore"></div>

## 现在换一台宿主，带上什么？

假设我们保存时用的根盘是 `/rootfs`，工作盘是 `/workdisk`，客体还在监听 vsock 端口 5000。拿着 Firecracker 写出的两份文件就出发，会漏掉不少东西。

| 保存时的东西 | 新进程需要什么 |
| --- | --- |
| 虚机状态文件 | 和内存同一轮的状态，运行环境、CPU 和快照格式要兼容 |
| 客体内存文件 | 本例采用 File 后端，运行期间保留这份不可变的文件 |
| 根盘和工作盘 | 与快照时刻内容一致的磁盘，保存与配套管理由调用方负责 |
| TAP、vsock 等宿主资源 | 在新进程能看到的环境里预备相应的网络资源、套接字路径和权限，重新建立应用连接 |

[官方快照说明](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/snapshotting/snapshot-support.md#L69-L92) · [加载前提与文件寿命](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/snapshotting/snapshot-support.md#L510-L540) · [版本约束](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/snapshotting/versioning.md)

怎么把第三课的文件路径和第十课的 jail 串起来？假设原来那份工作盘已经按快照时的内容复制好，在新 jail 里叫 `/disks/work-17`。恢复时，可以在 `PUT /snapshot/load` 里告诉 Firecracker 去哪里找它。下面只列本例关心的字段，假设原设备的 `drive_id` 是 `work`，其他所需资源都已准备好。

```json
{
  "snapshot_path": "/s/state",
  "mem_backend": {
    "backend_type": "File",
    "backend_path": "/s/mem"
  },
  "drive_overrides": [
    {
      "drive_id": "work",
      "path_on_host": "/disks/work-17"
    }
  ],
  "resume_vm": false
}
```

[增加 drive_overrides 的提交](https://github.com/firecracker-microvm/firecracker/commit/f5a0af8efa8281d5ead07d15a6b73d6bd47257d7) 讨论了一个很实际的问题。磁盘在新宿主上的路径未必和原来一样。现在 [apply_device_overrides](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/persist.rs#L509-L539) 按设备 ID 找到原设备，改掉它的后端路径。

能不能顺便给它换个新项目的工作盘？想想第一课的 `plan.md`。恢复的 Linux 可能还在页缓存里留着旧项目的文件数据。客体没有收到任何「磁盘已换」的通知。读缓存和读盘可能看到两个不同的世界。所以[允许改路径，要求内容一致](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/snapshotting/snapshot-support.md#L607-L613)。

有个容易误读的[集成测试](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/tests/integration_tests/functional/test_snapshot_basic.py#L823-L859)。测试给临时盘的副本放了一个标记，专门验证两个设备的路径没有配反。这个标记服务于这条断言。上线时仍应遵守上面的内容一致性要求。

## 为什么恢复的时候要反过来？

加载要用一个还没走上冷启动路径的新 Firecracker 进程。[第三课](/blog/firecracker-boot-source/)那个 `boot_path` 标志在这里派上了用场。给新进程配一遍内核和根盘，再提交快照，可能直接被[开机前控制器拒绝](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/rpc_interface.rs#L741-L764)。

沿着 [restore_from_snapshot](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/persist.rs#L398-L419) 走。先读状态文件，套用宿主资源的路径替换。[选择 File 内存后端](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/persist.rs#L456-L478) 后，按保存的布局重新映射内存，再把它们一起交给 [build_microvm_from_snapshot](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/builder.rs#L570-L626)。第四课里的内存槽、第五课的 vCPU 又回来了。这里不用重新把 Linux 内核装进 RAM。

再往下有一段漂亮的对照。

<figure class="fc-source-map">
  <div class="fc-query">
    <span>保存时</span>
    <a href="https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/lib.rs#L594-L613">device_manager.save</a>
    <span>让旧设备收尾</span>
    <span aria-hidden="true">↓</span>
    <span>可能发出中断</span>
    <span aria-hidden="true">↓</span>
    <span>保存 KVM 状态</span>
  </div>
  <div class="fc-load">
    <span>恢复时</span>
    <a href="https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/builder.rs#L645-L676">restore_state</a>
    <span>恢复 KVM 状态</span>
    <span aria-hidden="true">↓</span>
    <span>恢复设备</span>
    <span aria-hidden="true">↓</span>
    <span>发出新一代通知</span>
  </div>
  <figcaption>左边要把已有的通知一起存下去，右边要让恢复过程中刚产生的通知留下来。</figcaption>
</figure>

恢复设备时，VMGenID 会让客体知道机器经历了一次恢复。想象一下，如果先通知客体，再用旧的 KVM 状态覆盖中断控制器，会发生什么？刚发出的通知又丢了。[builder.rs 第 661 行](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/builder.rs#L660-L676) 就在防这件事。

因此，保存和恢复的先后顺序要分别推一遍。左右两边的要求来自同一个问题，**最后一次写入，究竟应不应该被旧状态覆盖？**

上面那段 JSON 故意选了 `resume_vm: false`。加载完成后，`GET /` 应答 `Paused`。此时发 `PATCH /vm`，正文用 `{"state":"Resumed"}`。如果选 `true`，[开机前控制器会代你调用 resume_vm](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/rpc_interface.rs#L765-L776)。无论哪条路，都别再发一次 `InstanceStart`。

接下来，给[第九课的 Agent](/blog/firecracker-vsock/)重新建立连接。客体里的监听套接字可以继续接受新连接，原有的 vsock 连接却不能接着用。[快照对连接的影响](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/snapshotting/snapshot-support.md#L54-L67) 如果断线时任务已经做完，只差一句确认，该重做吗？下一课专门处理这件事。

### 恢复已经返回，为什么内存文件还得留着？

[guest_memory_from_file](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/persist.rs#L600-L614) 打开文件，再到 [snapshot_file](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/vstate/memory.rs#L1104-L1117)，你会看到 `MAP_PRIVATE`。

这条路径可以按需调入页面。一个页面第一次被用到时，可能才要付出缺页的代价。客体对私有映射的写入走写时复制，不会写回原来的内存文件。恢复 API 很快返回，跟恢复后第一次读完整个工作集有多快，是两个不同的指标。[Linux mmap(2)](https://man7.org/linux/man-pages/man2/mmap.2.html)

如果在宿主上原地改写这份文件，私有映射不提供一份可以依赖的历史副本。应当在恢复出来的机器使用期间保持它不变。这就把第三课的「握着文件」和第四课的「通过映射使用文件」接在了一起。

[下载两份私有映射的实验](/static/firecracker/snapshot-pages.py)，保存后运行 `python3 snapshot-pages.py`。程序创建一个临时文件，把同一页映射两次，只修改其中一个映射。预测另一份映射和原文件分别会读到什么。这个小程序只验证写时复制，不需要 KVM。

<details>
<summary>如果只存改过的页，能省掉哪些写入？</summary>

差分快照要有配套的基线。通常要先把各次内存差分按顺序合并，状态文件则选目标时刻对应的那一份。[差分快照的合并规则](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/snapshotting/snapshot-support.md#L236-L269)

还记得[第七课](/blog/firecracker-block/)那层 `WrappedRequest` 吗？异步引擎取出完成项时，[按实际读入的字节数标记客体缓冲区](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/devices/virtio/block/virtio/io/async_io.rs#L241-L253)。设备还写过完成队列。写内存文件之前，[commit_dirty()](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/persist.rs#L171-L178) 把改过的队列页汇入脏页位图。客体一条写指令都没执行，这两处内存照样会变。

更难的问题是，谁有资格说这一页没变？[一次修复](https://github.com/firecracker-microvm/firecracker/commit/d43a9fc07d084326b6a496ede4afe26ab3770053) 提到，某些设备写入客体内存时没走 KVM 或 Firecracker 的脏页跟踪路径。设备拔掉以后，再看当前设备列表，已经看不出它曾经动过内存。

[回归测试](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/src/vmm/src/persist.rs#L1024-L1059) 特意先让完整快照失败一次。这时差分快照依然不被允许。直到完整快照真正成功，才有了可信的新基线。今天的状态依赖昨天有没有发生过一件事，单看当前装了哪些设备，信息就少了一位。

</details>

<div id="check"></div>

## 交接之前，查两次

**第一题。** 你先读到了状态文件，再发现写内存文件失败。能把这份状态和昨晚的内存文件配成一组吗？

<details>
<summary>回到写文件的顺序</summary>

不能。两边记录的可能是不同一轮的队列、页表和寄存器状态。我的做法是每次使用新的版本目录，先确认快照操作成功、对应磁盘版本已固定，最后才发布清单。消费者只取清单选中的整组资源。文件存在本身不算发布成功。

</details>

**第二题。** 把一份已经登录、手上还有任务凭据的快照恢复成十台，可以只给它们分配十个地址吗？

<details>
<summary>地址以外，还有哪些东西跟着复制了？</summary>

用户进程的内存也在快照里，可能带着旧任务身份、会话和凭据。VMGenID 提供代际变化通知，不能替应用清掉这些状态。官方对[反复从同一状态恢复](https://github.com/firecracker-microvm/firecracker/blob/4c4355622379786165d92128ee3c452cc8362fd1/docs/snapshotting/snapshot-support.md#L630-L656)有明确的安全警告。缺少保证唯一性的机制时，别拿这样的快照批量启动。结课案例选择每轮冷启动，单独分配工作区。

</details>

[第十二课｜Agent 已经做完了，宿主为什么又派了一次？](/blog/firecracker-sandbox/) · [回到保存顺序实验](#lab) · [系列课程表](/blog/firecracker-start/#roadmap)
