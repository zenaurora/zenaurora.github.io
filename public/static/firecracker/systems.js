import { mountLabs } from "./lab.js"

// Small, independent models for the Firecracker concept articles. Each change
// starts from the initial conditions stated immediately above the exercise.
const depth = [
  ["4", "4 KiB，四级"],
  ["3", "2 MiB，三级"],
]

mountLabs({
  paging: {
    fields: [
      ["guest", "客体页大小", depth],
      ["nested", "第二阶段页大小", depth],
    ],
    describe({ guest, nested }) {
      const tableReads = Number(guest) * (Number(nested) + 1)
      const total = tableReads + Number(nested)
      return [
        `共取 ${total} 个页表项`,
        [
          ["找到客体表项", `${guest} × (${nested} + 1) = ${tableReads} 次`],
          ["定位最后的数据页", `再读 ${nested} 个表项`],
          ["算上最终那次读", `${total + 1} 次`],
        ],
        "每个客体页表项都要先找地址，再读内容。最后只需找到数据所在的地址就能停笔。",
      ]
    },
  },
  eventfd: {
    fields: [
      [
        "batch",
        "每发布几笔通知一次？",
        [
          ["2", "两笔"],
          ["6", "六笔"],
          ["1", "一笔"],
        ],
      ],
      [
        "mode",
        "怎样读计数器？",
        [
          ["normal", "普通"],
          ["semaphore", "信号量"],
        ],
      ],
    ],
    describe({ batch, mode }) {
      const count = 6 / Number(batch)
      const reads = mode === "normal" ? [count] : Array(count).fill(1)
      return [
        `成功读 ${reads.length} 次，队列里有 6 笔`,
        [
          ["通知寄存器写入", `${count} 次，每次写 0`],
          ["读之前的计数", String(count)],
          ["依次读回", reads.join("、")],
        ],
        "这里把计数器读到空，尚未去取描述符。再读一次会遇到 EAGAIN。",
      ]
    },
  },
  barriers: {
    fields: [
      [
        "order",
        "A 写门槛，B 复查，C 发请求，D 查门槛",
        ["CDAB", "ABCD", "ACBD", "ACDB", "CABD", "CADB"].map((order) => [
          order,
          order,
        ]),
      ],
      [
        "check",
        "设备保留 B 吗？",
        [
          ["yes", "保留复查"],
          ["no", "删掉复查"],
        ],
      ],
    ],
    describe({ order, check }) {
      const before = (a, b) => order.indexOf(a) < order.indexOf(b)
      const notify = before("A", "D")
      const seen = check === "yes" && before("C", "B")
      const missed = !seen && !notify
      return [
        missed
          ? "第八笔无人处理"
          : seen
            ? "设备自己取走第八笔"
            : "驱动的通知能叫醒设备",
        [
          [
            "实际顺序",
            [...(check === "yes" ? order : order.replace("B", ""))].join(" → "),
          ],
          ["驱动读门槛", notify ? "7，通知" : "6，省略通知"],
          [
            "设备读进度",
            check === "no" ? "没有复查" : seen ? "8，继续取" : "7，可以等",
          ],
        ],
        missed
          ? "驱动读完旧门槛才轮到设备留言，设备也没回头看。"
          : seen && notify
            ? "双方都看到了新值。多出来的通知可能让设备再查一次空队列。"
            : "至少一边看到了另一边的更新，第八笔有机会继续走。",
      ]
    },
  },
  "io-uring": {
    fields: [
      [
        "key",
        "哪一笔先完成？",
        [
          ["1", "12 号"],
          ["0", "7 号"],
        ],
      ],
      [
        "res",
        "内核返回的 res",
        [
          ["4096", "4096"],
          ["2048", "2048"],
          ["-22", "−22"],
        ],
      ],
    ],
    describe({ key, res }) {
      const head = key === "1" ? 12 : 7
      const written = Math.max(0, Number(res))
      return [
        `used[0] 里是 id = ${head}，len = ${written + 1}`,
        [
          ["user_data", `${key} → 链头 ${head}`],
          ["状态字节", res === "4096" ? "OK" : "IOERR"],
          ["num_ops", "2 → 1，可以再接一笔"],
        ],
        res === "4096"
          ? "数据写满，再加一个状态字节。"
          : written
            ? "已经写进去的 2048 字节照计，长度不够，整笔请求报错。"
            : "内核报告错误，本例只写回一个状态字节。",
      ]
    },
  },
  epoll: {
    fields: [
      [
        "mode",
        "管道的触发方式",
        [
          ["lt", "电平 LT"],
          ["et", "边沿 ET"],
        ],
      ],
      [
        "resume",
        "缓冲归还时",
        [
          ["wait", "回去等管道"],
          ["read", "直接再读"],
        ],
      ],
    ],
    describe({ mode, resume }) {
      const level = mode === "lt"
      const direct = resume === "read"
      const done = direct || level
      return [
        done ? "读到了最后一个 d" : "d 还在管道里",
        [
          ["刚读完 buil", level ? "仍报可读" : "本次提醒已取走"],
          ["等待缓冲时", level ? "一直监听可能空转" : "没有新写入"],
          [
            "缓冲归还后",
            direct
              ? "主动 read"
              : level
                ? "再见可读，调用 read"
                : "等不到新提醒",
          ],
        ],
        direct
          ? "缓冲归还本身就是一次重试的机会，无需发送端再写。"
          : level
            ? "这里假设缓冲最终能归还。缺位置时可以暂停关注读端，避免一直醒来。"
            : "只要直接再读一次，就能取到它。停下来的地方是等待事件的那一行。",
      ]
    },
  },
  "rate-limiter": {
    fields: [
      [
        "size",
        "本次请求的字节数",
        [
          ["800", "800"],
          ["1000", "1000"],
          ["1001", "1001"],
          ["2500", "2500"],
        ],
      ],
      [
        "budget",
        "此刻余额",
        [
          ["600", "600"],
          ["1000", "1000"],
        ],
      ],
    ],
    describe({ size, budget }) {
      const cost = Number(size)
      const balance = Number(budget)
      const borrow = cost > 1000
      const allowed = borrow || cost <= balance
      const wait = borrow ? cost - balance : allowed ? 0 : 100
      return [
        allowed ? "这一帧可以交付" : "这一帧先留下",
        [
          [
            "reduce 返回",
            borrow ? "OverConsumption" : allowed ? "Success" : "Failure",
          ],
          ["扣完剩余", String(allowed ? Math.max(0, balance - cost) : balance)],
          ["定时器", wait ? `${wait} ms 后唤醒` : "不用设置"],
        ],
        borrow
          ? `超过桶的总容量，先借 ${wait} 个令牌。每毫秒补一个，等待期间不能继续消费。`
          : allowed
            ? "这次完全付得起，不影响下一次尝试。"
            : "装满就付得起。先等固定的 100 毫秒再试一次，届时仍可能不够。",
      ]
    },
  },
  cgroup: {
    fields: [
      [
        "threads",
        "同时跑满的宿主线程数",
        [
          ["1", "1"],
          ["2", "2"],
          ["4", "4"],
        ],
      ],
      [
        "quota",
        "每 100 ms 的全组预算",
        [
          ["100", "100 ms"],
          ["200", "200 ms"],
        ],
      ],
    ],
    describe({ threads, quota }) {
      const running = Math.min(100, Number(quota) / Number(threads))
      const used = running * Number(threads)
      return [
        `连续并行约 ${running} ms`,
        [
          ["cpu.max", `${Number(quota) * 1000} 100000`],
          ["组内 CPU 时间", `${threads} × ${running} = ${used} ms`],
          ["周期里还要等", `${100 - running} ms`],
        ],
        used < Number(quota)
          ? "线程只有一条。即使还有余额，也没法同时在两颗 CPU 上运行。"
          : "这里按连续满负载估算，暂时忽略实际调度的时间片和父组限制。",
      ]
    },
  },
  cow: {
    fields: [
      [
        "machines",
        "已读过这一页的虚机",
        [
          ["2", "2 台"],
          ["4", "4 台"],
          ["100", "100 台"],
        ],
      ],
      [
        "writers",
        "写过同一位置的虚机",
        [
          ["none", "都没写"],
          ["one", "只有甲"],
          ["all", "全部"],
        ],
      ],
    ],
    describe({ machines, writers }) {
      const n = Number(machines)
      const copies = writers === "all" ? n : writers === "one" ? 1 : 0
      const pages = copies + (copies < n ? 1 : 0)
      return [
        `还在映射的物理页共 ${pages} 张`,
        [
          ["仍用原文件页", `${n - copies} 台`],
          ["私有页", `${copies} 张`],
          ["RSS 之和", `${n * 4} KiB`],
          ["PSS 之和", `${pages * 4} KiB`],
        ],
        n === copies
          ? "原文件页即使还留在页缓存里，这些映射也不再指向它。"
          : "所有没写过的虚机合起来只摊一张文件页，每个写过的进程另有一张私有页。",
      ]
    },
  },
  idempotency: {
    fields: [
      [
        "ack",
        "通知服务第一次提交后",
        [
          ["got", "收到确认"],
          ["lost", "丢掉确认"],
        ],
      ],
      [
        "dedup",
        "通知服务怎样处理？",
        [
          ["no", "每次追加"],
          ["yes", "按事件号去重"],
        ],
      ],
    ],
    describe({ ack, dedup }) {
      const attempts = ack === "lost" ? 2 : 1
      const entries = dedup === "yes" ? 1 : attempts
      return [
        `通知栏里有 ${entries} 条 build`,
        [
          ["任务结果", "1 份"],
          ["发件箱", "1 行，最终 sent = 1"],
          ["投递 J7:done", `${attempts} 次`],
        ],
        attempts === 1
          ? "第一次就拿到确认，两种实现看不出区别。"
          : entries === 1
            ? "第二次认出同一事件，正文相同，直接确认此前的处理。"
            : "第一条已经提交。发送端还没记为已发，重试又追加了一条。",
      ]
    },
  },
})
