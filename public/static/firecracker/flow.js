const steps = [
  [
    "管理请求",
    "按下开机键",
    ["console", "宿主控制程序", "PUT /actions"],
    ["port", "管理 API", "InstanceStart"],
    ["config", "VMM", "内核、根盘、内存"],
    "Firecracker 进程已经在运行。收到开机请求后，它才按配置组装虚机。",
  ],
  [
    "执行指令",
    "客体 Linux 开始启动",
    ["cpu", "vCPU 线程", "KVM_RUN"],
    ["chip", "宿主 KVM", "硬件虚拟化"],
    ["kernel", "客体 Linux", "挂载根文件系统"],
    "此时虚机可以是 Running，客体里的 SSH 服务还在启动。",
  ],
  [
    "数据读取",
    "第一次读 plan.md",
    ["console", "客体中的 head", "/work/plan.md"],
    ["tree", "客体文件系统", "ext4 查找数据块"],
    ["queue", "virtio-blk 驱动", "把请求放入队列"],
    "假设文件数据不在客体缓存里。到了块设备，请求头里只需要扇区位置等信息。",
  ],
  [
    "数据读取",
    "把扇区换算成镜像偏移",
    ["queue", "virtqueue", "起始扇区 2048"],
    ["config", "Firecracker 块后端", "读 4 KiB"],
    ["disk", "宿主镜像文件", "偏移 1 MiB"],
    "示例中每扇区 512 字节。宿主读的是 rootfs.ext4 中的一段字节。",
  ],
  [
    "数据返回",
    "终端显示第一行",
    ["config", "块设备后端", "写入客体缓冲区"],
    ["memory", "客体 Linux", "收取已完成的请求"],
    ["output", "客体中的 head", "打印第一行"],
    "队列记录请求已完成，文件内容放在缓冲区里。管理 API 没有转发文件数据。",
  ],
  [
    "数据读取",
    "同一条命令，再读一次",
    ["console", "客体中的 head", "/work/plan.md"],
    ["memory", "客体页缓存", "数据页仍然有效"],
    ["output", "客体中的 head", "打印第一行"],
    "这一次，客体内核可以直接交回所需的字节，省去虚拟磁盘的往返。",
  ],
  [
    "管理请求",
    "暂停客体执行",
    ["console", "宿主控制程序", "PATCH /vm"],
    ["port", "API 与 VMM", "请求暂停"],
    ["paused", "vCPU", "暂停执行"],
    "虚机里的 SSH 命令会等到超时。宿主上的 Firecracker 进程仍在运行。",
  ],
  [
    "状态查询",
    "谁回答了 Paused？",
    ["console", "宿主控制程序", "GET /"],
    ["port", "Firecracker", "宿主上的管理 API"],
    ["paused", "返回的虚机状态", "Paused"],
    "回答来自宿主。整条查询路径都不需要让客体执行一条指令。",
  ],
]
const path = (d, c = "bind") => '<path class="fc-' + c + '" d="' + d + '"/>'
const rect = (x, y, w, h, c = "bind", r = 2) =>
  '<rect class="fc-' +
  c +
  '" x="' +
  x +
  '" y="' +
  y +
  '" width="' +
  w +
  '" height="' +
  h +
  '" rx="' +
  r +
  '"/>'
const repeat = (n, f) => Array.from({ length: n }, (_, i) => f(i)).join("")
const board =
  path("M0 88h124l2 4H2ZM124 0l2 4v88l-2-4Z", "fill") + rect(0, 0, 124, 88)
const term =
  board +
  path("M0 17H124", "rule") +
  repeat(3, (i) => rect(8 + 10 * i, 6, 5, 5, i === 0 ? "pick" : "fill", 2.5))
const chip =
  repeat(7, (i) =>
    path("M" + (23 + i * 13) + " 0v10M" + (23 + i * 13) + " 78v10", "bind"),
  ) +
  repeat(5, (i) => path("M4 " + (18 + i * 13) + "h10m96 0h10", "bind")) +
  rect(14, 11, 96, 70, "fill", 6) +
  rect(14, 8, 96, 70, "bind", 6)
const symbols = {
  console:
    term +
    path("M12 31l9 8-9 8M29 46h40", "strong") +
    path("M12 62h78M12 73h45", "rule"),
  output:
    term +
    rect(11, 29, 102, 14, "pick") +
    path("M16 36h66M12 55l7 6-7 6M27 67h9", "strong"),
  config:
    board +
    repeat(
      3,
      (i) =>
        path("M14 " + (20 + 23 * i) + "h96", "rule") +
        rect([37, 78, 55][i], 13 + 23 * i, 13, 14, "pick", 3),
    ),
  kernel:
    board +
    rect(10, 9, 48, 26, "fill") +
    rect(66, 9, 48, 26, "fill") +
    rect(10, 47, 104, 31, "pick") +
    path("M34 35v12m56-12v12M24 62h15m9 0h28m9 0h15", "strong"),
  chip:
    chip +
    rect(29, 20, 66, 46, "pick", 4) +
    path("M40 34h16v18H40ZM68 34h16v18H68Z", "strong"),
  cpu:
    chip +
    rect(27, 21, 30, 44, "pick") +
    rect(67, 21, 30, 44, "pick") +
    path("M37 34l11 9-11 9M77 34l11 9-11 9", "strong"),
  paused: chip + rect(43, 25, 12, 36, "pick") + rect(69, 25, 12, 36, "pick"),
  port:
    rect(2, 12, 33, 66, "fill", 5) +
    rect(89, 12, 33, 66, "fill", 5) +
    rect(2, 9, 33, 66, "bind", 5) +
    rect(89, 9, 33, 66, "bind", 5) +
    repeat(
      3,
      (i) =>
        rect(11, 17 + i * 20, 16, 10, i === 1 ? "pick" : "fill") +
        rect(97, 17 + i * 20, 16, 10, i === 1 ? "pick" : "fill"),
    ) +
    path("M27 42h70M85 33l12 9-12 9", "strong"),
  tree:
    board +
    path("M61 23v13M23 56V36h78v20M61 36v20", "bind") +
    rect(42, 6, 38, 18, "fill") +
    repeat(3, (i) => rect(9 + i * 38, 55, 28, 23, i === 1 ? "pick" : "fill")) +
    path("M54 63h14m-14 7h9", "strong"),
  queue:
    repeat(
      3,
      (i) =>
        rect(5, 6 + i * 29, 114, 20, "fill") +
        rect(5, 3 + i * 29, 114, 20, i === 0 ? "pick" : "bind") +
        path("M29 " + (3 + i * 29) + "v20m49-20v20", "rule"),
    ) + path("M12 13h10m14 0h32m20 0h20", "strong"),
  memory:
    board +
    repeat(4, (i) =>
      repeat(3, (j) =>
        rect(
          8 + 28 * i,
          7 + 26 * j,
          23,
          20,
          (i === 1 || i === 2) && j === 1 ? "pick" : "fill",
        ),
      ),
    ) +
    path("M41 43h41", "strong"),
  disk:
    repeat(
      3,
      (i) =>
        '<g transform="translate(0 ' +
        (52 - i * 22) +
        ')">' +
        rect(0, 0, 124, 32, "fill", 5) +
        rect(0, 0, 124, 28, i === 2 ? "bind" : "fill", 5) +
        repeat(6, (j) =>
          rect(9 + j * 18, 7, 14, 14, i === 2 && j === 2 ? "pick" : "bind"),
        ) +
        "</g>",
    ) + path("M48 14h8", "strong"),
}

function mountFlow(root) {
  root.innerHTML = `
    <div class="fc-controls">
      <button type="button">上一步</button>
      <span></span>
      <button type="button">下一步</button>
    </div>
    <div class="fc-step" aria-live="polite" aria-atomic="true"></div>`
  const [previous, next] = root.querySelectorAll("button")
  const count = root.querySelector(".fc-controls span")
  const step = root.querySelector(".fc-step")
  let current = 0
  function show(index) {
    current = index
    const [group, title, from, via, to, explanation] = steps[index]
    previous.disabled = index === 0
    next.textContent = index === steps.length - 1 ? "再看一遍" : "下一步"
    count.textContent = `${index + 1} / ${steps.length}`
    root.dataset.route = group.startsWith("数据") ? "io" : "vm"
    const route = [from, via, to]
      .map(
        ([icon, name, action]) => `
      <div class="fc-node">
        <svg viewBox="0 0 186 104" aria-hidden="true">
          <g transform="matrix(1 .25 -.55 .68 55 5)">${symbols[icon]}</g>
        </svg>
        <div>${name}<small>${action}</small></div>
      </div>`,
      )
      .join('<span class="fc-arrow" aria-hidden="true">→</span>')
    step.innerHTML = `
      <strong><small>${group}</small>${title}</strong>
      <div class="fc-route">${route}</div>
      <p>${explanation}</p>`
  }
  previous.addEventListener("click", () => show(current - 1))
  next.addEventListener("click", () => show((current + 1) % steps.length))
  show(0)
  root.hidden = false
}

document.querySelectorAll("[data-fc-flow]").forEach(mountFlow)
