// Interactive figures are scoped to their own shadow root. The printed article works without JS.
const asset = name => new URL(name, import.meta.url).href
const embedded = null
const cache = new Map()
function loadData(name) {
  if (embedded) return Promise.resolve(embedded[name])
  if (!cache.has(name)) {
    cache.set(name, fetch(asset(name + ".json")).then(r => {
      if (!r.ok) throw Error("Could not load " + name)
      return r.json()
    }))
  }
  return cache.get(name)
}
const range = n => Array.from({ length: n }, (_, i) => i)
const sum = a => a.reduce((x, y) => x+y, 0)
const maxId = a => a.indexOf(Math.max(...a))
const fmt = (x, places=2) => Number(x).toFixed(places)
const pct = (x, k=2) => fmt(x*100,k) + "%"
const clean = s => String(s).replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll('"',"&quot;").replaceAll("'","&#39;")
const piece = x => clean(x.replaceAll(" ","␣").replaceAll("\n","↵").replaceAll("\t","⇥"))
const code = x => `<code>${piece(x)}</code>`
function select(name, title, items, current, suffix="") {
  return `<label>${title}<select data-in="${name}">${items.map(i => `<option value="${i}" ${i===current?"selected":""}>${i}${suffix}</option>`).join("")}</select></label>`
}
function table(top,rows) {
  return `<div class="scroll"><table class="data"><thead><tr>${top.map(a=>`<th scope="col">${a}</th>`).join("")}</tr></thead><tbody>${rows.map(row=>`<tr>${row.map((e,i)=>i===0?`<th scope="row">${e}</th>`:`<td>${e}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`
}
function tabs(options) {
  return `<div class="choices">${options.map((s,i)=>`<button type="button" data-id="${i}">${s}</button>`).join("")}</div>`
}
function bar(label,x,style="") {
  return `<div><div class="flex"><span>${label}</span><b>${pct(x)}</b></div><div class="bar" aria-hidden="true"><i class="${style}" style="width:${pct(x,4)}"></i></div></div>`
}
function chart(root, title, body) {
  root.innerHTML=`<link rel="stylesheet" href="${asset("widget.css")}"><section><h4>${title}</h4>${body}</section>`
  return s=>root.querySelector(s)
}
function bindTabs(root,draw,start=0) {
  const opts=root.querySelectorAll("[data-id]")
  const refresh=i=>{
    opts.forEach((el,j)=>el.setAttribute("aria-pressed",String(i===j)))
    draw(i)
  }
  opts.forEach((el,j)=>el.addEventListener("click",()=>refresh(j)))
  refresh(start)
}

async function paths(root) {
  const d=(await loadData("trace")).interventions
  const $=chart(root,"掩码怎样切断信息路径",`
    ${tabs(["正常读取","只挡加号","挡全部后续"])}
    <div class="charts" aria-live="polite"></div>
    <figure class="pathgrid" role="img"></figure>
    <p class="hint">横轴是被读位置，行号从上往下 0 至 10。空白为未来。绿框是直接读取，蓝色的 ①、② 是跨层接力的两步，× 是被阻断的格子。</p>`)
  bindTabs(root,j=>{
    const data=d[["none","last","all_later"][j]]
    $(".charts").innerHTML=bar("下一词为 ␣b",data.p_b)+bar("签名改为 c 后，仍预测 ␣b",j===0?d.c.p_b:data.p_b_with_c,"orange")
    const cell=(i,k)=>{
      if (k>i) return ["off",""]
      if (k===5 && ((j===1&&i===10)||(j===2&&i>5))) return ["cut","×"]
      if (i===10 && k===5) return ["direct","✓"]
      if (i===9 && k===5) return ["relay","①"]
      if (i===10 && k===9) return ["relay","②"]
      return ["",""]
    }
    const grid=$(".pathgrid")
    grid.setAttribute("aria-label",["加号可直接或跨层读参数 b","加号仍能从位置 9 间接读参数 b","位置 5 的内容不能到达后续位置"][j])
    grid.innerHTML='<span class="legend">↘</span>'+range(11).map(k=>`<span class="legend ${k===5?"target":""}">${k}</span>`).join("")+
      range(11).map(i=>`<span class="legend ${i===10?"target":""}">${i}</span>`+range(11).map(k=>{
        const [cls,t]=cell(i,k)
        return `<span class="${cls}" title="查询 ${i} 读位置 ${k}">${t}</span>`
      }).join("")).join("")
  })
}

async function gqa(root) {
  const d=await loadData("trace")
  const $=chart(root,"加号的三行注意力权重",`
    <div class="controls">${select("layer","层",range(30),23)}${select("group","KV 组",range(3),0)}${select("pos","位置",range(11),5)}</div>
    <div class="heat"></div>
    <p class="hint">颜色越深，权重越高。点任意一列，比较三个头读取同一份值时的权重。</p>
    <div class="charts" aria-live="polite"></div>
    <details class="rule"><summary>查看该位置的分数与输出通道</summary><div class="numbers"></div></details>`)
  const layer=$('[data-in="layer"]'), group=$('[data-in="group"]'), pos=$('[data-in="pos"]')
  const heat=$(".heat")
  heat.innerHTML="<span>头</span>"+range(11).map(i=>`<span class="pos">${i}</span>`).join("")+range(3).map((_,h)=>`<strong data-row="${h}"></strong>`+range(11).map(i=>`<button type="button" data-j="${i}"></button>`).join("")).join("")
  const draw=()=>{
    const k=Number(pos.value), g=Number(group.value), row=d.layers[Number(layer.value)], heads=range(3).map(i=>i+g*3)
    heat.querySelectorAll(".pos").forEach((el,i)=>el.classList.toggle("selected",i===k))
    heat.querySelectorAll("strong").forEach((el,i)=>el.textContent=heads[i])
    heat.querySelectorAll("button").forEach((el,n)=>{
      const i=n%11,h=heads[Math.floor(n/11)]
      const title=`头 ${h}，位置 ${i}${d.tokens[i]}，权重 ${pct(row.weight[h][i])}`
      el.title=title
      el.setAttribute("aria-label",title)
      el.setAttribute("aria-pressed",String(k===i))
      el.classList.toggle("chosen",k===i)
      el.style.background=`color-mix(in srgb,var(--mark) ${pct(Math.sqrt(row.weight[h][i]))},var(--soft))`
    })
    $(".charts").innerHTML=`<p>位置 ${k}　${code(d.tokens[k])}　·　共用 V[${g}]</p>`+
      heads.map(h=>bar(`头 ${h}`,row.weight[h][k])).join("")
    const v=row.v0[g][k]
    $(".numbers").innerHTML=table(["头","分数","V 第 0 维","输出","遮掉后"],heads.map(h=>{
      const o=row.o0[h]
      const retained=row.weight[h].map((p,j)=>j===k?0:p)
      const maskO=sum(retained.map((p,j)=>p*row.v0[g][j]))/sum(retained)
      return [h,fmt(row.score[h][k],3),fmt(v,3),fmt(o,3),Number.isFinite(maskO)?fmt(maskO,3):"—"]
    }))+`<p class="hint">仅改变本层当前头的末行，把所选位置权重清零后重新归一化。输出列都只看第 0 个通道。</p>`
  }
  heat.addEventListener("click",e=>{
    if (!e.target.hasAttribute("data-j")) return
    pos.value=e.target.dataset.j
    draw()
  })
  for (const el of [layer,group,pos]) el.addEventListener("change",draw)
  draw()
}

async function m3(root) {
  const d=await loadData("m3")
  const $=chart(root,"M3 第 3 层的四份名单",`
    <div class="sliderbox"><label class="summary">查看块号 <output></output><input type="range" aria-label="历史块" min="0" max="24" value="19" style="grid-column:1/-1"></label></div>
    <div class="matrix" role="img" aria-label="四行对应索引组。第 19 块包含参数 b，全部四组都选中。"></div>
    <p class="hint">每行一个 KV 组，每列一个 128-token 块。深色为入选，橙框标出正在查看的块。末块只有加号。</p>
    <div class="charts" aria-live="polite"></div>
    <p class="hint">峰值取块内索引分最高的位置。末列为临时开放全部历史时，这组主头平均分给该块的权重。</p>`)
  const slider=$('input')
  $(".matrix").innerHTML='<span>组</span>'+range(25).map(i=>`<span>${i%4===0?i:""}</span>`).join("")+d.groups.map((g,h)=>`<b>${h}</b>`+range(25).map(i=>`<i class="${g.picked.includes(i)?"picked":""}" title="组 ${h} · 块 ${i}"></i>`).join("")).join("")
  const draw=()=>{
    const k=Number(slider.value)
    $("output").textContent=`${k}　·　位置 ${k*128}–${Math.min(k*128+127,d.query)}`
    $(".matrix").querySelectorAll("i").forEach((e,j)=>e.classList.toggle("which",j%25===k))
    $(".charts").innerHTML=table(["组","入选","索引峰值","主头占比"],d.groups.map((g,h)=>[h,g.picked.includes(k)?'<b class="accent">是</b>':"否",`${g.peaks[k]} ${code(g.peak_tokens[k])}`,pct(g.dense_mass[k])]))
  }
  slider.addEventListener("input",draw)
  $(".matrix").querySelectorAll("i").forEach((el,n)=>el.addEventListener("click",()=>{slider.value=n%25;draw()}))
  draw()
}


async function blocks(root) {
  const d=await loadData("indexer")
  const $=chart(root,"把中间的一块换掉",`
    <p class="hint">在第 23 层末行固定首块和当前块。下方每块的百分比是掩码施加前，9 个主头分配给它的平均注意力。</p>
    <div class="strip"></div>
    ${tabs(["留块 1","留块 2","留块 3","留块 4"])}
    <div class="charts" aria-live="polite"></div>
    <details class="rule"><summary>展开所选块，查看窗口与原始 token</summary><div class="windows"></div></details>`)
  bindTabs(root,id=>{
    const k=id+1
    $(".strip").innerHTML=d.mean.map((m,i)=>`<div class="${i===k?"pick":i===0||i===5?"keep":""}"><b>块 ${i}</b><br>${pct(m,1)}<br><small>${i===0||i===5?"固定":i===k?"保留":"遮住"}</small></div>`).join("")
    $(".charts").innerHTML=bar("所选三块的覆盖量",d.mean[0]+d.mean[k]+d.mean[5])+bar("下一词为 ␣b",d.next_b[k],"orange")+
      `<p class="hint">全注意力时预测 ␣b 的概率为 ${pct(d.next_b.dense)}。${k===3?"本次保留了含参数名的块，和索引器选择一致。":"本次遮住了包含参数名的第 3 块。"}</p>`
    $(".windows").innerHTML=table(["窗口","4 个位置","最高分"],range(4).map(i=>{
      const w=k*4+i
      return [w,code(d.tokens.slice(w*4,w*4+4).join("")),fmt(Math.max(...d.score.map(y=>y[w])),3)]
    }))+`<p class="hint">最高分取自 3 个索引头。窗口内容按原始顺序拼接，␣ 表示空格，↵ 表示换行。</p>`
  },d.selected-1)
}

async function lse(root) {
  const data=(await loadData("indexer")).diagnostic
  const $=chart(root,"给头 1 的全部窗口加同一个数",`
    <div class="sliderbox"><label class="summary">分数偏移 <output></output><input type="range" aria-label="头 1 的偏移量" min="-1" max="1" step=".05" value="0" style="grid-column:1/-1"></label></div>
    ${tabs(["原始输出","头 1 加 0.50"])}
    <div class="charts" aria-live="polite"></div>
    <p class="hint">表中每格是该头在块内四个窗口的最高原始分数。逐头归一化在所有 20 个历史窗口上做，最后比较 4 个可选块。</p>
    <details class="rule"><summary>查看归一化后的块内峰值</summary><div class="normalized"></div></details>`)
  const input=$("input")
  const peaks=a=>range(4).map(i=>Math.max(...a.slice((i+1)*4,(i+2)*4)))
  const winners=rows=>1+(maxId(rows.flat())%4)
  const header=["头","块 1","块 2","块 3","块 4"]
  const draw=()=>{
    const delta=Number(input.value)
    $("output").textContent=(delta>0?"+":"")+fmt(delta)
    root.querySelectorAll("button").forEach((b,j)=>b.setAttribute("aria-pressed",String(delta===j*.5)))
    const scores=data.scores.map((a,i)=>a.map(s=>s+(i===1?delta:0)))
    const raw=scores.map(peaks)
    const norm=scores.map(a=>{
      const den=sum(a.map(s=>Math.exp(s)))
      return peaks(a.map(s=>Math.exp(s)/den))
    })
    const result=rows=>`块 ${winners(rows)}`
    const render=(rows,show)=>table(header,rows.map((a,h)=>[h,...a.map(x=>x===Math.max(...rows.flat())?`<b class="hot">${show(x)}</b>`:show(x))]))
    $(".charts").innerHTML=render(raw,s=>fmt(s,2))+`<div class="values"><div>原始分数选 <b class="hot">${result(raw)}</b></div><div>逐头归一化选 <b class="accent">${result(norm)}</b></div></div>`
    $(".normalized").innerHTML=render(norm,s=>pct(s,1))
  }
  input.addEventListener("input",draw)
  bindTabs(root,i=>{input.value=i*.5;draw()})
}

async function traffic(root) {
  const lengths=[8192,32768,131072,524288,1048576]
  const $=chart(root,"上下文变长，哪些量仍在增长",`
    ${tabs(["8K","32K","128K","512K","1M"])}
    <div class="charts" aria-live="polite"></div>
    <p class="hint">单序列，历史恰好对齐整块，1K = 1,024，1M = 1,048,576。按单层 8 位主缓存和含缩放的 4 位压缩索引估算。三条横线各以本项在 1M 的取值为上限。选中量是上限，实际读盘还要去重和扣除命中页。</p>`)
  const metric=(s,v,ratio,c)=>`<div><div class="flex"><span>${s}</span><b>${v}</b></div><div class="bar" aria-hidden="true"><i class="${c}" style="width:${pct(ratio,5)};min-width:2px"></i></div></div>`
  bindTabs(root,j=>{
    const t=lengths[j], r=t/lengths[4]
    $(".charts").innerHTML=metric("主历史所有行",fmt(t*256/2**20,0)+" MiB",r,"")+
      metric("常驻索引",fmt(t*18/2**20,3).replace(/\.?0+$/,"")+" MiB",r,"blue")+
      metric("主注意力最多选中","512 KiB",1,"orange")+
      `<p class="rule">每个索引头要扫描 <b>${(t/4).toLocaleString("en-US")}</b> 个窗口。每个主头最多读取 <b>2,048</b> 个位置。</p>`
  },2)
}

async function route(root) {
  const a=(await loadData("m3")).routing.axis_demo
  const $=chart(root,"固定 512 个配对，只改变选择轴",`
    ${tabs(["每行挑专家","每列挑位置"])}
    <p class="hint">同一份 M3 文本原始分数，均不加负载偏置。每根柱子是一行或一列，横轴按编号排列，两图共用纵轴。</p>
    <div class="charts" aria-live="polite"></div>
    <div class="sliderbox"><label class="summary"><span class="item"></span><output></output><input type="range" aria-label="选择要检查的行或列" min="0" max="127" value="15" style="grid-column:1/-1"></label></div>
    <p class="hint" aria-live="polite" data-result></p>`)
  const input=$("input")
  const high=Math.max(...a.tc_load,...a.ec_per_row)
  let ec=0
  function detail(){
    const i=Number(input.value)
    const scores=ec?a.ec_per_row:a.tc_load
    $("output").textContent=ec?`${2945+i}　·　${scores[i]} 个专家`:`${i}　·　${scores[i]} 行`
    root.querySelectorAll(".bins i").forEach((v,n)=>v.classList.toggle("big",i===n))
    const names=ec?a.ec_pairs.flatMap((pairs,j)=>pairs.includes(i)?[j]:[]):a.tc_pairs.flatMap((pairs,j)=>pairs.includes(i)?[j+2945]:[])
    $("[data-result]").innerHTML=ec?`这个 token 为 ${code(a.text[i])}。${names.length?"选择它的专家为 "+names.join("、")+"。":"没有路由专家选择它。"}`:
      (names.length?`${names.length>9?"前 9 个":"所有"}位置为 ${names.slice(0,9).join("、")}。`:"该专家没有收到任何行。")
  }
  input.addEventListener("input",detail)
  bindTabs(root,j=>{
    ec=j
    const scores=j?a.ec_per_row:a.tc_load
    $(".charts").innerHTML=`<div class="flex"><strong>${ec?"每行被几个专家选中":"每个专家收到几行"}</strong><span>峰值 ${Math.max(...scores)}　·　零值 ${scores.filter(v=>!v).length}</span></div><div class="bins" aria-hidden="true">${scores.map((v,i)=>`<i style="height:${Math.max(v/high*100,.8)}%;${v===0?"background:var(--rule)":""}" title="${i} · ${v}"></i>`).join("")}</div><div class="axes"><span>${ec?"位置 2945":"专家 0"}</span><span>${ec?"3072":"127"}</span></div>`
    $(".item").textContent=ec?"位置":"专家"
    input.value=ec?127:maxId(scores)
    detail()
  })
}

async function draft(root) {
  const d=(await loadData("diagnostics")).draft
  const $=chart(root,"分布中有多少可以直接接受",`
    <div class="controls">${select("n","提议取前",d.map(t=>t.layers),27," 层")}<span>主模型共 30 层</span></div>
    <div class="charts" aria-live="polite"></div>
    <p class="hint">绿色部分直接通过，橙色部分需要修正。表格展示概率，补足一列已乘以发生拒绝的概率。极小的项可能显示为 0.00%。</p>`)
  const sel=$("select")
  const draw=()=>{
    const t=d.find(item=>item.layers===Number(sel.value))
    $(".charts").innerHTML=`<div><div class="flex"><b class="accent">直接通过 ${pct(t.accepted)}</b><b class="hot">需修正 ${pct(1-t.accepted)}</b></div><div class="bar" aria-hidden="true"><i style="width:${pct(t.accepted)}"></i><i class="orange" style="width:${pct(1-t.accepted)}"></i></div></div>`+
      table(["词","提议 q","通过","补足","目标 p"],t.target_probs.slice(0,4).map(r=>[code(r.token),pct(r.q),`<span class="accent">${pct(r.retained)}</span>`,`<span class="hot">${pct((1-t.accepted)*r.recovery)}</span>`,pct(r.p)]))
  }
  sel.addEventListener("change",draw)
  draw()
}

async function edges(root) {
  const d=await loadData("edges")
  const $=chart(root,"切断或恢复一条直接连接",`
    <label class="summary">干预层号 <output></output><input type="range" aria-label="干预层号" min="0" max="29" value="23" style="grid-column:1/-1"></label>
    <p class="hint">每次都从同一段代码开始，比较最终词表中 ␣b 的概率。每一组实验都保留了跨层的间接路径。</p>
    <div class="charts" aria-live="polite"></div>
    <details class="rule"><summary>试试连续遮住多层</summary><div class="charts" data-extra></div></details>`)
  const slider=$("input")
  const draw=()=>{
    const i=Number(slider.value)
    $("output").textContent=`第 ${i} 层`
    $(".charts").innerHTML=bar(`只挡第 ${i} 层的头 ${d.heads[i]}`,d.strongest[i],"blue")+
      bar(`只挡第 ${i} 层的全部头`,d.only_layer[i],"orange")+
      bar(`只保留第 ${i} 层的直接连接`,d.keep_one[i])+
      `<p class="hint">第 ${i} 层原先最关注参数 b 的是头 ${d.heads[i]}，该位置的注意力权重为 ${pct(d.peaks[i])}。上方第一条只改这个头。</p>`
    $("[data-extra]").innerHTML=bar(`从第 0 层挡到第 ${i} 层`,d.prefix[i],"blue")+bar(`从第 ${i} 层挡到第 29 层`,d.suffix[i],"orange")
  }
  slider.addEventListener("input",draw)
  draw()
}
const figures={paths,gqa,m3,blocks,lse,traffic,route,draft,edges}
for (const node of document.querySelectorAll("[data-arch]")) {
  const render=figures[node.dataset.arch]
  if (!render || node.shadowRoot) continue
  const target=node.attachShadow({mode:"open"})
  render(target).then(()=>{node.dataset.ready="true"}).catch(e=>{
    target.textContent="交互记录加载失败。正文中保留了实验方法和主要结果。"
    node.dataset.ready="false"
    console.error(e)
  })
}
