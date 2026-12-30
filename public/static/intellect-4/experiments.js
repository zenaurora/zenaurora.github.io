// Self-contained examples. Only the benchmark comparison reads published scores.
function node(tag, text, className) {
  const el = document.createElement(tag)
  if (text != null) el.textContent = text
  if (className) el.className = className
  return el
}

function output(root) {
  const result = node("div", "", "i4-result")
  result.setAttribute("role", "status")
  root.append(result)
  return result
}

function choices(root, labels, update) {
  const controls = node("div", "", "i4-choices")
  const buttons = labels.map((label, index) => {
    const button = node("button", label)
    button.type = "button"
    button.onclick = () => {
      buttons.forEach((b, i) => b.setAttribute("aria-pressed", String(i === index)))
      update(index)
    }
    controls.append(button)
    return button
  })
  root.prepend(controls)
  buttons[0].click()
}

function state(root) {
  const examples = [
    ["读完日志", "用户请求和历史消息", "原内核 · 有 rows", "打印出三行。"],
    ["压缩上下文", "系统提示和交接摘要", "原内核 · 有 rows", "仍能打印出三行。摘要告诉模型该读哪个变量。"],
    ["再重启内核", "仍有交接摘要", "新内核 · 无 rows", "NameError。重新打开 requests.log，给 rows 赋值。"],
    ["换子 Agent", "父 Agent 交来的任务", "独立内核 · 无 rows", "NameError。父 Agent 的变量没有跟着任务一起传过来。"],
  ]
  const labels = ["模型本轮读到", "执行代码的地方", "共享工作区"]
  const diagram = node("div", "", "i4-state")
  const values = labels.map(label => {
    const row = node("div")
    const value = node("span")
    row.append(node("b", label), value)
    diagram.append(row)
    return value
  })
  root.append(diagram, node("div", 'print("".join(rows[:3]), end="")', "i4-command"))
  const result = output(root)
  choices(root, examples.map(e => e[0]), i => {
    const [, prompt, kernel, message] = examples[i]
    values[0].textContent = prompt
    values[1].textContent = kernel
    values[1].classList.toggle("i4-warn", i > 1)
    values[2].textContent = "requests.log"
    result.textContent = message
  })
}

function kv(root) {
  const stages = ["最初输入", "工具调用", "工具结果"]
  const lengths = [29, 20, 28]
  const strip = node("div", "", "i4-strip")
  const cells = stages.map((label, i) => {
    const segment = node("div")
    segment.style.flex = String(lengths[i])
    segment.append(node("span", label), node("strong", lengths[i]), node("span"))
    strip.append(segment)
    return segment
  })
  root.append(node("b", "第二轮预填充 · 共 77 个位置"), strip)
  const result = output(root)
  choices(root, ["单向", "双向", "缓存全失效"], index => {
    const sources = [
      ["本地命中", "重新算", "新算"],
      ["本地命中", "读回来", "新算"],
      ["重新算", "重新算", "新算"],
    ][index]
    let compute = 0
    cells.forEach((cell, i) => {
      const reused = sources[i] === "本地命中" || sources[i] === "读回来"
      cell.classList.toggle("i4-reuse", reused)
      cell.lastChild.textContent = sources[i]
      if (!reused) compute += lengths[i]
    })
    result.textContent = "复用 " + (77 - compute) + " 个位置，计算 " + compute + " 个位置。"
  })
}

async function scores(root) {
  // This fixed CSV contains no quoted fields or embedded commas.
  const response = await fetch("/static/intellect-4/table6.csv")
  if (!response.ok) throw Error("table6.csv")
  const rows = (await response.text()).trim().split(/\r?\n/).slice(1).map(line => {
    const [name, , unit, ...rest] = line.split(",")
    const scores = rest.map(Number)
    const scale = unit === "%" ? 1 : unit === "log-skill" ? 100 / Math.max(...scores) : 100
    return { name, scores: scores.map(x => x * scale) }
  })
  const label = node("label", "暂时不计哪一项？")
  const select = node("select")
  select.add(new Option("全部计入", "-1"))
  rows.forEach(({ name }, i) => select.add(new Option(name, String(i))))
  label.append(select)
  root.append(label)
  const results = [5, 2].map((column, index) => {
    const row = node("div", "", "i4-mean")
    const value = node("strong")
    row.append(node("span", ["INTELLECT-4", "Inkling 2 Small"][index]), value)
    root.append(row)
    return { column, value }
  })
  const result = output(root)
  function draw() {
    const selected = rows.filter((_, i) => i !== Number(select.value))
    const [a, b] = results.map(({ column, value }) => {
      const score = selected.reduce((sum, row) => sum + row.scores[column], 0) / selected.length
      value.textContent = score.toFixed(2)
      return score
    })
    result.textContent = selected.length + " 项等权平均，" + (a > b ? "INTELLECT-4" : "Inkling 2 Small") +
      " 领先 " + Math.abs(a - b).toFixed(2) + " 分。"
  }
  select.onchange = draw
  draw()
}

function center(root) {
  const label = node("label", "数字 2 的采样概率 ")
  const value = node("b")
  const slider = node("input")
  Object.assign(slider, { type: "range", min: 1, max: 20, value: 10 })
  label.append(value, slider)
  root.append(label)
  const table = node("table")
  const heading = table.createTHead().insertRow()
  for (const text of ["数字", "采样 q", "重算 p", "比值", "保留"]) heading.append(node("th", text))
  const body = table.createTBody()
  root.append(table)
  const result = output(root)
  function draw() {
    const n = slider.valueAsNumber
    value.textContent = n + "%"
    slider.setAttribute("aria-valuetext", n + "%")
    const q = [50, 50 - n, n]
    const p = [40, 59, 1]
    let bias = 0
    body.replaceChildren()
    p.forEach((x, i) => {
      const ratio = x / q[i]
      const keep = ratio >= 0.2 && ratio <= 5
      if (keep) bias += x / 100 * (Number(i === 2) - 0.01)
      const row = body.insertRow()
      if (!keep) row.className = "i4-warn"
      for (const text of [["1", "0", "2"][i], q[i] + "%", x + "%", +ratio.toFixed(3), keep ? "是" : "否"]) {
        row.insertCell().textContent = text
      }
    })
    const raw = (p[0] / q[0]) * (-p[2] / 100)
    const signed = x => Math.abs(x) < 1e-10 ? "0" : (x > 0 ? "+" : "−") + Math.abs(x).toFixed(4)
    result.replaceChildren(node("div", "遮挡后的平均贡献 b = " + signed(bias)),
      node("strong", "抽中 1 → 居中前 " + signed(raw) + "，居中后 " + signed(raw - bias)))
  }
  slider.oninput = draw
  draw()
}

const demos = { state, kv, scores, center }
for (const root of document.querySelectorAll("[data-i4]")) {
  try {
    await demos[root.dataset.i4](root)
  } catch {
    root.textContent = "图表未能加载，可以按下文的数字手算。"
  }
}
