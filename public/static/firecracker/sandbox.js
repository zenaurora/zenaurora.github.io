// Two attempts at one read-only job. Each action is one atomic host decision.
// Like the accompanying SQLite exercise, transport and VM execution are outside the model.
function mountJob(root) {
  const button = (action) => root.querySelector(`[data-action="${action}"]`)
  const log = root.querySelector(".fc-reply samp")
  const headline = root.querySelector("strong")
  const note = root.querySelector("p")
  const [active, result, retired] = root.querySelectorAll("dd")
  let attempt
  let saved
  let pending

  function show(event, title, text) {
    log.textContent = event
    headline.textContent = title
    note.textContent = text
    active.textContent = "第 " + attempt + " 轮"
    result.textContent = saved ? "build" : "尚未提交"
    retired.textContent = pending.length
      ? pending.map((i) => "第 " + i + " 轮").join("、")
      : "无"
    button("submit2").disabled = attempt < 2
    button("cleanup").disabled = !pending.length
  }

  function reset() {
    attempt = 1
    saved = false
    pending = []
    show(
      "RUN · J7 / 1",
      "第一轮正在读文件",
      "任选一件事先到。第一次成功提交时，实验会故意丢掉发给 Agent 的确认。",
    )
  }

  function submit(id) {
    if (id !== attempt) {
      show(
        "STALE",
        "旧轮次的结果被拒绝",
        "任务号相同，但第一轮的提交资格已经失效。当前记录不会改变。",
      )
    } else if (saved) {
      show(
        "COMMITTED",
        "补发同一份确认",
        "同一轮重发了相同的结果。数据库里仍然只有一份，不会重复安排回收。",
      )
    } else {
      saved = true
      pending.push(id)
      show(
        "COMMITTED · 回信丢失",
        "结果已保存",
        "Agent 没收到确认。试试让同一轮再提交一次，或者触发第一轮的超时处理。",
      )
    }
  }

  function timeout() {
    if (saved || attempt !== 1) {
      show(
        "NO_RETRY",
        "这次超时不用再派任务",
        saved
          ? "已有结果。即使确认丢了，宿主也能查到它。"
          : "已经进入第二轮。第一轮的定时器不能再换一次。",
      )
      return
    }
    pending.push(1)
    attempt = 2
    show(
      "RETRY · J7 / 2",
      "第二轮取得提交资格",
      "第一轮仍可能把消息送回来。点「提交第一轮」，看看旧消息能不能写入。",
    )
  }

  button("submit1").addEventListener("click", () => submit(1))
  button("submit2").addEventListener("click", () => submit(2))
  button("timeout").addEventListener("click", timeout)
  button("cleanup").addEventListener("click", () => {
    const id = pending.shift()
    show(
      "RELEASED · J7 / " + id,
      "已确认回收第 " + id + " 轮",
      "只更新这一轮的资源记录。已有的任务结果仍保存在宿主。",
    )
  })
  button("reset").addEventListener("click", reset)
  reset()
  root.hidden = false
}
document.querySelectorAll("[data-fc-job]").forEach(mountJob)
