// These exercises are deterministic models. No VM or filesystem access.
const kvmEvents = {
  syscall: [
    "客体程序调用 read，数据已在缓存",
    "客体程序 → 客体内核 → 客体程序",
    "无须为这次调用返回",
    "客体内核能自行交回数据。单是这次系统调用，无须把控制权交给宿主用户态。",
  ],
  port: [
    "测试向未使用的端口 0xff 输出",
    "客体 OUT → KVM → 宿主测试代码",
    "退出原因是 KVM_EXIT_IO",
    "这次端口操作需要用户态处理。测试检查端口号，接着读取计时器状态。",
  ],
  mmio: [
    "读一个由用户态模拟的设备寄存器",
    "客体驱动 → KVM → Firecracker 设备模型",
    "退出原因是 KVM_EXIT_MMIO",
    "由设备模型提供寄存器值。再次进入 KVM 时，客体的这次读取才能完成。",
  ],
  notify: [
    "写入匹配已注册规则的队列通知",
    "客体驱动 → KVM → eventfd → 设备后端",
    "无须为这次通知返回",
    "KVM 触发通知。负责处理设备事件的线程可以去看队列，vCPU 线程无需先回到用户态转交它。",
  ],
}

const labs = {
  boot: {
    fields: [
      [
        "update",
        "① 怎样把 OLD 换成 NEW？",
        [
          ["rename", "改名替换"],
          ["write", "原地改写"],
        ],
      ],
      [
        "retry",
        "② 再配一次启动源吗？",
        [
          ["skip", "不重发"],
          ["ok", "重发成功"],
          ["fail", "重发失败"],
        ],
      ],
    ],
    describe({ update, retry }) {
      const current = update === "rename" ? "B" : "A"
      const held = retry === "ok" ? current : "A"
      const marker = held === current ? "NEW" : "OLD"
      const note = {
        skip: "开机时直接借用第一次配置留下的句柄。",
        ok: "第二次配置成功，保存的句柄随之更新。",
        fail: "第二次打开内核后，找不到指定的 initrd。整份新配置未能替换旧配置。",
      }
      return [
        `加载时读到 ${marker}`,
        [
          ["再次配置", { skip: "未发送", ok: "204", fail: "400" }[retry]],
          ["配置中的路径", "/kernel"],
          ["现在打开路径", `文件 ${current} · NEW`],
          ["开机沿用句柄", `文件 ${held} · ${marker}`],
        ],
        note[retry] +
          (current === "A"
            ? "文件 A 自己的内容已经改成 NEW。"
            : held === "A"
              ? "路径指向 B，旧句柄仍然指向 A。"
              : "这次打开 /kernel 找到了 B。"),
      ]
    },
  },
  vfs: {
    fields: [
      [
        "handle",
        "b 从哪里来？",
        [
          ["clone", "复制 a"],
          ["open", "独立打开"],
        ],
      ],
      [
        "save",
        "怎样保存 NEW？",
        [
          ["rename", "替换路径"],
          ["write", "原地改写"],
        ],
      ],
    ],
    describe({ handle, save }) {
      const shared = handle === "clone"
      const offset = shared ? 2 : 1
      const content = save === "rename" ? "OLD" : "NEW"
      const next = content[offset]
      return [
        `O ${shared ? "L" : "O"} → ${next} N`,
        [
          [
            "保存之前",
            shared
              ? "a、b 共用偏移，各读一次后走到 2"
              : "a、b 各有偏移，各读一次后都在 1",
          ],
          ["再读 a", `${content} 的偏移 ${offset}，读出 ${next}`],
          ["重新打开", "NEW 的偏移 0，读出 N"],
        ],
        save === "rename"
          ? "名字已经指向新文件，a 仍然引用原来的文件。"
          : "文件对象没换，a 的读写位置也没动。变的是这个位置上的内容。",
      ]
    },
  },
  kvm: {
    fields: [
      [
        "event",
        "客体做了什么？",
        Object.entries(kvmEvents).map(([key, [label]]) => [key, label]),
      ],
    ],
    describe({ event }) {
      const [, route, result, note] = kvmEvents[event]
      return [result, [["路径", route]], note]
    },
  },
  virtio: {
    fields: [
      [
        "direction",
        "客体的请求",
        [
          ["read", "读盘"],
          ["write", "写盘"],
        ],
      ],
      [
        "size",
        "数据长度",
        [
          ["4096", "4096 B"],
          ["512", "512 B"],
        ],
      ],
    ],
    describe({ direction, size }) {
      const read = direction === "read"
      const written = read ? Number(size) : 0
      return [
        `used.len = ${written + 1}`,
        [
          ["0　请求头", "客体 → 设备　16 B"],
          ["1　数据区", `客体 ${read ? "←" : "→"} 设备　${size} B`],
          ["2　状态区", "客体 ← 设备　1 B"],
        ],
        `设备写回客体的数据共 ${written} 字节，再加 1 个状态字节。磁盘上的传输量是 ${size} 字节。`,
      ]
    },
  },
}

function element(tag, text) {
  const node = document.createElement(tag)
  if (text !== undefined) node.textContent = text
  return node
}

function mount(root) {
  const { fields, describe } = labs[root.dataset.lab]
  const form = element("form")
  for (const [name, title, options] of fields) {
    const field = element("fieldset")
    field.append(element("legend", title))
    const choices = element("div")
    options.forEach(([value, label], i) => {
      const input = element("input")
      input.type = "radio"
      input.name = name
      input.value = value
      input.defaultChecked = i === 0
      const option = element("label")
      option.append(input, element("span", label))
      choices.append(option)
    })
    field.append(choices)
    form.append(field)
  }
  const result = element("div")
  result.className = "fc-result"
  result.setAttribute("aria-live", "polite")
  result.setAttribute("aria-atomic", "true")
  function render() {
    const [answer, rows, note] = describe(
      Object.fromEntries(new FormData(form)),
    )
    const trace = element("dl")
    for (const [label, value] of rows) {
      trace.append(element("dt", label), element("dd", value))
    }
    result.replaceChildren(element("strong", answer), trace, element("p", note))
  }
  form.addEventListener("change", render)
  form.addEventListener("submit", (event) => event.preventDefault())
  window.addEventListener("pageshow", render)
  root.append(form, result)
  render()
  root.hidden = false
}

document.querySelectorAll(".fc-lab[data-lab]").forEach(mount)
