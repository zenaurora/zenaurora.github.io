// One process, valid machine and drive settings, no boot source yet.
// Keep only the last three InstanceStart results. GET and configuration
// have their own responses and must not count towards the sequence.
function mountStart(root) {
  const trace = root.querySelector(".fc-trace samp")
  const response = root.querySelector(".fc-reply samp")
  const title = root.querySelector(".fc-reply strong")
  const note = root.querySelector(".fc-reply p")
  let phase
  const history = []

  function show(status, heading, detail) {
    response.textContent = status
    title.textContent = heading
    note.textContent = detail
  }

  function reset() {
    phase = "missing"
    history.length = 0
    trace.textContent = "暂无"
    show(
      "PUT /actions · InstanceStart",
      "还缺一份内核配置",
      "先试着开机，看看 Firecracker 会不会丢掉已经配好的根磁盘。",
    )
  }

  function start() {
    const status = phase === "configured" ? 204 : 400
    history.push(status)
    if (history.length > 3) history.shift()
    trace.textContent = history.join(" → ")
    const reply = `PUT /actions · ${status}`
    if (phase === "missing") {
      show(
        reply,
        "没找到启动源",
        "组装停在 MissingKernelConfig。根磁盘配置还在。查一下状态，再补上启动源。",
      )
    } else if (phase === "configured") {
      phase = "running"
      show(
        reply,
        "两条 vCPU 线程都确认了恢复",
        "开机前的循环结束了。再发一次同样的请求，猜猜谁会回答？",
      )
    } else {
      show(
        reply,
        "运行期控制器拒绝了重复开机",
        "这次根本没进组装函数。查一下状态，原来的虚机怎么样了？",
      )
    }
  }

  function configure() {
    if (phase === "running") {
      show(
        "PUT /boot-source · 400",
        "已经开过机了",
        "运行期不能重新配置启动源。要从头做练习，可以点重置。",
      )
      return
    }
    phase = "configured"
    show(
      "PUT /boot-source · 204",
      "内核文件已经打开",
      "这次成功的是配置请求。客体还没运行，试试开机。",
    )
  }

  function query() {
    const running = phase === "running"
    show(
      "GET / · 200",
      running ? 'state = "Running"' : 'state = "Not started"',
      running
        ? "虚机在运行。要判断 Agent 是否准备好，还得向它确认。"
        : phase === "configured"
          ? "启动源已配好。现在可以开机了。"
          : "进程还在等配置。这时可以补上启动源。",
    )
  }

  for (const [action, handler] of Object.entries({
    start,
    configure,
    query,
    reset,
  })) {
    root
      .querySelector(`[data-action="${action}"]`)
      .addEventListener("click", handler)
  }
  reset()
  root.hidden = false
}

document.querySelectorAll("[data-fc-start]").forEach(mountStart)
