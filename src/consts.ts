import type { SvgComponent } from "astro/types"
import Email from "@/assets/icons/email.svg"
import GitHub from "@/assets/icons/github.svg"
import RSS from "@/assets/icons/rss.svg"
import Twitter from "@/assets/icons/twitter.svg"

export const SITE = {
  title: "maokaihe's blog",
  description: "My blog built with astro-erudite.",
  author: "maokaihe",
  locale: "en-US",
  dir: "ltr",
  defaultPageImage: "/static/opengraph-image.png",
  defaultPostImage: "/static/1200x630.png",
  featuredPostCount: 2,
} as const

export const TUTORS = [
  {
    href: "/blog/layerfs/",
    label: "LayerFS 源码课",
    description:
      "四个 Agent 共用一份项目。用 20 课从第一次挂载读到并发提交、冲突恢复和性能评审。",
  },
  {
    href: "/blog/firecracker-architecture/",
    label: "Firecracker 整体架构",
    description:
      "一张图串起十二课。跟着一次读盘和一次暂停，看 API、VMM 和 vCPU 线程谁在等谁。",
  },
  {
    href: "/blog/firecracker/",
    label: "Firecracker 第一课",
    description:
      "跟着一次开机、读盘和暂停，弄懂一台 microVM。附分步演示和自测。",
  },
  {
    href: "/blog/firecracker-start/",
    label: "Firecracker 第二课",
    description:
      "三次开机，两个 400。沿着 InstanceStart 读懂配置如何变成一台虚机。",
  },
  {
    href: "/blog/firecracker-boot-source/",
    label: "Firecracker 第三课",
    description:
      "内核换了，为什么还启动旧版本？沿着文件句柄读模块分工，再看三次真实的设计改动。",
  },
  {
    href: "/blog/firecracker-memory/",
    label: "Firecracker 第四课",
    description:
      "给虚机分配 4 GiB 内存，沿着一个字节看加载器和 vCPU 怎么找到同一页。",
  },
  {
    href: "/blog/firecracker-vcpu/",
    label: "Firecracker 第五课",
    description:
      "一条读指令让 vCPU 三次进出 KVM。跟着两个寄存器找出安全暂停的位置。",
  },
  {
    href: "/blog/firecracker-mmio/",
    label: "Firecracker 第六课",
    description:
      "读设备寄存器和通知队列走不同的路。对照 MMIO 与 ioeventfd，看看哪一步回到 Rust。",
  },
  {
    href: "/blog/firecracker-block/",
    label: "Firecracker 第七课",
    description:
      "跟着 4 KiB 的读请求穿过两套队列，找出客体真正能使用数据的时刻。",
  },
  {
    href: "/blog/firecracker-net/",
    label: "Firecracker 第八课",
    description:
      "从 TAP 到客体网卡，分别耗尽缓冲区和限流额度，看看谁会唤醒接收流程。",
  },
  {
    href: "/blog/firecracker-vsock/",
    label: "Firecracker 第九课",
    description:
      "不给虚机配网卡。沿一条 vsock 连接，给客体里的 Agent 送去任务。",
  },
  {
    href: "/blog/firecracker-jailer/",
    label: "Firecracker 第十课",
    description:
      "两台虚机用着相同的路径。沿 Jailer 的启动过程分清目录、身份和资源限制。",
  },
  {
    href: "/blog/firecracker-snapshot/",
    label: "Firecracker 第十一课",
    description:
      "虚机暂停了，快照仍可能漏掉一次中断。试着调换设备和 KVM 的保存顺序。",
  },
  {
    href: "/blog/firecracker-sandbox/",
    label: "Firecracker 第十二课",
    description:
      "读完第一行，故意丢掉回信。用 SQLite 练习处理重试、迟到的结果和沙箱回收。",
  },
  {
    href: "/blog/firecracker-workspace/",
    label: "Firecracker 番外篇",
    description:
      "工作区搬出虚机后，谁能覆盖 preview.png？从 Firecracker 和 Bowl 的源码看存算分离的取舍。",
  },
  {
    href: "/blog/firecracker-vfs/",
    label: "Linux VFS",
    description:
      "切换文件的打开和保存方式，看看同一个路径为什么能读出两个版本。",
  },
  {
    href: "/blog/firecracker-kvm/",
    label: "KVM",
    description: "从一条 x86 指令出发，跟踪虚拟 CPU 什么时候把控制权交回宿主。",
  },
  {
    href: "/blog/firecracker-virtio/",
    label: "VirtIO",
    description: "反转一次磁盘请求，算出设备究竟给客体写回了多少字节。",
  },
  {
    href: "/blog/firecracker-paging/",
    label: "两阶段地址翻译",
    description: "客体查四级页表，宿主也查四级，一共查几次？",
  },
  {
    href: "/blog/firecracker-eventfd/",
    label: "eventfd",
    description: "向 0 号队列写了三次 0，怎么读回一个 3？",
  },
  {
    href: "/blog/firecracker-barriers/",
    label: "内存屏障",
    description: "队列里有活，为什么两头都睡了？",
  },
  {
    href: "/blog/firecracker-io-uring/",
    label: "io_uring",
    description: "提交队列和完成队列都空了，为什么还塞不进第三笔读？",
  },
  {
    href: "/blog/firecracker-epoll/",
    label: "epoll",
    description: "管道里还剩一个字节，为什么等不到下一次可读？",
  },
  {
    href: "/blog/firecracker-rate-limiter/",
    label: "令牌桶与背压",
    description: "800 字节过不去，1001 字节反而能过？",
  },
  {
    href: "/blog/firecracker-cgroup/",
    label: "cgroup v2",
    description: "给虚机加一颗 vCPU，为什么更早用完了 CPU？",
  },
  {
    href: "/blog/firecracker-cow/",
    label: "写时复制",
    description: "从同一份快照开两台虚机，改一个字节会多占多少内存？",
  },
  {
    href: "/blog/firecracker-idempotency/",
    label: "幂等与重试",
    description: "数据库里只有一个结果，为什么用户收到了两条通知？",
  },
  {
    href: "/tutor/redis-io/",
    label: "Redis I/O",
    description: "从 I/O 多路复用到 Reactor 与 Proactor 的静态自学页。",
  },
] as const

export const NAVIGATION = [
  { href: "/blog", label: "Blog" },
  { href: "/tutor", label: "Tutor" },
  { href: "/now", label: "Now" },
  { href: "/timeline", label: "Timeline" },
  { href: "/papers", label: "Papers" },
  { href: "/daily", label: "Daily" },
  { href: "/projects", label: "Projects" },
  { href: "/authors", label: "Authors" },
] as const

export const SOCIALS: { href: string; label: string; icon: SvgComponent }[] = [
  { href: "https://github.com/zenaurora", label: "GitHub", icon: GitHub },
  { href: "https://x.com/ecrofmaomao", label: "Twitter", icon: Twitter },
  { href: "mailto:ecrofmaomao@gmail.com", label: "Email", icon: Email },
  { href: "/rss.xml", label: "RSS", icon: RSS },
]
