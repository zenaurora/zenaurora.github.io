function element(tag, text) {
  const node = document.createElement(tag)
  if (text !== undefined) node.textContent = text
  return node
}

function mount(root, labs) {
  const { fields, describe } = labs[root.dataset.lab]
  const form = element("form")
  for (const [name, title, options] of fields) {
    const field = element("fieldset")
    field.append(element("legend", title))
    const choices = element("div")
    options.forEach(([value, label], i) => {
      const input = element("input")
      input.type = "radio"
      input.name = name
      input.value = value
      input.defaultChecked = i === 0
      const option = element("label")
      option.append(input, element("span", label))
      choices.append(option)
    })
    field.append(choices)
    form.append(field)
  }
  const result = element("div")
  result.className = "fc-result"
  result.setAttribute("aria-live", "polite")
  result.setAttribute("aria-atomic", "true")
  function render() {
    const [answer, rows, note] = describe(
      Object.fromEntries(new FormData(form)),
    )
    const trace = element("dl")
    for (const [label, value] of rows) {
      trace.append(element("dt", label), element("dd", value))
    }
    result.replaceChildren(element("strong", answer), trace, element("p", note))
  }
  form.addEventListener("change", render)
  form.addEventListener("submit", (event) => event.preventDefault())
  window.addEventListener("pageshow", render)
  root.append(form, result)
  render()
  root.hidden = false
}

export function mountLabs(labs) {
  for (const root of document.querySelectorAll(".fc-lab[data-lab]")) {
    if (Object.hasOwn(labs, root.dataset.lab)) mount(root, labs)
  }
}
