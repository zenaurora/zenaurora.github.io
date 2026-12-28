// M4 study notes. All inputs except the Newton–Schulz coefficients and KV
// layout are small teaching examples. No network or model inference is needed.
const coefficients = [
  [4.732508849, -12.335020239, 8.796253262],
  [4.471004450, -7.504230597, 3.612792015],
  [3.545602705, -4.209203492, 1.447531864],
  [3.640357367, -4.583299393, 1.733817117],
  [3.640357367, -4.583299393, 1.733817117],
  [3.640357367, -4.583299393, 1.733817117],
  [3.640357367, -4.583299393, 1.733817117],
  [3.087466682, -3.887196433, 1.470488208],
  [2.379997469, -2.344821481, 0.926746169],
  [2.000000000, -1.500000000, 0.500000000],
] // MiniMax-M4 v1, table 3, https://arxiv.org/abs/2612.11484v1 (CC BY 4.0)

const clip = (v, lo, hi) => Math.min(hi, Math.max(lo, v))
const pct = n => (100 * n).toFixed(1) + "%"
const signed = n => Math.abs(n) < 0.0005
  ? "0.000" : (n > 0 ? "+" : "−") + Math.abs(n).toFixed(3)
const round2 = n => Math.round(n * 100) / 100
const blockNames = ["开头", "依赖", "顺序要求", "测试报错", "环境", "旧实现", "变量名", "当前位置"]

// Scores in hundredths avoid introducing accidental tie breakers.
export function selectBlocks(budget, promote, cached) {
  const scores = [null, 24, promote ? 92 : 65, 89, 12, 77, 41, null]
  const ranked = [1, 2, 3, 4, 5, 6].sort((a, b) => scores[b] - scores[a])
  const picked = [0, ...ranked.slice(0, budget - 2), 7].sort((a, b) => a - b)
  const missing = picked.filter(i => !cached.has(i))
  return { scores, picked, missing, kib: missing.length * 4 }
}

export function route(bias) {
  const raw = [80, 70, 60, 20]
  const adjusted = raw.map((n, i) => i === 2 ? n + bias : n)
  const top = [0, 1, 2, 3].sort((a, b) => adjusted[b] - adjusted[a] || a - b).slice(0, 2)
  const total = raw[top[0]] + raw[top[1]]
  const weights = raw.map((score, i) => top.includes(i) ? score / total : 0)
  return { raw, adjusted, weights }
}

const attempts = [
  { name: "A　逐个检查", tokens: 2600, turns: 8, explicitLoop: true, run(ids) {
    const seen = new Set()
    const result = []
    for (const id of ids) {
      if (!seen.has(id)) result.push(id)
      seen.add(id)
    }
    return result
  } },
  { name: "B　字典去重", tokens: 3200, turns: 3, explicitLoop: false,
    run: ids => [...new Map(ids.map(id => [id, true])).keys()] },
  { name: "C　去重排序", tokens: 1600, turns: 2, explicitLoop: false,
    run: ids => [...new Set(ids)].sort((a, b) => a - b) },
]

export function assess(rule, turnCost) {
  const cases = [
    [[1, 2, 2], [1, 2]],
    [[3, 1, 3, 2], [3, 1, 2]],
  ]
  return attempts.map(({ name, tokens, turns, explicitLoop, run }) => {
    const answers = cases.map(([input]) => run([...input]))
    const correct = cases.map(([, expected], i) =>
      JSON.stringify(answers[i]) === JSON.stringify(expected))
    const ok = correct[0] && (rule === "weak" || correct[1]) &&
      (rule !== "style" || explicitLoop)
    const cost = Math.min(0.30, 0.1 * (tokens - 1600) / 1000 + turnCost * (turns - 2))
    return { name, answers, ok, cost, reward: round2(Number(ok) - cost) }
  })
}

// One logit z, p = sigmoid(z). We integrate both possible sampled tokens
// instead of drawing one at random. A is detached, with r = 1, step size = 1.
export function distill(p, q) {
  const a = clip(Math.log(q / p), -1, 1)
  const b = clip(Math.log((1 - q) / (1 - p)), -1, 1)
  const gradient = p * (1 - p) * (a - b)
  const z = Math.log(p / (1 - p))
  const next = 1 / (1 + Math.exp(-(z + gradient)))
  return { a, b, gradient, next }
}

export function muon(x) {
  const path = [x]
  for (const [a, b, c] of coefficients) {
    x = a * x + b * x ** 3 + c * x ** 5
    path.push(x)
  }
  return path
}

function mount(host, contents) {
  const root = host.attachShadow({ mode: "open" })
  const sheet = document.createElement("link")
  sheet.rel = "stylesheet"
  sheet.href = new URL("./lab.css", import.meta.url).href
  const body = document.createElement("div")
  body.className = "paper"
  body.innerHTML = contents
  root.append(sheet, body)
  return selector => root.querySelector(selector)
}

function installBlocks(host) {
  const el = mount(host, `
    <div class="controls">
      <label for="budget">可读 <b id="count">4</b> / 8 块</label>
      <input type="range" id="budget" min="2" max="8" value="4" step="1">
      <button class="reset" type="button">重置</button>
    </div>
    <label class="toggle"><input type="checkbox" id="promote">把第 2 块的相关性从 0.65 提到 0.92</label>
    <div class="blocks">
      <div class="row labels"><span>历史块</span><span>相关性</span><span>在显存</span><span>本次访问</span></div>
      ${blockNames.map((title, i) => `
        <div class="row" id="block-${i}">
          <label for="cache-${i}"><b>${i}</b>${title}</label>
          <div class="score"><span class="track"><i></i></span><span class="number"></span></div>
          <label class="check"><input type="checkbox" id="cache-${i}"
            aria-label="第 ${i} 块，${title}，已在显存" ${[0, 7].includes(i) ? "checked disabled" : ""}></label>
          <span class="access"></span>
        </div>`).join("")}
    </div>
    <div class="answer" role="status">
      <div class="breakdown"></div>
      <div class="note"></div>
    </div>`)
  const update = () => {
    const budget = Number(el("#budget").value)
    const cached = new Set(blockNames.flatMap((_, i) => el(`#cache-${i}`).checked ? [i] : []))
    const { scores, picked, missing, kib } = selectBlocks(budget, el("#promote").checked, cached)
    el("#count").textContent = budget
    scores.forEach((s, i) => {
      const row = el(`#block-${i}`)
      const read = picked.includes(i)
      const fetch = missing.includes(i)
      row.classList.toggle("selected", read)
      row.classList.toggle("fetch", fetch)
      row.querySelector("i").style.width = (s ?? 100) + "%"
      row.querySelector(".track").classList.toggle("fixed", s === null)
      row.querySelector(".number").textContent = s === null ? "必选" : (s / 100).toFixed(2)
      row.querySelector(".access").textContent = !read ? "跳过" : fetch ? "读盘" : "命中"
    })
    el(".breakdown").textContent = `入选 ${picked.join("、")}　共 ${budget * 4} KiB，其中读盘 ${kib} KiB。`
    el(".note").textContent = picked.includes(2)
      ? "顺序要求已入选。" + (cached.has(2) ? "第 2 块可直接从显存读取。" : "第 2 块还要从硬盘取回。")
      : "顺序要求被跳过。" + (cached.has(2) ? "第 2 块虽在显存，模型仍不会读取它。" : "即使只把第 2 块放进显存，它也不会入选。")
  }
  const reset = () => {
    el("#budget").value = 4
    el("#promote").checked = false
    blockNames.forEach((_, i) => { el(`#cache-${i}`).checked = [0, 3, 7].includes(i) })
    update()
  }
  el(".paper").addEventListener("input", update)
  el(".reset").addEventListener("click", reset)
  reset()
}

function installExperts(host) {
  const el = mount(host, `
    <div class="controls">
      <label for="bias">C 的偏置 <b id="offset"></b></label>
      <input type="range" min="0" max="35" step="1" value="20" id="bias">
      <button class="reset" type="button">重置</button>
    </div>
    <div class="experts">
      <div class="row labels"><span>专家</span><span>原分</span><span>选择时的分数</span><span>合并占比</span></div>
      ${["A", "B", "C", "D"].map((name, i) => `
        <div class="row" id="ex-${i}"><b>${name}</b><span class="raw"></span>
          <div class="score"><span class="track"><i></i></span><span class="number"></span></div>
          <span class="weight"></span>
        </div>`).join("")}
    </div>
    <div role="status" class="answer"><div class="formula"></div><div class="note"></div></div>`)
  const update = () => {
    const bias = Number(el("#bias").value)
    const { raw, adjusted, weights } = route(bias)
    el("#offset").textContent = "+" + (bias / 100).toFixed(2)
    el("#bias").setAttribute("aria-valuetext", el("#offset").textContent)
    raw.forEach((n, i) => {
      const row = el(`#ex-${i}`)
      row.classList.toggle("selected", weights[i] > 0)
      row.querySelector(".raw").textContent = (n / 100).toFixed(2)
      row.querySelector("i").style.width = adjusted[i] + "%"
      row.querySelector(".number").textContent = (adjusted[i] / 100).toFixed(2)
      row.querySelector(".weight").textContent = weights[i] ? pct(weights[i]) : "—"
    })
    el(".formula").textContent = weights[2]
      ? "选 A 和 C。C 的占比为 0.60 ÷ (0.80 + 0.60) ≈ 42.9%。"
      : "选 A 和 B。B 的占比为 0.70 ÷ (0.80 + 0.70) ≈ 46.7%。"
    el(".note").textContent = bias === 10 ? "B、C 同分。本例规定同分时字母靠前者优先。"
      : weights[2] ? "继续加大偏置，只要入选名单不变，混合比例就不变。" : "C 需要超过 B 的 0.70，才能挤进前两名。"
  }
  el("#bias").addEventListener("input", update)
  el(".reset").addEventListener("click", () => { el("#bias").value = 20; update() })
  update()
}

function installJudge(host) {
  const el = mount(host, `
    <fieldset>
      <legend>验证器检查什么？</legend>
      <label><input type="radio" name="rule" value="weak" checked>只测 [1, 2, 2]</label>
      <label><input type="radio" name="rule" value="full">再测 [3, 1, 3, 2]</label>
      <label><input type="radio" name="rule" value="style">测两组，还要求写显式循环</label>
    </fieldset>
    <div class="controls">
      <label for="cost">每多一轮扣 <b id="cost-label"></b></label>
      <input type="range" id="cost" min="0" max="5" step="1" value="2">
      <button class="reset" type="button">重置</button>
    </div>
    <div class="judge">
      <div class="row labels"><span>提交方案</span><span>判定</span><span>扣分</span><span>得分</span></div>
      ${attempts.map(({name}, i) => `
        <div class="row" id="trial-${i}">
          <div>${name}<span class="example"></span></div>
          <span class="verdict"></span><span class="cost"></span><b class="reward"></b>
        </div>`).join("")}
    </div>
    <div class="answer" role="status"><div class="winner"></div><div class="note"></div></div>`)
  const update = () => {
    const rule = el('input[name="rule"]:checked').value
    const turnCost = Number(el("#cost").value) / 100
    el("#cost-label").textContent = turnCost.toFixed(2)
    el("#cost").setAttribute("aria-valuetext", turnCost.toFixed(2) + " 分")
    const results = assess(rule, turnCost)
    const best = Math.max(...results.map(r => r.reward))
    const winner = results.filter(r => r.reward === best).map(r => r.name[0]).join("、")
    results.forEach(({ answers, ok, cost, reward }, i) => {
      const row = el(`#trial-${i}`)
      row.classList.toggle("selected", best === reward)
      row.classList.toggle("fetch", (i === 2 && ok) || (i < 2 && !ok))
      row.querySelector(".example").textContent = "输出 [" + answers[Number(rule !== "weak")].join(", ") + "]"
      row.querySelector(".verdict").textContent = ok ? "通过" : "失败"
      row.querySelector(".cost").textContent = cost.toFixed(2)
      row.querySelector(".reward").textContent = reward.toFixed(2)
    })
    el(".winner").textContent = `${winner} 得分最高，${best.toFixed(2)} 分。`
    el(".note").textContent = rule === "weak" ? "输入本来就按升序排列，C 的错误被漏掉了。"
      : rule === "style" ? "B 的输出正确，却因为没写显式循环被扣掉了整整 1 分。"
      : winner === "A" ? "两种正确解法中，A 的思考更短。增加每轮成本再比较。"
      : "B 的思考更长，却少用了五轮。两组测试已能排除 C。"
  }
  el(".paper").addEventListener("input", update)
  el(".reset").addEventListener("click", () => {
    el('input[value="weak"]').checked = true
    el("#cost").value = 2
    update()
  })
  update()
}

// The chart always includes zero. Recompute geometry, not font sizes, when
// the article column changes width. All coordinates come from numeric inputs.
function plot(node, data, { maxY, target, labels, caption, maxX, focus, series }) {
  const width = Math.max(210, Math.floor(node.getBoundingClientRect().width))
  const h = 180
  const left = 39, right = width - 14, top = 12, bottom = h - 29
  const X = n => left + (right - left) * n / maxX
  const Y = n => bottom - (bottom - top) * n / maxY
  const points = data.map((v, i) => `${X(i)},${Y(v)}`).join(" ")
  const ticks = [0, maxX / 2, maxX]
  node.innerHTML = `
    <svg role="img" aria-label="${caption}" viewBox="0 0 ${width} ${h}" xmlns="http://www.w3.org/2000/svg">
      ${labels.map(([v, name]) => `
        <line x1="${left}" x2="${right}" y1="${Y(v)}" y2="${Y(v)}" class="grid"/>
        <text x="${left-6}" y="${Y(v)+4}" text-anchor="end">${name}</text>`).join("")}
      ${ticks.map(v => `<text x="${X(v)}" y="${h-10}" text-anchor="middle">${v}</text>`).join("")}
      <line x1="${left}" x2="${right}" y1="${Y(target)}" y2="${Y(target)}" class="target"/>
      <polyline points="${points}" class="curve"/>
      ${series ? data.map((v,i) => `<circle cx="${X(i)}" cy="${Y(v)}" r="2.8"/>`).join("") : ""}
      <line x1="${X(focus)}" x2="${X(focus)}" y1="${Y(data[focus])}" y2="${bottom}" class="cursor"/>
      <circle class="dot" cx="${X(focus)}" cy="${Y(data[focus])}" r="5"/>
    </svg>`
}

function installStudent(host) {
  const el = mount(host, `
    <div class="controls">
      <label for="teacher">教师概率 <b id="goal"></b></label>
      <input type="range" min="5" max="95" step="5" id="teacher" value="50">
      <button class="reset" type="button">重置</button>
    </div>
    <div class="legend"><span>学生选择 A 的概率</span><span>教师目标</span></div>
    <div class="chart"></div>
    <div class="steps">
      <button class="major" type="button">训练 1 步</button>
      <button class="ten" type="button">训练 10 步</button>
      <span class="count"></span>
    </div>
    <div class="answer" role="status">
      <div class="progress"></div>
      <div class="note"></div>
    </div>`)
  let history = [0.2]
  const q = () => Number(el("#teacher").value) / 100
  const limit = 100
  function update() {
    const teacher = q(), n = history.length - 1, p = history[n]
    const {a, b, gradient} = distill(p, teacher)
    const caption = `第 ${n} 步，学生 ${pct(p)}，教师 ${pct(teacher)}。`
    el("#goal").textContent = pct(teacher)
    el("#teacher").setAttribute("aria-valuetext", pct(teacher))
    el(".major").disabled = n >= limit
    el(".ten").disabled = n >= limit
    el(".ten").textContent = `训练 ${n >= limit ? 10 : Math.min(10, limit-n)} 步`
    el(".count").textContent = `已训练 ${n} 步`
    el(".progress").textContent = caption
    el(".note").textContent = n >= limit ? "已到 100 步。重置或调整教师概率可重新训练。"
      : `下一步的两个优势为 ${signed(a)} 和 ${signed(b)}，分数 z 的改变量约为 ${signed(gradient)}。`
    plot(el(".chart"), history, {
      maxY: 1, target: teacher, labels: [[0, "0"], [.5, "50%"], [1, "100%"]],
      maxX: Math.max(20, Math.ceil(n / 20) * 20), caption, focus: n, series: n <= 20,
    })
  }
  const train = count => {
    for (let i = 0; i < count && history.length <= limit; i++) {
      history.push(distill(history[history.length - 1], q()).next)
    }
    update()
  }
  el(".major").addEventListener("click", () => train(1))
  el(".ten").addEventListener("click", () => train(10))
  el("#teacher").addEventListener("input", () => { history = [0.2]; update() })
  el(".reset").addEventListener("click", () => { el("#teacher").value = 50; history = [0.2]; update() })
  new ResizeObserver(update).observe(el(".chart"))
  update()
}

function installMuon(host) {
  const values = ["0", "0.0000001", "0.000001", "0.00001", "0.0001", "0.001", "0.01", "0.1", "0.5", "0.9"]
  const horizontal = muon(0.8)
  const el = mount(host, `
    <div class="controls">
      <label for="start">起始奇异值</label>
      <select id="start">${values.map(x => `<option ${x === "0.00001" ? "selected" : ""}>${x}</option>`).join("")}</select>
      <button class="reset" type="button">重置</button>
    </div>
    <div class="legend"><span>各步的奇异值</span><span>目标值 1</span></div>
    <div class="chart"></div>
    <div class="controls">
      <label for="step">查看第 <b id="idx"></b> 步</label>
      <input type="range" id="step" min="0" max="10" step="1" value="10">
    </div>
    <div class="geometry">
      <svg viewBox="-64 -64 128 128" aria-hidden="true">
        <path d="M-63 0H63 M0 -63V63" class="grid"/>
        <ellipse class="shape" rx="40" ry="40"/>
        <line class="flat" y1="0" y2="0"/>
        <circle r="40" class="reference"/>
      </svg>
      <div class="axes"></div>
    </div>
    <div class="answer" role="status"><div class="value"></div><div class="note"></div></div>`)
  function update() {
    const start = Number(el("#start").value)
    const data = muon(start)
    const i = Number(el("#step").value)
    const caption = `第 ${i} 步为 ${data[i].toFixed(7)}，距 1 还差 ${Math.abs(1-data[i]).toFixed(7)}。`
    el("#idx").textContent = i
    el("#step").setAttribute("aria-valuetext", `第 ${i} 步`)
    // Use the same scale along both axes. An ellipse of radius zero is not
    // drawn by SVG, so show the exact line segment in the degenerate case.
    const rx = horizontal[i] * 40, ry = data[i] * 40
    el(".shape").setAttribute("rx", rx)
    el(".shape").setAttribute("ry", ry)
    el(".flat").setAttribute("x1", -rx)
    el(".flat").setAttribute("x2", rx)
    el(".flat").style.display = ry === 0 ? "inline" : "none"
    el(".axes").textContent = `第 ${i} 步\n横半轴　${horizontal[i].toFixed(7)}\n纵半轴　${data[i].toFixed(7)}`
    el(".value").textContent = caption
    el(".note").textContent = !start ? "多项式没有常数项。从零开始，每一步都停在零。"
      : i === 0 ? "第 0 步是输入，尚未套用任何一组系数。"
      : `上一步的值为 ${data[i-1].toFixed(7)}。本步 a、b、c 依次取 ${coefficients[i-1].map(x => x.toFixed(4)).join("、")}（显示四位小数）。`
    plot(el(".chart"), data, {
      maxY: 1.5, target: 1, labels: [[0, "0"], [.5, "0.5"], [1, "1"], [1.5, "1.5"]],
      caption, maxX: 10, focus: i, series: true,
    })
  }
  el("#start").addEventListener("change", update)
  el("#step").addEventListener("input", update)
  el(".reset").addEventListener("click", () => {
    el("#start").value = "0.00001"
    el("#step").value = 10
    update()
  })
  new ResizeObserver(update).observe(el(".chart"))
  update()
}

const labs = { blocks: installBlocks, experts: installExperts, judge: installJudge,
  student: installStudent, muon: installMuon }
if (typeof document !== "undefined") {
  for (const host of document.querySelectorAll("[data-m4-lab]")) {
    const name = host.dataset.m4Lab
    if (Object.hasOwn(labs, name) && !host.shadowRoot) labs[name](host)
  }
}
