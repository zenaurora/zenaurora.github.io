---
title: "从 RLHF、RLVR 到 PPO、GRPO 及其 20 种变体"
description: "同一道题答四次，答对一次和答对四次，哪一组更能帮模型学习？先给四份答卷判分，再一步步算出模型会怎样更新。"
date: 2026-12-28
seriesIndex: true
authors:
  - maokaihe
tags:
  - LLM
  - RLHF
  - RLVR
  - PPO
  - GRPO
  - Reinforcement Learning
  - fully AI
---

下午 3 点半，时针和分针的较小夹角是多少度？

3 点整，时针离 12 点方向 90°。再过半小时，它又走了半格，也就是 15°。这时分针指向 6，离 12 点方向 180°。两针之间的较小夹角就是 $180°-(90°+15°)=75°$。

把这道题交给同一个语言模型，允许它每次随机选用不同的说法和解法。它答了四次。我们把四份答卷依次叫甲、乙、丙、丁，交上来的答案分别是 75°、90°、105° 和 285°。假设我们写了一个小程序，答对给 1 分，答错给 0 分。这样得到了四个数，$(1,0,0,0)$。

如果想让模型下一次更可能答对，拿到这四个数后该做什么？

## 为什么答对可以拿 1 分，训练时却用 1.73？

可以先看看这个模型平时在这道题上能得几分。眼前只有这四份答卷，就拿它们的平均分 $1/4=0.25$ 作参照。强化学习里把这个比较的起点叫作**基线**。甲得了 1 分，超过基线 0.75 分。其他三份各得 0 分，都比基线低 0.25 分。

接下来还有个单位问题。一次考试比平均分高 10 分，若大家的分数都挤在一起，这 10 分就很显眼。若有人得 0 分、有人得满分，10 分的差距可能很普通。衡量一组分数分散程度的一个常用量叫**标准差**。

在 GRPO 的一种常见用法里，先算一份回答超过平均分多少，再算这个差距相当于几个标准差，得到的数叫这份回答的**优势**。四个分数 $(1,0,0,0)$ 的标准差约为 0.433。甲的优势是 $0.75/0.433\approx1.73$，乙丙丁各是 $-0.25/0.433\approx-0.58$。[第三篇](/blog/grpo/objective)会把 0.433 也一步步算出来。

正优势表示这次表现比同伴好，训练时想让这种选择更容易出现。负优势恰好相反。**优势是一个比较结果，可以大于 1，也可以小于 0。它和答对的概率是两回事。**

## 保留甲的正确答案，换掉另外三份

把滑块从 1 拖到 4。甲一直是对的，它的奖励也一直是 1，为什么绿色的线却越来越短？再退回到 3，看最后一份错答会得到多大的负优势。图里每次都是四份回答，若全组同分，就把各自的优势记成 0。

<div class="grpo-demo" id="grpo-example" hidden>
  <label for="grpo-count">四次采样中答对了 <output for="grpo-count">1</output> 次</label>
  <input id="grpo-count" type="range" min="0" max="4" step="1" value="1" aria-label="四次采样中的正确次数">
  <div class="grpo-bars" aria-hidden="true"></div>
  <div role="status" aria-live="polite"></div>
</div>

<style>
  .grpo-demo {
    margin-block: 1.25em 1.5em;
    padding: 1em;
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    font-size: var(--step--1);
    font-variant-numeric: tabular-nums;
  }
  .grpo-demo input { width: 100%; height: 2.4rem; cursor: pointer; accent-color: var(--primary); }
  .grpo-demo output { font-weight: 650; }
  .grpo-bars { margin-block: .25em .75em; }
  .grpo-bars > div {
    display: grid;
    grid-template-columns: 4em 1fr 4em;
    align-items: center;
    gap: .5em;
    line-height: 2.1;
  }
  .grpo-bars span:last-child { text-align: right; font-family: var(--font-mono); }
  .grpo-bars i { display: block; height: .8em; border-radius: 2px; }
  .grpo-bars .axis {
    background: linear-gradient(to right, transparent calc(50% - .5px), var(--muted-foreground) 0 calc(50% + .5px), transparent 0);
    height: 100%;
    display: flex;
    align-items: center;
  }
  .grpo-demo [role="status"] { border-top: 1px solid var(--border); padding-top: .7em; color: var(--prose-foreground); }
</style>

<script>
  (() => {
    const demo = document.getElementById("grpo-example")
    const slider = demo.querySelector("input")
    const rows = Array.from("甲乙丙丁", name => {
      const row = document.createElement("div")
      row.innerHTML = '<span></span><span class="axis"><i></i></span><span></span>'
      demo.querySelector(".grpo-bars").append(row)
      return {name, row, bar: row.querySelector("i")}
    })
    function render() {
      const n = slider.valueAsNumber
      const p = n / rows.length
      const sd = Math.sqrt(p * (1 - p))
      demo.querySelector("output").value = n
      rows.forEach(({name, row, bar}, i) => {
        const ok = i < n
        const a = sd ? (Number(ok) - p) / sd : 0
        row.firstChild.textContent = name + (ok ? "　对" : "　错")
        row.lastChild.textContent = (a > 0 ? "+" : "") + a.toFixed(2)
        bar.style.width = Math.abs(a) * 25 + "%"
        bar.style.marginLeft = 50 + Math.min(a, 0) * 25 + "%"
        bar.style.background = ok ? "light-dark(#087968, #63c9ad)" : "light-dark(#a84b27, #ffa37e)"
      })
      const note = sd
        ? "答对的优势为 +" + ((1-p)/sd).toFixed(2) + "，答错的优势为 −" + (p/sd).toFixed(2) + "。"
        : "四条回答同分，组内没有可供比较的差异，优势全为 0。"
      demo.querySelector('[role="status"]').textContent = "组均值 " + p.toFixed(2) + "，标准差 " + sd.toFixed(3) + "。" + note
    }
    slider.addEventListener("input", render)
    render()
    demo.hidden = false
  })()
</script>

四次全对，做题的人当然更满意。可如果训练只看组内的相对得分，四次全对和四次全错一样，都分不出该把哪一份的概率调高。拿模型去参加考试，和挑一批答卷给模型练习，看的指标就有了区别。

## 这几个缩写怎么连起来？

先想象完整的一轮训练。模型自己试着回答，拿到分数，然后调整内部参数，让以后获得高分的机会变大。这种靠尝试和反馈来学习的方式叫强化学习（Reinforcement Learning，RL）。用在大语言模型上时，每次选择的可以是接下来要写的一个 token，也就是模型处理文字的一个小单位。

读论文时，先问它两件事。

**谁来打分？** 有些题很难写出标准答案，比如「这段解说适合刚学物理的人吗」。基于人类反馈的强化学习（RLHF）可以让人比较几份解说，先教会一个奖励模型预测人更喜欢哪份，再由它打分。有些题可以写程序检查，比如钟表题的角度是否正确。用这样的可验证奖励训练，就是基于可验证奖励的强化学习（RLVR）。

**拿到分数以后，跟谁比？** 使用近端策略优化（PPO）时，一种常见做法是在回答写到一半时，让另一个模型估计「从这里继续，平均能得几分」，比较下一步有没有让情况变好。组相对策略优化（GRPO）则可以让同一道题的多份回答互相比较，像刚才滑块里做的那样。两者还都要考虑一次把概率改动多少才合适。

所以一篇论文完全可以同时讲 RLVR 和 PPO。把下面几项实验按这两个问题拆开，搭配就清楚了。

| 训练实例 | 谁来打分 | 怎样更新 |
| --- | --- | --- |
| [InstructGPT](https://arxiv.org/pdf/2203.02155#page=9) | 学习人类偏好的奖励模型 | PPO |
| [Tülu 3](https://arxiv.org/html/2411.15124v3#S6) | 数学答案或指令约束验证器 | PPO |
| [DeepSeekMath](https://arxiv.org/pdf/2402.03300#page=14) | 结果或过程奖励模型 | GRPO |
| [DeepSeek-R1-Zero](https://arxiv.org/html/2501.12948v1#S2.SS2) | 准确性与格式规则 | GRPO |

奖励模型还可以用自动生成的标签训练。表里 DeepSeekMath 这一行说明 GRPO 也能用学习出来的分数，不能据此推断标签都来自人类。

## 从哪里开始读

如果第一次接触强化学习，先读[奖励和策略](/blog/grpo/rewards)、[PPO 与价值估计](/blog/grpo/ppo)、[GRPO 的组内比较](/blog/grpo/objective)。前三篇都围绕钟表题。尤其可以留意那份写出 75° 又改成了 285° 的答案，看看不同算法会鼓励或抑制其中哪些步骤。

想动手的话，读完第三篇就可以去[用 PyTorch 验算](/blog/grpo/implementation)。里面先把四份回答简化为一共 12 个位置，一一核对它们的梯度（每个数改变一点，对训练目标有多大影响），再动手把一个小模型选中 75° 的概率从 50% 提高到约 55%。不用下载模型。遇到另外几种求平均的方法，再回来看下面的第一组。

## 从模型的表现反过来找原因

如果你是带着某个现象来的，也可以直接挑一段读。里面的数字有的是为手算设计的，引用论文实验时会单独说明模型和条件。

- 模型本来会算，用户一说「我觉得是 90°」，它就改口了。[人类偏好和迎合](/blog/grpo/rewards#rewards-大模型为什么有时会顺着用户说错话)
- 模型写的两份代码都通过了测试，最大值一重复就有一份出错。[验证器漏掉了什么](/blog/grpo/rewards#rewards-如果大模型写的代码通过了所有测试呢)
- 已经算出正确答案，再想一步反而改错了。[思考多长，哪一步值得鼓励](/blog/grpo/ppo#ppo-大模型已经算对了为什么还会把答案改错)
- 同一道题独立答了 16 次，连犯错的地方都差不多。[DAPO、低概率的探索和熵坍塌](/blog/grpo/normalization#normalization-2-dapo-如何让模型多试几种解法)
- 模型说「等等」的次数翻倍了，真能找出错误的次数却没变。[从开场白到有效的复查](/blog/grpo/ratios#ratios-现在回来看等等之后发生了什么)
- 查词表明明有 1% 的概率，为什么采样时一次也选不到？[top-p 到底删掉了谁](/blog/grpo/off-policy#off-policy-为什么刚开始训练比率就偏离了-1)
- 同一题四次全错，手里有一份正确解答，该怎么教给模型？[借分数和学习写法的差别](/blog/grpo/sampling#sampling-一张成绩单两份名单)
- 训练程序打印的损失为 0，答对的概率却上升了。[亲手更新一个只有两个参数的模型](/blog/grpo/implementation#implementation-第四段让一个模型真的学一步)

## 按改动位置查变体

这 20 种方法可以按问题查，不必按名字背。比如训练后错答越写越长，可以先看 Dr. GRPO。若一道难题连试四次都没答对，可以直接看最后一组。点方法名就能跳到相应的小节。

- **奖励、组内优势和长度权重**　[Dr. GRPO](/blog/grpo/normalization#normalization-1-dr-grpo-去掉哪两层缩放)、[DAPO](/blog/grpo/normalization#normalization-2-dapo-如何让模型多试几种解法)、[GRPO-LEAD](/blog/grpo/normalization#normalization-3-grpo-lead-用同题正确解衡量写得长)、[GDPO](/blog/grpo/normalization#normalization-4-gdpo-先分开看正确性和格式)、[DRA-GRPO](/blog/grpo/normalization#normalization-5-dra-grpo-给重复解法打折)。
- **裁剪后哪些 token 还有梯度**　[GSPO](/blog/grpo/ratios#ratios-6-gspo-把一次裁剪放在整条回答上)、[GMPO](/blog/grpo/ratios#ratios-7-gmpo-先裁剪再取几何平均)、[CISPO](/blog/grpo/ratios#ratios-8-cispo-限制权重大小保留对数概率的梯度)、[SAPO](/blog/grpo/ratios#ratios-9-sapo-让远离-1-的比率逐渐失去影响)。
- **序列权重和旧样本**　[LUSPO](/blog/grpo/off-policy#off-policy-10-luspo-把长度乘回来)、[DHPO](/blog/grpo/off-policy#off-policy-11-dhpo-给局部和整条回答各留一条路径)、[GAPO](/blog/grpo/off-policy#off-policy-12-gapo-给难得的正例放宽上界)、[SSPO](/blog/grpo/off-policy#off-policy-13-sspo-对平滑后的数做几何平均)、[VESPO](/blog/grpo/off-policy#off-policy-14-vespo-直接给整条轨迹的概率比加权)。
- **全错组、探索和多步决策**　[NGRPO](/blog/grpo/sampling#sampling-15-ngrpo-加入一个只有分数的满分样本)、[AR3PO](/blog/grpo/sampling#sampling-16-ar3po-先多试几次再翻出自己以前的解法)、[GCPO](/blog/grpo/sampling#sampling-17-gcpo-把教师的正确解也拿来训练)、[TA-GRPO](/blog/grpo/sampling#sampling-18-ta-grpo-换个问法仍然放在一组算)、[EDGE-GRPO](/blog/grpo/sampling#sampling-19-edge-grpo-怎么处理很自信的错答)、[GiGPO](/blog/grpo/sampling#sampling-20-gigpo-让从同一状态出发的动作互相比较)。
