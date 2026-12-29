import { mountLabs } from "./lab.js"

// Four possible histories of main. None of them edits preview.png.
// Keep the job, attempt, output path and writer fixed while comparing policies.
const histories = {
  unchanged: ["v17", 41, "场景和写入资格都没变。", "允许发布"],
  lamp: ["v18", 42, "台灯已经删掉，旧图里却还亮着灯。", "放行了过时的预览"],
  reset: [
    "v17",
    43,
    "文件回到原版。按这里的约定，重置前发出的写入许可已经失效。",
    "旧许可被误用了",
  ],
  docs: [
    "v18-doc",
    42,
    "图仍能用，但直接发布旧候选会丢掉新说明。核对依赖后，在 v18-doc 上重新组装候选。",
    "放行了会覆盖新说明的旧版本",
  ],
}

mountLabs({
  publish: {
    fields: [
      [
        "event",
        "渲染期间发生了什么？",
        [
          ["unchanged", "无人修改"],
          ["lamp", "删掉台灯"],
          ["reset", "拨回旧版"],
          ["docs", "只改说明"],
        ],
      ],
      [
        "guard",
        "发布时核对什么？",
        [
          ["output", "仅输出文件"],
          ["version", "主版本"],
          ["strict", "主版本和代次"],
        ],
      ],
    ],
    describe({ event, guard }) {
      const [head, generation, explanation, accepted] = histories[event]
      const allow =
        guard === "output" ||
        (head === "v17" && (guard !== "strict" || generation === 41))
      return [
        allow ? accepted : "保留候选，主分支不动",
        [
          ["接单时", "v17 · 第 41 代"],
          ["发布前", head + " · 第 " + generation + " 代"],
          ["预览文件", "一直没人改过"],
        ],
        explanation,
      ]
    },
  },
})
