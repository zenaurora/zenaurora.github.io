type Choice = [label: string, detail: string, ...unknown[]]
export type TasteQuestion = { art: string; prompt: string } & (
  | { choices: [Choice, Choice, Choice, Choice] }
  | { multiple: string[]; none: string }
)

export function setupQuiz(
  questions: TasteQuestion[],
  onFinish?: (answers: (number | null)[]) => void,
) {
  const quiz = document.querySelector<HTMLElement>(".quiz")!
  const position = quiz.querySelector("#position")!
  const bars = quiz.querySelectorAll(".progress span")
  const round = quiz.querySelector<HTMLElement>("#round")!
  const dishes = round.querySelectorAll<HTMLElement>(".dishes > div")
  const prompt = round.querySelector("h2")!
  const single = round.querySelector<HTMLElement>(".choices")!
  const choices = single.querySelectorAll("button")
  const multi = round.querySelector<HTMLElement>(".multiple")
  const checks = round.querySelectorAll<HTMLButtonElement>(".multiple button")
  const previous = round.querySelector<HTMLButtonElement>("#previous")!
  const skip = round.querySelector<HTMLButtonElement>("#skip")!
  const next = round.querySelector<HTMLButtonElement>("#next")
  const complete = round.querySelector("#complete")
  const again = round.querySelector<HTMLButtonElement>("#again")
  const result = quiz.querySelector<HTMLElement>("#result")

  let current = 0
  let editing = false
  let advancing = false
  const answers: (number | null)[] = questions.map(() => null)
  const selections = questions.map(() => new Set<number>())

  function show(step: number) {
    if (step === questions.length) {
      if (onFinish && result) {
        editing = false
        round.hidden = true
        result.hidden = false
        bars.forEach((bar) => bar.classList.add("filled"))
        onFinish(answers)
        result.querySelector("h2")!.focus({ preventScroll: true })
      } else if (complete && again) {
        // Keep the final choice visible in quizzes without a results page.
        const moveFocus =
          document.activeElement === skip || document.activeElement === next
        complete.textContent = "已完成"
        again.hidden = false
        skip.hidden = true
        if (next) next.hidden = true
        if (moveFocus) again.focus({ preventScroll: true })
      }
    } else {
      current = step
      if (result) result.hidden = true
      if (complete) complete.textContent = ""
      if (again) again.hidden = true
      skip.hidden = false
      round.hidden = false
      const question = questions[step]
      position.textContent = String(step + 1).padStart(2, "0")
      bars.forEach((bar, i) => bar.classList.toggle("filled", i <= step))
      dishes.forEach((dish, i) => {
        dish.hidden = i !== step
      })
      prompt.textContent = question.prompt
      single.hidden = "multiple" in question
      if (multi) multi.hidden = !single.hidden
      if (next) next.hidden = !single.hidden
      if ("choices" in question) {
        choices.forEach((button, i) => {
          const [label, detail] = question.choices[i]
          button.querySelector("strong")!.textContent = label
          button.querySelector(".detail")!.textContent = detail
          button.setAttribute("aria-pressed", String(answers[step] === i))
        })
      } else {
        checks.forEach((button, i) => {
          button.hidden = i >= question.multiple.length
          button.querySelector("span")!.textContent = question.multiple[i] ?? ""
          button.setAttribute("aria-pressed", String(selections[step].has(i)))
        })
        next!.textContent = selections[step].size ? "下一题" : question.none
      }
      previous.disabled = !editing && step === 0
      previous.querySelector("span")!.textContent = editing
        ? "返回小票"
        : "上一题"
      prompt.focus({ preventScroll: true })
    }
    if (window.scrollY > 0) window.scrollTo(0, 0)
  }

  function advance() {
    show(editing ? questions.length : current + 1)
  }

  function answer(choice: number | null) {
    if (advancing || round.hidden) return
    const question = questions[current]
    if ("multiple" in question) {
      const selected = selections[current]
      if (choice === null) {
        selected.clear()
        advance()
        return
      }
      if (selected.has(choice)) selected.delete(choice)
      else selected.add(choice)
      checks[choice].setAttribute("aria-pressed", String(selected.has(choice)))
      next!.textContent = selected.size ? "下一题" : question.none
      return
    }

    answers[current] = choice
    choices.forEach((button, i) => {
      button.setAttribute("aria-pressed", String(i === choice))
    })
    advancing = true
    window.setTimeout(() => {
      advance()
      advancing = false
    }, 220)
  }

  function restart() {
    answers.fill(null)
    selections.forEach((set) => set.clear())
    show(0)
  }

  for (const buttons of [choices, checks]) {
    buttons.forEach((button, i) => {
      button.addEventListener("click", () => answer(i))
    })
  }
  again?.addEventListener("click", restart)
  skip.addEventListener("click", () => answer(null))
  next?.addEventListener("click", advance)
  previous.addEventListener("click", () => {
    if (!advancing) show(editing ? questions.length : current - 1)
  })
  document.addEventListener("keydown", (event) => {
    if (
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.repeat ||
      round.hidden ||
      event.isComposing ||
      (event.target !== document.body && !round.contains(event.target as Node))
    )
      return
    const buttons = single.hidden ? checks : choices
    const index = Array.from(buttons).findIndex(
      (button) =>
        !button.hidden &&
        button.getAttribute("aria-keyshortcuts") === event.key.toUpperCase(),
    )
    if (index >= 0) answer(index)
  })

  return {
    restart,
    edit(step: number) {
      editing = true
      show(step)
    },
  }
}
