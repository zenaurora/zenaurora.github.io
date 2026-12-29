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
