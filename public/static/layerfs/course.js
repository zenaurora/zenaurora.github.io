const article = document.querySelector('article[data-url^="/blog/layerfs"]')
const book = "/blog/layerfs"
const progressKey = "layerfs-course:completed:v1"

function element(tag, text, className) {
  const item = document.createElement(tag)
  if (text) item.textContent = text
  if (className) item.className = className
  return item
}

function button(text, onClick) {
  const item = element("button", text)
  item.type = "button"
  item.addEventListener("click", onClick)
  return item
}

// Read the current state on back navigation and before writing from another tab.
function completedLessons() {
  try {
    return new Set(JSON.parse(localStorage.getItem(progressKey) || "[]"))
  } catch {
    return null
  }
}

function readingProgress() {
  const page = article.dataset.url
  if (!completedLessons()) return
  const bar = element("div", null, "lfs-progress")
  const note = element("small", "进度仅保存在此浏览器")
  const toggle = button("", () => {
    const done = completedLessons()
    if (!done) return
    if (done.has(page)) done.delete(page)
    else done.add(page)
    try {
      localStorage.setItem(progressKey, JSON.stringify([...done]))
      refresh()
    } catch {
      note.textContent = "当前浏览器无法保存进度"
    }
  })
  const links = [...document.querySelectorAll(".series-index li a")]
  if (page === book) article.querySelector("prose-content").prepend(bar)
  else {
    bar.append(toggle, note)
    article.querySelector("prose-content > hr:last-of-type")?.before(bar)
  }
  function refresh() {
    const done = completedLessons()
    if (!done) return
    if (page !== book) {
      const read = done.has(page)
      toggle.textContent = read ? "✓ 已读，点击撤销" : "标记本课已读"
      toggle.setAttribute("aria-pressed", String(read))
      return
    }
    const remaining = links.filter((link) => {
      const read = done.has(link.pathname.replace(/\/$/, ""))
      const title = link.querySelector(".series-index__title")
      title.querySelector(".lfs-read")?.remove()
      if (read) title.append(element("small", "已读", "lfs-read"))
      return !read
    })
    bar.replaceChildren()
    if (links.length === remaining.length) return
    bar.append(
      element(
        "span",
        "已读 " + (links.length - remaining.length) + " / " + links.length,
      ),
    )
    if (remaining.length) {
      const next = element(
        "a",
        "继续阅读 → " +
          remaining[0].querySelector(".series-index__title").textContent,
      )
      next.href = remaining[0].href
      bar.append(next)
    }
  }
  refresh()
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) refresh()
  })
  window.addEventListener("storage", (event) => {
    if (!event.key || event.key === progressKey) refresh()
  })
}

// Narrow screens use each column heading beside its corresponding cell.
function labelColumns() {
  for (const table of article.querySelectorAll("prose-content table")) {
    const labels = Array.from(
      table.querySelectorAll("thead th"),
      (th) => th.textContent,
    )
    if (labels.length !== 4) continue
    for (const row of table.tBodies[0].rows) {
      for (const [i, cell] of [...row.cells].entries())
        cell.dataset.heading = labels[i]
    }
    table.classList.add("lfs-records")
  }
}

function stepper(host, label, steps, render) {
  let index = 0
  const caption = element("div", null, "lfs-caption")
  const count = element("span")
  caption.append(element("strong", label), count)
  const body = element("div", null, "lfs-body")
  body.setAttribute("aria-live", "polite")
  const controls = element("div", null, "lfs-buttons")
  const back = button("← 上一步", () => show(index - 1))
  const forward = button("下一步 →", () => show(index + 1))
  const reset = button("重置", () => show(0))
  controls.append(back, forward, reset)
  host.prepend(caption)
  host.append(body, controls)
  function show(i) {
    index = Math.max(0, Math.min(i, steps.length - 1))
    count.textContent = index + 1 + " / " + steps.length
    back.disabled = index === 0
    forward.disabled = index === steps.length - 1
    reset.disabled = index === 0
    body.replaceChildren(...render(steps[index]))
  }
  show(0)
  host.hidden = false
  return () => show(index)
}

function payload(host) {
  // A gap past EOF and a valid zero must be drawn differently.
  const steps = [
    ["读取基底", "ABCDEFGH", "BBBBBBBB", "8 个字节全部来自原根。"],
    [
      "第 4 代写 xy",
      "ABxyEFGH",
      "BB44BBBB",
      "只覆盖两个字节。其余位置还要从原根取得。",
    ],
    [
      "捕获第 4 代",
      "ABxyEFGH",
      "BB44BBBB",
      "第 5 代开始接收新写，刚才的八字节版本已封存。",
    ],
    [
      "截短为 4",
      "ABxy",
      "BB44",
      "灰色位置在 EOF 之后。这时读它们连一个零字节也得不到。",
    ],
    [
      "扩展到 8",
      "ABxy0000",
      "BB44----",
      "继承上限仍是 4。右边四格现在是能读出的零字节，EFGH 没有复活。",
    ],
    [
      "第 5 代写 Z",
      "ABxy00Z0",
      "BB44--5-",
      "只有偏移 6 改变。第 4 代的捕获结果里仍是字母 G。",
    ],
    [
      "安装第 4 代",
      "ABxy00Z0",
      "BBBB--5-",
      "xy 的来源变成新基底。挂载的字节保持原样，第 5 代仍遮住后半段。",
    ],
  ]
  const labels = { B: "基底", 4: "代 4", 5: "代 5", "-": "补零" }
  stepper(
    host,
    "每个字节从哪一层来",
    steps,
    ([action, value, sources, why]) => {
      const row = element("div", null, "lfs-bytes")
      for (let i = 0; i < 8; i++) {
        const cell = element("div")
        cell.dataset.origin = sources[i] ?? "end"
        cell.append(
          element("small", String(i)),
          element("b", value[i] ?? "·"),
          element("small", labels[sources[i]] ?? "EOF"),
        )
        row.append(cell)
      }
      return [element("strong", action), row, element("p", why)]
    },
  )
}

function capture(host) {
  const choice = element("div", null, "lfs-options")
  let early = false
  function setOrder(value) {
    early = value
    before.setAttribute("aria-pressed", String(early))
    after.setAttribute("aria-pressed", String(!early))
    repaint()
  }
  const before = button("14 在捕获前写入", () => setOrder(true))
  const after = button("14 在捕获后写入", () => setOrder(false))
  choice.append(before, after)
  host.append(choice)
  const phases = [
    "初始绑定",
    "写入 12",
    "捕获前后",
    "构造候选",
    "发布到 blue",
    "安装新根",
    "发布到 main",
  ]
  const repaint = stepper(host, "改变第二次写入的时机", phases, (action) => {
    const i = phases.indexOf(action)
    const saved = early ? 14 : 12
    const mounted = i === 0 ? 10 : i === 1 ? 12 : 14
    const values = [
      ["挂载可见", mounted],
      ["封存代", i >= 2 && i < 5 ? saved : "—"],
      ["本地基底", i >= 5 ? saved : 10],
      ["blue", i >= 4 ? saved : 10],
      ["main", i >= 6 ? saved : 10],
    ]
    const row = element("div", null, "lfs-roots")
    for (const [label, value] of values) {
      const cell = element("div")
      cell.dataset.value = value
      cell.append(element("small", label), element("b", String(value)))
      row.append(cell)
    }
    const why = [
      "挂载、分支与主线都从 10 开始。假定没有别的写者、缓存延迟或冲突。",
      "12 已在 Overlay 中发布，其他人从分支读到的仍是 10。",
      early
        ? "14 先进入同一代，随后封存。因此捕获结果也是 14。"
        : "先封存 12，再把 14 写进新代。此时挂载和捕获结果已经不同。",
      "构造只读取封存的 " + saved + "。生成了对象，历史还没推进。",
      "blue 已经前进到 " + saved + "。安装尚未发生，工作区的基底仍是 10。",
      early
        ? "安装 14，封存代退休。没有后写，工作区干净。"
        : "基底换成 12。新一代的 14 继续生效，工作区仍有未提交的改动。",
      early
        ? "主线发布的是 14。"
        : "主线发布的是分支里的 12。要让主线也得到 14，还得再提交一次并发布。",
    ]
    return [element("strong", action), row, element("p", why[i])]
  })
  setOrder(false)
}

if (article) {
  const bytes = article.querySelector("[data-lfs-payload]")
  const timeline = article.querySelector("[data-lfs-capture]")
  if (bytes) payload(bytes)
  if (timeline) capture(timeline)
  labelColumns()
  readingProgress()
}
