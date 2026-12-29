const profiles = {
  savory: ["咸鲜派代表", "甜咸两碗摆在面前，你常常先端走咸的那一碗。"],
  sweet: ["甜口守护者", "有些东西得带点甜味，吃起来才对劲。"],
  bold: ["浓香鉴赏家", "有些味道隔着几张桌子就闻得见，你偏偏喜欢这一口。"],
  mild: ["清爽派食客", "几样气味特别抢戏的食材，你宁愿给同桌多留一点。"],
  mix: ["混搭尝鲜派", "两样东西放在一起好不好吃？你的办法是先来一大口。"],
  apart: ["原味守门员", "各有各的好味道，分开吃刚刚好。"],
  firm: ["嚼劲爱好者", "吃东西还得听个响。脆的、弹的、有嚼劲的都合你意。"],
  soft: ["软糯派掌门", "多煮一会儿，或是再熟一点，等到绵软才是好时候。"],
  either: ["随和饭搭子", "别人还在争哪种吃法最正宗，你已经两边都尝了一口。"],
}

type Taste = keyof typeof profiles
type Choice = [label: string, detail: string, taste?: Taste]
type Question = {
  art: string
  food: string
  prompt: string
  choices: [Choice, Choice, Choice, Choice]
}

export const questions: Question[] = [
  {
    art: "bowl",
    food: "豆腐脑",
    prompt: "豆腐脑，你想吃哪一碗？",
    choices: [
      ["咸口", "浇上卤汁，撒点榨菜和虾皮", "savory"],
      ["甜口", "淋勺红糖水，再加点红豆", "sweet"],
      ["麻辣", "红油、花椒和花生碎"],
      ["都喜欢", "哪碗先来吃哪碗", "either"],
    ],
  },
  {
    art: "cilantro",
    food: "香菜",
    prompt: "老板问，香菜加吗？",
    choices: [
      ["多加", "最好再单独来一碟", "bold"],
      ["少加", "撒几片提个味就好"],
      ["随意", "放不放都行", "either"],
      ["别放", "一根也得挑出来", "mild"],
    ],
  },
  {
    art: "pizza",
    food: "菠萝披萨",
    prompt: "披萨上可以放菠萝吗？",
    choices: [
      ["必须放", "就爱芝士里那一口酸甜", "mix"],
      ["看搭配", "配火腿的话就行"],
      ["分开吃", "菠萝可以另外装一碗", "apart"],
      ["都可以", "大家点什么我吃什么", "either"],
    ],
  },
  {
    art: "zongzi",
    food: "粽子",
    prompt: "剥开粽叶，想吃到什么？",
    choices: [
      ["蛋黄鲜肉", "最好有一整颗咸蛋黄", "savory"],
      ["蜜枣豆沙", "从里到外都是甜的", "sweet"],
      ["白粽蘸糖", "白糖还没化的时候最好吃", "sweet"],
      ["甜咸都爱", "一只肉粽，一只甜粽", "either"],
    ],
  },
  {
    art: "peach",
    food: "桃子",
    prompt: "桃子熟到哪一步最好吃？",
    choices: [
      ["脆桃", "咬下去要有咔嚓声", "firm"],
      ["刚刚好", "果肉还有点硬，汁水已经足了"],
      ["软桃", "能撕开皮，吸着吃", "soft"],
      ["都喜欢", "当季的桃子都好吃", "either"],
    ],
  },
  {
    art: "curry",
    food: "咖喱饭",
    prompt: "咖喱饭上桌，拌不拌？",
    choices: [
      ["全拌匀", "每粒米都要裹上咖喱", "mix"],
      ["拌一角", "吃到哪儿拌到哪儿"],
      ["不拌", "一口白饭，一口咖喱", "apart"],
      ["看心情", "有时拌，有时不拌", "either"],
    ],
  },
  {
    art: "durian",
    food: "榴莲",
    prompt: "刚开的榴莲，来一块吗？",
    choices: [
      ["来两块", "闻着味儿就过来了", "bold"],
      ["来一小口", "尝尝就够了"],
      ["只吃甜点", "做成榴莲千层就行"],
      ["先不了", "我去开个窗", "mild"],
    ],
  },
  {
    art: "tomato",
    food: "番茄炒蛋",
    prompt: "番茄炒蛋，要不要放糖？",
    choices: [
      ["要甜一点", "汤汁酸酸甜甜才下饭", "sweet"],
      ["就一小撮", "能压住酸味就好"],
      ["只放盐", "吃的就是那口咸鲜", "savory"],
      ["都可以", "能留点汤拌饭就行", "either"],
    ],
  },
  {
    art: "noodles",
    food: "方便面",
    prompt: "方便面，什么时候开吃？",
    choices: [
      ["刚散开", "面条还得有点硬芯", "firm"],
      ["按时吃", "包装上说几分钟就几分钟"],
      ["多泡会儿", "软软的，吸饱汤汁", "soft"],
      ["直接干吃", "捏碎了，撒料摇一摇", "firm"],
    ],
  },
  {
    art: "fries",
    food: "薯条和冰淇淋",
    prompt: "薯条要不要蘸冰淇淋？",
    choices: [
      ["每根都蘸", "趁薯条还烫，冰淇淋还凉", "mix"],
      ["试两根", "偶尔换个口味"],
      ["分开吃", "薯条还是配番茄酱吧", "apart"],
      ["都行", "有人递过来就接着", "either"],
    ],
  },
  {
    art: "egg",
    food: "皮蛋",
    prompt: "凉拌皮蛋，你会夹几块？",
    choices: [
      ["多来几块", "溏心的那几块留给我", "bold"],
      ["尝一块", "要多配点姜醋汁"],
      ["只喝粥", "煮进皮蛋瘦肉粥才吃"],
      ["一块也不", "这味道我吃不惯", "mild"],
    ],
  },
  {
    art: "bread",
    food: "面包",
    prompt: "路过面包店，你会带走哪个？",
    choices: [
      ["硬欧包", "外壳酥脆，越嚼越香", "firm"],
      ["软餐包", "撕开像云朵一样松软", "soft"],
      ["盐面包", "底要脆，里面要软"],
      ["都喜欢", "哪个刚出炉就买哪个", "either"],
    ],
  },
  {
    art: "tangyuan",
    food: "汤圆",
    prompt: "咬开汤圆，想吃到什么馅？",
    choices: [
      ["黑芝麻", "一口咬下去，甜馅流出来", "sweet"],
      ["鲜肉", "糯米皮包着一汪肉汁", "savory"],
      ["不包馅", "小圆子煮一碗就很好"],
      ["甜咸都爱", "两种分两碗盛", "either"],
    ],
  },
  {
    art: "mint",
    food: "薄荷巧克力",
    prompt: "巧克力里加薄荷，怎么样？",
    choices: [
      ["绝配", "越凉越好吃", "mix"],
      ["淡一点", "留一点点清凉就好"],
      ["不要薄荷", "总让我想起刷牙", "apart"],
      ["都喜欢", "是巧克力就行", "either"],
    ],
  },
  {
    art: "root",
    food: "折耳根",
    prompt: "凉拌折耳根，你吃得惯吗？",
    choices: [
      ["很喜欢", "凉拌一盘我能吃完", "bold"],
      ["少来一点", "切碎了放蘸水里"],
      ["只吃叶子", "根的味道有点重"],
      ["吃不惯", "闻到鱼腥味就想躲", "mild"],
    ],
  },
  {
    art: "tea",
    food: "奶茶小料",
    prompt: "最后点杯奶茶，加什么料？",
    choices: [
      ["脆波波", "咬下去咯吱咯吱", "firm"],
      ["芋泥", "绵绵糯糯，挂满杯壁", "soft"],
      ["都加", "一半小料，一半奶茶", "either"],
      ["不加料", "一口气喝到底"],
    ],
  },
]

// 每组各有四道题。只用有明确倾向的回答，方向相反的选择互相抵消。
const opposites: [Taste, Taste][] = [
  ["savory", "sweet"],
  ["bold", "mild"],
  ["mix", "apart"],
  ["firm", "soft"],
]

export function getTicket(answers: (number | null)[]) {
  const items = answers.flatMap((answer, index) => {
    if (answer === null) return []
    const { food, choices } = questions[index]
    const [label, , taste] = choices[answer]
    return [{ index, food, label, taste }]
  })
  if (!items.length) {
    return {
      title: "小票还是空的",
      description: "你跳过了所有题。挑几样吃过的，就能看看自己的口味。",
      items,
      highlights: [],
    }
  }

  const count = (taste: Taste) =>
    items.filter((item) => item.taste === taste).length
  // “都可以”横跨多组，至少四次才优先考虑。
  let score = Math.max(1, count("either") - 2)
  let winner: Taste | undefined = score > 1 ? "either" : undefined
  for (const [a, b] of opposites) {
    const difference = count(a) - count(b)
    if (Math.abs(difference) > score) {
      winner = difference > 0 ? a : b
      score = Math.abs(difference)
    }
  }
  const [title, description] = winner
    ? profiles[winner]
    : ["自成一派", "每道菜都有自己的吃法，一句甜党或咸党可概括不了你。"]
  const highlights = winner
    ? items.filter((item) => item.taste === winner)
    : items
  return { title, description, items, highlights: highlights.slice(0, 4) }
}
