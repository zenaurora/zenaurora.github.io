import { mountLabs } from "./lab.js"

// Only the outstanding read takes time in this example. Both the vCPU
// acknowledgements and all snapshot work after draining I/O are instantaneous.
const pauseAt = 1
const readDoneAt = 8

mountLabs({
  runtime: {
    fields: [
      [
        "queues",
        "num_queues",
        [
          ["inline", "省略"],
          ["threaded", "填 1"],
        ],
      ],
      [
        "engine",
        "io_engine",
        [
          ["sync", "Sync"],
          ["async", "Async"],
        ],
      ],
    ],
    describe({ queues, engine }) {
      const inline = queues === "inline"
      const sync = engine === "sync"
      const owner = inline ? "VMM 主线程" : "fc_q0_data"
      const pauseDoneAt = inline && sync ? readDoneAt : pauseAt
      const pauseWait = pauseDoneAt - pauseAt
      const snapshotWait = readDoneAt - pauseDoneAt
      const onPause = pauseWait
        ? "API 请求已送达。主线程仍在读盘，无法发出暂停命令。"
        : "主线程发出暂停命令，收齐两颗 vCPU 的回执，开始准备快照。"
      const onReadDone = sync
        ? inline
          ? "主线程归还描述符，终于能处理暂停。快照不必再等这笔读。"
          : "磁盘线程结束同步读，才能处理主线程送来的暂停消息，交回队列状态。"
        : owner + " 在准备快照时等到异步完成，处理结果并归还描述符。"
      return [
        `暂停等 ${pauseWait} ms，快照再等 ${snapshotWait} ms`,
        [
          [
            "0 ms",
            owner + (sync ? " 开始同步读。" : " 提交异步读，回到事件循环。"),
          ],
          [`${pauseAt} ms`, onPause],
          [`${readDoneAt} ms`, onReadDone],
        ],
        inline
          ? "磁盘和管理请求共用一条线程。试着只切换 I/O 引擎。"
          : "客体仍只有一条队列。独立的磁盘线程也要应答快照请求。",
      ]
    },
  },
})
