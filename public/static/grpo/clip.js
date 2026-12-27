// Both examples plot the contribution of one sampled token, before averaging.
const demo = document.querySelector("#dapo-clip, #ppo-clip")
if (demo) drawClip(demo)

function drawClip(host) {
  const compare = host.id === "dapo-clip"
  const old = compare ? 0.01 : 0.1
  const fixed = compare ? 4 : 3
  const min = compare ? 80 : 40
  const max = 160
  const start = compare ? 125 : 150
  const x = (r) => 42 + (294 * (100 * r - min)) / (max - min)
  const y = (value) =>
    153 - (129 * (Math.abs(value) - min / 100)) / ((max - min) / 100)
  const ticks = compare ? [0.8, 1, 1.2, 1.4, 1.6] : [0.4, 0.8, 1.2, 1.6]
  const root = host.attachShadow({ mode: "open" })
  root.innerHTML = `
    <style>
      section { display:block; margin:1.4em 0; line-height:1.55; font-size:var(--step--1);
        --a:light-dark(#066e60,#67d6b9); --b:light-dark(#b14a1b,#fca67d);
        border:1px solid var(--border); padding:1em; border-radius:var(--radius-md);
        font-variant-numeric: tabular-nums; }
      :host([hidden]) { display:none }
      label { display:flex; gap:.25em; align-items:center; flex-wrap:wrap }
      .head { display:flex; justify-content:space-between; gap:.3em 1em; flex-wrap:wrap }
      input { accent-color:var(--a); cursor:pointer; margin:0 }
      input[type=range] { width:100%; height:2.2rem }
      svg { display:block; width:100%; max-width:30rem; margin:.35em auto; overflow:visible }
      text { fill:currentColor; font-size:12px }
      .grid { stroke:currentColor; opacity:.15; stroke-width:.75 }
      .marker { stroke:currentColor; stroke-dasharray:2,3; stroke-width:1; opacity:.7 }
      .curve { fill:none; stroke-width:2.5; stroke-linecap:round; stroke-linejoin:round }
      .lines { display:flex; flex-wrap:wrap; gap:.25em 1.4em; margin-block:.2em .4em }
      b { font-weight:600 }
      b::before { content:""; display:inline-block; width:1.25em; margin-right:.45em;
        vertical-align:.25em; border-top:2px solid currentColor; }
      b:first-child {color:var(--a)} b:nth-child(2) {color:var(--b)}
      b:nth-child(2)::before {border-top-style:dashed}
      p { margin:.65em 0 0; color:var(--prose-foreground) }
    </style>
    <section>
    <div class="head">
      <label for="prob">新概率 <output for="prob"></output></label>
      <span>旧概率 ${old}　比率 <span id="ratio"></span></span>
    </div>
    <input id="prob" type="range" min="${min}" max="${max}" value="${start}" aria-label="新概率">
    ${compare ? "" : '<div class="lines"><label><input type="radio" name="sign" value="1" checked>优势 +1</label><label><input type="radio" name="sign" value="-1">优势 −1</label></div>'}
    <svg viewBox="0 0 360 192" aria-hidden="true">
      <text x="42" y="13">目标中这一项的值</text>
      <g id="axes"></g>
      <path class="curve" id="base" stroke="var(--a)"/>
      <path class="curve" id="other" stroke="var(--b)" stroke-dasharray="5 5"/>
      <path class="marker" id="marker"/>
      <circle id="dot" r="4.4" fill="var(--a)"/>
      <circle id="otherDot" r="3" fill="var(--b)"/>
      <text text-anchor="middle" x="189" y="189">新概率</text>
    </svg>
    <div role="status">
      <div class="lines"><b id="one"></b><b id="two"></b></div>
      <p></p>
    </div>
    </section>`
  const get = (selector) => root.querySelector(selector)
  const update = () => {
    const r = get("#prob").valueAsNumber / 100
    const negative = !compare && get("input:checked").value === "-1"
    const sign = negative ? -1 : 1
    const base = (u) => (negative ? -Math.max(u, 0.8) : Math.min(u, 1.2))
    const other = (u) => (compare ? Math.min(u, 1.28) : sign * u)
    const project = (v) => (negative ? 177 - y(v) : y(v))
    const curve = (f) =>
      [min / 100, 0.8, 1.2, 1.28, max / 100]
        .map((u, i) => (i === 0 ? "M" : "L") + x(u) + " " + project(f(u)))
        .join(" ")
    get("#axes").innerHTML = ticks
      .map(
        (u) => `
      <path class="grid" d="M42 ${project(u)}H336 M${x(u)} 24V153"/>
      <text x="35" text-anchor="end" y="${project(u) + 4}">${(sign * u).toFixed(1)}</text>
      <text text-anchor="middle" x="${x(u)}" y="169">${(old * u).toFixed(fixed - 1)}</text>
    `,
      )
      .join("")
    get("#base").setAttribute("d", curve(base))
    get("#other").setAttribute("d", curve(other))
    get("#marker").setAttribute("d", "M" + x(r) + " 24V153")
    for (const [selector, f] of [
      ["#dot", base],
      ["#otherDot", other],
    ]) {
      get(selector).setAttribute("cx", x(r))
      get(selector).setAttribute("cy", project(f(r)))
    }
    const probability = (old * r).toFixed(fixed)
    get("output").value = probability
    get("#prob").setAttribute("aria-valuetext", probability)
    get("#ratio").textContent = r.toFixed(2)
    get("#one").textContent =
      (compare ? "上界 1.20" : "裁剪后") + "　" + base(r).toFixed(2)
    get("#two").textContent =
      (compare ? "上界 1.28" : "不裁剪") + "　" + other(r).toFixed(2)
    if (compare) {
      get("p").textContent =
        r < 1.2
          ? "两条曲线重合。概率再提高一点，两种算法都会多记一点。"
          : r < 1.28
            ? "实线已经走平，虚线还在上升。此时再提高一点概率，只有 DAPO 会多记分。"
            : "两条曲线都已走平。再提高概率，两边的数值都不会增加。"
    } else {
      get("p").textContent = negative
        ? r <= 0.8
          ? "概率已经降到 0.08 或更低。继续降低概率，这一项不会再增加。"
          : "试着往左拖。概率降低时，负数逐渐接近 0，目标值反而变大。"
        : r >= 1.2
          ? "概率已经升到 0.12 或更高。继续提高概率，这一项不会再增加。"
          : "试着往右拖。概率提高时，这一项还在增加。"
    }
  }
  root.addEventListener("input", update)
  update()
  host.hidden = false
}
