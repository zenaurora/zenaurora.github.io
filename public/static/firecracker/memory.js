// The two ordinary DRAM regions for the lesson's 4 GiB x86_64 guest.
// Use arithmetic, not bitwise operators: the upper region starts at 2^32.
const gib = 2 ** 30
const end = 5 * gib
const regions = [
  { base: 0, limit: 3 * gib, host: "A" },
  { base: 4 * gib, limit: end, host: "B" },
]

function mountMemory(root) {
  const input = root.querySelector('input[type="text"]')
  const presets = root.querySelectorAll("[data-gpa]")
  const marker = root.querySelector(".fc-ram-bar i")
  const answer = root.querySelector("samp")
  const note = root.querySelector(".fc-ram-result p")

  function update() {
    const raw = input.value.trim()
    const addr = /^(?:0x)?[0-9a-f]+$/i.test(raw)
      ? Number.parseInt(raw, 16)
      : Number.NaN
    const length = Number(root.querySelector("input:checked").value)
    for (const button of presets) {
      button.setAttribute(
        "aria-pressed",
        String(Number(button.dataset.gpa) === addr),
      )
    }
    const invalid = !Number.isSafeInteger(addr) || addr > end
    marker.hidden = invalid
    input.setAttribute("aria-invalid", String(invalid))
    if (invalid) {
      answer.textContent = "地址超出实验范围"
      note.textContent =
        "请填 0 到 0x140000000 之间的十六进制数。0x 前缀可省略。"
      return
    }
    marker.style.left = `${(addr / end) * 100}%`
    const region = regions.find((r) => r.base <= addr && addr < r.limit)
    if (!region) {
      answer.textContent = "无 RAM"
      note.textContent =
        addr === end
          ? "这里是高段的右端点。最后一个有效字节在 0x13fffffff。"
          : "这里留给 MMIO。普通内存写入找不到对应的区域，无法写入第一个字节。"
      return
    }

    const offset = addr - region.base
    answer.textContent = `${region.host} + 0x${offset.toString(16)}`
    if (addr + length > region.limit) {
      const where = region.limit === end ? "越过高段末尾" : "落进 MMIO 预留区"
      note.textContent = `只写入了 X。Y 的目标地址${where}，返回 PartialBuffer，完成 1/2。`
      return
    }
    const part = region.base === 0 ? "低段从 0 开始" : "高段从 0x100000000 开始"
    note.textContent = `${part}。从 GPA 减去本段起点，得到区内偏移。成功写入 ${length === 1 ? "X" : "XY"}。`
  }

  for (const button of presets) {
    button.addEventListener("click", () => {
      input.value = button.dataset.gpa
      update()
    })
  }
  root.addEventListener("input", update)
  window.addEventListener("pageshow", update)
  update()
  root.hidden = false
}

document.querySelectorAll("[data-fc-memory]").forEach(mountMemory)
