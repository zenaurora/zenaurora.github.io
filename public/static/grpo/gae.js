const example = document.getElementById("gae-lab")
if (example) {
  const slider = example.querySelector("input")
  const rows = example.querySelectorAll(".gae-row")
  const signed = (n) => (n < 0 ? "−" : "+") + Math.abs(n).toFixed(3)
  const term = (n) => String(Number(n.toFixed(5)))
  function render() {
    const lambda = slider.valueAsNumber
    const residuals = [0.65, -0.8, -0.1]
    let advantage = 0
    for (let i = residuals.length - 1; i >= 0; i--) {
      advantage = residuals[i] + lambda * advantage
      const bar = rows[i].querySelector("i")
      bar.style.width = 50 * Math.abs(advantage) + "%"
      bar.style.marginLeft = 50 + 50 * Math.min(advantage, 0) + "%"
      bar.style.backgroundColor = advantage < 0 ? "var(--loss)" : "var(--gain)"
      rows[i].querySelector("b").textContent = signed(advantage)
    }
    example.querySelector("output").value = "λ = " + lambda.toFixed(2)
    example.querySelector(".ppo-readout").textContent =
      "第一步的优势　0.65 − " +
      term(0.8 * lambda) +
      " − " +
      term(0.1 * lambda * lambda) +
      " ≈ " +
      signed(advantage) +
      (advantage > 0 ? "，仍然鼓励第一步。" : "，第一步也得到了负优势。")
  }
  slider.addEventListener("input", render)
  render()
  example.hidden = false
}
