// 只回放文章的三个顺序。Bob 只改变 region，Alice 封存 12，后写 14。
function replay(slot, unchecked) {
  let head = { id: 0, limit: "10", note: "old", region: "cn" }
  let base = head
  const rows = []
  const values = (tree) => [tree.limit, tree.note, tree.region].join("  ")
  const remember = (label, actor = "alice") => {
    rows.push({
      label,
      actor,
      branch: "H" + head.id + " · " + values(head),
      base: "H" + base.id,
      local: values({ ...base, limit: "14", note: "−" }),
    })
  }
  const bob = () => {
    head = { ...head, id: head.id + 1, region: "us" }
    remember("Bob 提交 region", "bob")
  }

  remember("Alice 后写 14")
  if (slot === 0) bob()
  const seen = head
  const merged = { ...seen, limit: "12", note: "−" }
  remember("Alice 从 H" + seen.id + " 准备")
  if (slot === 1) bob()

  if (head.id !== seen.id && !unchecked) {
    remember("Alice 被拒，折回", "stopped")
    return [rows, "HeadMoved。Alice 的候选基于 H0，分支已经到 H1。她保住了 14 和删除操作，Bob 的 us 也还在。"]
  }

  const receipt = { ...merged, id: head.id + 1 }
  head = receipt
  remember("Alice 发布 H" + head.id, unchecked ? "stopped" : "alice")
  if (slot === 2) bob()
  base = receipt
  remember("Alice 安装 H" + base.id)

  if (unchecked) {
    return [rows, "丢失更新。看分支一列，H1 中的 us 被 H2 换回 cn。Alice 没编辑过 region，却把旧内容一起写了回去。"]
  }
  if (slot === 0) {
    return [rows, "Alice 准备时看到了 H1。她保留了 us，只有安装 H2 后，自己的工作区才跟着显示 us。"]
  }
  return [rows, "Alice 安装自己的 H1。Bob 随后发布的 H2 已含 us。两个提交都成功，Alice 的本地基底仍是 H1。"]
}

function mount(host) {
  const element = (tag, text) => {
    const el = document.createElement(tag)
    if (text !== undefined) el.textContent = text
    return el
  }
  const caption = element("figcaption", "把 Bob 的提交放到 Alice 的哪一步？")
  const choices = element("div")
  choices.className = "lfs-slots"
  choices.setAttribute("role", "group")
  choices.setAttribute("aria-label", "Bob 提交的时刻")
  const buttons = ["① 准备前", "② 准备后，发布前", "③ 发布后，安装前"].map((name, i) => {
    const b = element("button", name)
    b.type = "button"
    b.addEventListener("click", () => show(i, false))
    choices.append(b)
    return b
  })
  const bypass = element("button")
  bypass.type = "button"
  bypass.className = "lfs-compare"
  bypass.addEventListener("click", () => show(1, bypass.getAttribute("aria-pressed") !== "true"))
  const table = element("table")
  const heading = table.createTHead().insertRow()
  for (const title of ["事件", "分支 team", "A 的基底", "A 读到的内容"]) {
    const th = element("th", title)
    th.scope = "col"
    heading.append(th)
  }
  const body = table.createTBody()
  const result = element("p")
  result.setAttribute("role", "status")
  const legend = element("small", "读数从左到右为 limit、note、region。减号表示文件不存在。")
  function show(slot, unchecked) {
    buttons.forEach((b, i) => b.setAttribute("aria-pressed", String(i === slot)))
    bypass.hidden = slot !== 1
    bypass.textContent = unchecked ? "恢复版本检查" : "试着去掉版本检查"
    bypass.setAttribute("aria-pressed", String(unchecked))
    const [rows, why] = replay(slot, unchecked)
    body.replaceChildren()
    for (const item of rows) {
      const row = body.insertRow()
      row.dataset.actor = item.actor
      for (const value of [item.label, item.branch, item.base, item.local]) {
        row.insertCell().textContent = value
      }
    }
    result.textContent = why
  }
  host.replaceChildren(caption, choices, bypass, legend, table, result)
  show(1, false)
  host.hidden = false
}

const host = document.querySelector("[data-lfs-interleave]")
if (host) mount(host)
