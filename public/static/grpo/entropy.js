const host = document.getElementById("entropy-lab")
if (host) showEntropy(host)

function showEntropy(element) {
  const root = element.attachShadow({ mode: "open" })
  root.innerHTML = `
    <style>
      :host {display:block; margin-block:1.4em; font-size:var(--step--1); font-variant-numeric:tabular-nums;
        --accent: light-dark(#066e60,#67d6b9); --rare:light-dark(#b14a1b,#fca67d);}
      :host([hidden]) {display:none}
      section {padding:1em; border:1px solid var(--border); border-radius:var(--radius-md)}
      .head {display:flex; justify-content:space-between; gap:.3em; flex-wrap:wrap}
      .row {display:grid; grid-template-columns:3em 1fr 5.2em; align-items:center; line-height:2; gap:.4em}
      .row span:last-child {text-align:right}
      .rail {background:color-mix(in srgb, currentColor 7%, transparent); border-radius:2px}
      i {display:block; height:.74em; border-radius:2px}
      [data-index="0"] i {background:var(--accent)}
      [data-index="1"] i {background:var(--muted-foreground)}
      [data-index="2"] i {background:var(--rare)}
      input {margin:0; width:100%; height:2.3rem; accent-color:var(--accent); cursor:pointer}
      select {font:inherit; color:inherit; background:var(--background); border-radius:.25em; border:1px solid var(--border); padding:.1em .25em}
      .trials {border-top:1px solid var(--border); padding-top:.85em; margin-top:.75em}
      .summary {margin-top:.65em; color:var(--prose-foreground)}
      b {font-weight:600; white-space:nowrap}
      #all {color:var(--accent)}
      #chance {color:var(--rare)}
    </style>
    <section aria-label="比较三种续写出现的机会">
      <div class="head">
        <label for="bias">把「所以」的概率调高</label>
        <span>熵 <output id="entropy" for="bias"></output></span>
      </div>
      <input id="bias" type="range" min="80" max="99" step="0.5" value="80">
      ${["所以", "列举", "等等"]
        .map(
          (word, index) => `
        <div class="row" data-index="${index}">
          <span>${word}</span>
          <div aria-hidden="true" class="rail"><i></i></div>
          <span></span>
        </div>
      `,
        )
        .join("")}
      <div class="trials">
        <label>从同一段前文独立续写
          <select id="n" aria-label="独立续写次数">
            <option>1</option><option>4</option><option selected>16</option><option>64</option><option>256</option>
          </select> 次
        </label>
        <div class="summary" role="status">
          <div>每次都选「所以」的概率为 <b id="all"></b>。</div>
          <div>至少选到一次「等等」的概率为 <b id="chance"></b>。</div>
        </div>
      </div>
    </section>`
  const byId = (id) => root.getElementById(id)
  const slider = byId("bias")
  const rows = root.querySelectorAll(".row")
  const percent = (p) => (p < 0.00005 ? "< 0.01%" : (100 * p).toFixed(2) + "%")
  function update() {
    const n = Number(byId("n").value)
    // Interpolate between two illustrative distributions, not training steps.
    const t = (slider.valueAsNumber - 80) / 19
    const p = [0.8 + 0.19 * t, 0.19 - 0.181 * t, 0.01 - 0.009 * t]
    slider.setAttribute("aria-valuetext", percent(p[0]))
    byId("entropy").value = (-p.reduce(
      (sum, v) => sum + v * Math.log(v),
      0,
    )).toFixed(3)
    for (let i = 0; i < p.length; i++) {
      rows[i].querySelector("i").style.width = 100 * p[i] + "%"
      rows[i].lastElementChild.textContent = percent(p[i])
    }
    byId("all").textContent = percent(p[0] ** n)
    byId("chance").textContent = percent(1 - (1 - p[2]) ** n)
  }
  slider.addEventListener("input", update)
  byId("n").addEventListener("change", update)
  update()
  element.hidden = false
}
