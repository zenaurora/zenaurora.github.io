import { mountLabs } from "./lab.js"

// The single-choice exercises replay fixed observations from a trace.
// The two-input exercises vary one assumption independently of the other.
function replay(title, steps) {
  return {
    fields: [["step", title, steps.map(([label], i) => [String(i), label])]],
    describe({ step }) {
      return steps[Number(step)].slice(1)
    },
  }
}

mountLabs({
  vcpu: replay("停在哪一次 run_emulation() 返回后？", [
    [
      "第一次，读请求",
      "Handled",
      [
        ["AL", "0xa5"],
        ["BX", "0"],
        ["读指令起点", "0x1008"],
        ["下一步", "完成这条读指令"],
      ],
      "Rust 已经给共享区填入 0。客体寄存器 AL 里还是旧值。",
    ],
    [
      "第二次，立即退出",
      "Interrupted",
      [
        ["AL", "0"],
        ["BX", "0"],
        ["自增指令起点", "0x100a"],
        ["下一步", "执行自增"],
      ],
      "再次进入 KVM，前一条读指令完成。immediate_exit 让这次执行停在自增之前。",
    ],
    [
      "第三次，写请求",
      "Handled",
      [
        ["AL", "0"],
        ["BX", "1"],
        ["写指令起点", "0x100b"],
        ["下一步", "再次进入 KVM 收尾"],
      ],
      "自增已经执行，接着是 MMIO 写。两次返回 Handled，停下来的位置不同。",
    ],
  ]),
  mmio: replay("客体执行哪一次访问？", [
    [
      "写入普通 RAM",
      "直接写入内存",
      [
        ["谁处理", "CPU"],
        ["用户态", "这次写入无须返回 Rust"],
      ],
      "假设地址转换已经建立，目标页可写。这条路径用的是第四课的内存映射。",
    ],
    [
      "读设备标识",
      "KVM_EXIT_MMIO",
      [
        ["访问", "从 D + 0x00 读 4 字节"],
        ["谁处理", "vCPU 线程上的 MmioTransport"],
        ["读到", "0x74726976"],
      ],
      "用户态填好结果，下次 KVM_RUN 完成这条读指令。",
    ],
    [
      "通知队列 0",
      "ioeventfd",
      [
        ["访问", "向 D + 0x50 写入 32 位的 0"],
        ["谁处理", "KVM 通知队列 0 的 eventfd"],
        ["用户态", "设备处理代码稍后查看队列"],
      ],
      "假设地址、长度与写入值都匹配登记条件。这次写入无须让 vCPU 线程返回 Rust。",
    ],
  ]),
  "queue-address": {
    fields: [
      [
        "when",
        "什么时候写描述符表的高 32 位？",
        [
          ["early", "激活前"],
          ["late", "激活后"],
        ],
      ],
      [
        "high",
        "向 0x84 写入",
        [
          ["1", "1"],
          ["0", "0"],
        ],
      ],
    ],
    describe({ when, high }) {
      const accepted = when === "early"
      const upper = accepted ? Number(high) : 0
      const address = upper * 2 ** 32 + 0x100000
      return [
        upper ? "设备读高段" : "设备读低段",
        [
          ["写入时的状态", accepted ? "11，允许更新" : "15，保持原值"],
          ["描述符表 GPA", `0x${address.toString(16)}`],
          ["宿主虚拟地址", `${upper ? "B" : "A"} + 0x100000`],
        ],
        accepted
          ? "激活时用这份配置查找内存区域，得到描述符表的切片。"
          : "激活时高位为 0。此后即使向寄存器写 1，设备仍用原来的切片。",
      ]
    },
  },
  block: {
    fields: [
      [
        "engine",
        "I/O 引擎",
        [
          ["sync", "同步 Sync"],
          ["async", "异步 Async"],
        ],
      ],
      [
        "queue",
        "异步提交队列",
        [
          ["free", "还有空位"],
          ["full", "已满"],
        ],
      ],
    ],
    describe({ engine, queue }) {
      if (engine === "sync")
        return [
          "Executed",
          [
            ["本条请求", "已完成"],
            ["used 环", "已发布"],
          ],
          "同步路径没有经过异步提交队列。客体可以回收这串描述符。",
        ]
      if (queue === "full")
        return [
          "Throttled",
          [
            ["本条请求", "用 undo_pop 退回"],
            ["used 环", "未发布"],
          ],
          "更早的请求占满了提交队列。等先前 I/O 的完成事件到来，再试这一条。",
        ]
      return [
        "Submitted",
        [
          ["本条请求", "已交给异步引擎"],
          ["used 环", "未发布"],
        ],
        "等完成事件到来，处理完成队列中的记录，才能把结果交回客体。",
      ]
    },
  },
  net: {
    fields: [
      [
        "space",
        "客体 RX 缓冲",
        [
          ["enough", "足够"],
          ["short", "补完仍不足"],
        ],
      ],
      [
        "budget",
        "本帧限流额度",
        [
          ["yes", "足够"],
          ["no", "不足"],
        ],
      ],
    ],
    describe({ space, budget }) {
      if (space === "short")
        return [
          "帧还在 TAP",
          [
            ["读取 TAP", "尚未读取"],
            ["used.idx", "不变"],
          ],
          "先等客体补充接收缓冲并通知。此时切换限流额度还不会影响结果。",
        ]
      if (budget === "no")
        return [
          "字节已写入，尚未发布",
          [
            ["读取 TAP", "已经读走"],
            ["客体缓冲", "已写入帧"],
            ["used.idx", "暂不推进"],
          ],
          "限流计时器到期后再处理这帧，不能直接从 TAP 另读一帧覆盖它。",
        ]
      return [
        "客体可以收包",
        [
          ["读取 TAP", "已经读走"],
          ["客体缓冲", "已写入帧"],
          ["used.idx", "已推进"],
        ],
        "客体可以通过完成队列看见这一帧。是否还需要中断取决于通知抑制等条件。",
      ]
    },
  },
  vsock: {
    fields: [
      [
        "caller",
        "谁先连接？",
        [
          ["host", "宿主"],
          ["guest", "客体"],
        ],
      ],
      [
        "listener",
        "目标端口 5000",
        [
          ["open", "正在监听"],
          ["closed", "无人监听"],
        ],
      ],
    ],
    describe({ caller, listener }) {
      const host = caller === "host"
      const open = listener === "open"
      const target = host ? "/run/agent.sock" : "/run/agent.sock_5000"
      const command = host ? "CONNECT 5000\\n" : "CID 2，端口 5000"
      const result = host
        ? open
          ? "OK 1073741825\\n"
          : "宿主流关闭"
        : open
          ? "OP_RESPONSE"
          : "OP_RST"
      return [
        open ? "连接建立" : "连接未建立",
        [
          ["发起端", command],
          ["宿主路径", target],
          ["结果", result],
        ],
        open
          ? host
            ? "OK 后面的数是动态分配的端口示例。还要按应用协议交付任务。"
            : "客体可以开始收发应用数据。连接成功不能证明任务已经完成。"
          : host
            ? "检查客体里是否有程序监听 vsock 端口 5000。"
            : "检查宿主是否在带 _5000 后缀的 Unix 套接字上监听。",
      ]
    },
  },
  "vsock-stream": {
    fields: [
      [
        "cut",
        "第一次读到哪里？",
        [
          ["inside", "到 OK 后的空格"],
          ["extra", "到 RE"],
          ["all", "两行全读到"],
        ],
      ],
      [
        "reads",
        "观察时刻",
        [
          ["1", "第一次读完"],
          ["2", "全部读完"],
        ],
      ],
    ],
    describe({ cut, reads }) {
      const hello = "OK 1073741825\n"
      const stream = hello + "READY\n"
      const end = { inside: 3, extra: hello.length + 2, all: stream.length }[
        cut
      ]
      const chunks = [stream.slice(0, end), stream.slice(end)].filter(Boolean)
      let rest = ""
      const lines = []
      for (const chunk of chunks.slice(0, Number(reads))) {
        const parts = (rest + chunk).split("\n")
        rest = parts.pop()
        lines.push(...parts)
      }
      return [
        ["握手行还没收全", "已连接，等 READY", "可以派发任务"][lines.length],
        [
          ["第一次读到", JSON.stringify(chunks[0])],
          ["完整行", lines.join(" · ") || "无"],
          ["暂存字节", rest ? JSON.stringify(rest) : "无"],
        ],
        lines.length === 2
          ? "收到应用层的 READY。下一步才发送任务。"
          : "换到全部读完，观察未成行的字节怎样接上下一次读取。",
      ]
    },
  },
  jailer: replay("这一项去哪里调？", [
    [
      "打开 /kernel 失败",
      "检查 jail 里的路径和权限",
      [
        ["谁打开", "降权后的 Firecracker"],
        ["先核对", "进程看到的根目录和 UID/GID"],
      ],
      "宿主终端能读到文件，不能保证进程能在自己的根目录下打开它。",
    ],
    [
      "限制 CPU 时间",
      "宿主 cgroup v2",
      [
        ["控制项", "cpu.max"],
        ["核对", "进程所属控制组及其上级配置"],
      ],
      "虚机的 vCPU 数量和宿主允许它使用的 CPU 时间是两个设置。",
    ],
    [
      "选择网络命名空间",
      "调度者准备，Jailer 加入",
      [
        ["参数", "--netns"],
        ["核对", "指定的命名空间与 TAP 是否对应"],
      ],
      "加入命名空间后还要单独配置网络资源和策略。",
    ],
    [
      "按线程限制系统调用",
      "Firecracker 的 seccomp 过滤器",
      [
        ["作用对象", "不同角色的线程"],
        ["核对", "对应线程安装的过滤器"],
      ],
      "进程启动环境和线程运行期间可以使用的系统调用分别由不同的代码负责。",
    ],
  ]),
  "jailer-pid": {
    fields: [
      [
        "daemon",
        "--daemonize",
        [
          ["no", "关闭"],
          ["yes", "开启"],
        ],
      ],
      [
        "namespace",
        "--new-pid-ns",
        [
          ["no", "关闭"],
          ["yes", "开启"],
        ],
      ],
    ],
    describe({ daemon, namespace }) {
      const writer = daemon === "yes" ? "C" : "A"
      const family = daemon === "yes" ? "A → B → C" : "A"
      const child = namespace === "yes"
      const target = child ? "D" : writer
      return [
        `${target} 执行 Firecracker`,
        [
          ["进程关系", child ? `${family} → D` : family],
          ["写 PID 文件", `${writer} 写入 ${target} 的宿主 PID`],
          [
            "等待 A 退出",
            target === "A" ? "等到 Firecracker 退出" : "只等到启动进程退出",
          ],
        ],
        child
          ? "D 在新的 PID 命名空间里看到自己是 1，写文件的父进程看到的是外层编号。"
          : "写入自己当前的 PID 后，这个进程通过 exec 换成 Firecracker。",
      ]
    },
  },
  snapshot: {
    fields: [
      [
        "order",
        "保存顺序",
        [
          ["device", "先设备"],
          ["kvm", "先 KVM"],
        ],
      ],
      [
        "irq",
        "收尾时需要中断吗？",
        [
          ["yes", "需要"],
          ["no", "已抑制"],
        ],
      ],
    ],
    describe({ order, irq }) {
      const needed = irq === "yes"
      const saved = needed && order === "device"
      const lost = needed && !saved
      return [
        lost
          ? "漏掉一条待处理中断"
          : needed
            ? "中断被保存"
            : "这次没有中断要保存",
        [
          ["完成队列", "含本次完成记录"],
          ["中断控制器", saved ? "含待处理中断" : "不含这条中断"],
        ],
        lost
          ? "KVM 已经保存，设备随后才发中断。客体恢复后可能一直等不到这次通知。"
          : needed
            ? "先让设备处理最后一条完成记录，再保存 KVM，此时就能记录它产生的中断。"
            : "这次没有暴露保存顺序的问题。换一个需要通知的请求再试。",
      ]
    },
  },
})
