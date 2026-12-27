/** 网页检索的本地查询信号。只用原始问题编译一次，不读取偏好或联网。 */
import { queryCoverage } from './ranker.js'

const normalize = value => String(value ?? '').normalize('NFKC').toLowerCase()

// 第一项是全称。仅 hint 组的缩写可在普通中文问题中向上游补一个全称。
// 共享上下文的近义词只在本地匹配，不能把「提取文字」改写成「支取文字」。
const groups = [
  { words: ['社会保障卡', '社保卡'], hint: true },
  { words: ['社会保险', '社保'], hint: true, when: /缴费|缴纳|参保|转移|补缴|基数|断缴|待遇|查询|政策/ },
  { words: ['医疗保险', '医保'], hint: true, when: /报销|参保|缴费|门诊|住院|待遇|异地|政策|定点|结算/ },
  { words: ['住房公积金', '公积金'], when: /贷款|租房|买房|购房|提取|支取|缴存|异地|跨省|转移|查询/ },
  { words: ['异地', '跨省'], when: /公积金|医保|医疗保险|就医|社保|社会保险/ },
  { words: ['提取', '支取'], when: /公积金/ },
  { words: ['个人所得税', '个税'], hint: true },
  { words: ['住房贷款', '房贷'], when: /利率|还款|利息|提前|计算|政策/ },
  { words: ['贷款市场报价利率', 'LPR'], hint: true, when: /贷款|房贷|利率|银行|报价|基点/ },
  { words: ['新能源汽车', '新能源车'] },
  { words: ['机动车驾驶证', '驾驶证', '驾照'] },
  { words: ['居民身份证', '身份证'], when: /办理|补办|换领|到期|有效期/ },
  { words: ['大学英语四级', '英语四级', 'CET4', 'CET-4'] },
  { words: ['大学英语六级', '英语六级', 'CET6', 'CET-6'] },
  { words: ['人工智能', 'AI'], when: /模型|训练|推理|算法|算力|生成|智能体|大语言|深度学习|机器学习|行业|技术|芯片/ },
  { words: ['大语言模型', '大型语言模型', 'LLM'], hint: true },
  { words: ['检索增强生成', 'RAG'], hint: true, when: /检索|知识库|模型|向量|问答|\bllm\b/ },
  { words: ['自然语言处理', 'NLP'], hint: true, when: /文本|语言|语义|模型|分词|机器学习/ },
  { words: ['光学字符识别', '文字识别', 'OCR'], hint: true },
  { words: ['固态硬盘', 'SSD'], hint: true, when: /硬盘|磁盘|寿命|读写|存储|容量|固态|接口|安装|测速|\bnvme\b/ },
  { words: ['机械硬盘', 'HDD'], hint: true },
  { words: ['中央处理器', 'CPU'] },
  { words: ['图形处理器', 'GPU'] },
  { words: ['内存条', 'RAM'], when: /电脑|笔记本|主板|频率|插槽|双通道/ },
  { words: ['蓝屏', 'BSOD'] },
  { words: ['开源软件', '开放源代码软件'] },
  { words: ['容器编排', '容器调度'], when: /kubernetes|\bk8s\b/ },
  { words: ['Kubernetes', 'K8s'], hint: true },
  { words: ['JavaScript', 'JS'], hint: true, when: /前端|语法|函数|数组|异步|报错|脚本|浏览器|\bnode\b/ },
  { words: ['TypeScript', 'TS'], hint: true, when: /前端|语法|泛型|类型|编译|接口|报错/ },
  { words: ['更新日志', '更新记录', '变更日志', 'release notes', 'changelog'] },
]

// 最长词先匹配，同一段文本只替换一次，不能把「社保卡」再拆成「社保」。
const dictionary = new Map()
for (const group of groups) for (const word of group.words) dictionary.set(normalize(word), group)
const aliases = new RegExp([...dictionary.keys()].sort((a, b) => b.length - a.length).map(word => {
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return /^[a-z]/.test(word) ? `(?<![a-z0-9_.])${escaped}(?![a-z0-9_])` : escaped
}).join('|'), 'gu')

export function expandQuery(query, enabled = true) {
  const direct = queryCoverage(query)
  const literal = { coverage: direct, direct, hint: '' }
  const text = normalize(query)
  if (!enabled || /["“”]|(?:^|\s)(?:-\S|(?:site|lang|before|after):|or\s)|https?:\/\/|官网|官方网站|登录入口/.test(text)) return literal
  const active = new Map()
  for (const [word] of text.matchAll(aliases)) {
    const group = dictionary.get(word)
    if (group.when && !group.when.test(text)) continue
    // 用户已同时写出两种说法时不要把它们折成一个，也不重复追加。
    if (!active.has(group)) active.set(group, word)
    else if (active.get(group) !== word) active.set(group, null)
  }
  const replacements = new Map()
  let hint = ''
  for (const [group, source] of active) {
    if (!source) continue
    const full = group.words[0]
    if (!hint && group.hint && source !== normalize(full) && /\p{Script=Han}/u.test(text)
        && text !== source && !text.includes(normalize(full)) && text.length + full.length + 1 <= 128) hint = full
    for (const word of group.words) if (normalize(word) !== source) replacements.set(normalize(word), source)
  }
  if (!replacements.size) return literal
  const coverage = value => {
    const base = direct(value)
    if (base === 1 || !value) return base
    const original = normalize(value)
    const folded = original.replace(aliases, word => replacements.get(word) ?? word)
    return folded === original ? base : Math.max(base, 0.88 * direct(folded))
  }
  return { coverage, direct, hint }
}

// 时效是独立维度，不覆盖下载防广告、意图分类或手动置顶。
const profiles = {
  normal: { weight: 0.08 },
  historical: { weight: 0 },
  news: { weight: 0.30, halfLife: 2 },
  policy: { weight: 0.20, halfLife: 180 },
  release: { weight: 0.24, halfLife: 45 },
}
const releaseWords = /最新版本?|新版本|稳定版|正式版|版本更新|更新日志|更新记录|变更日志|发布说明|\b(?:latest (?:release|version)|release notes|changelog)\b/i
const policyWords = /政策|新规|条例|法规|实施细则|补贴标准|缴费标准|办事指南|\bregulations?\b/i
const newsWords = /最新消息|最新动态|最新进展|最新|今日|今天|实时|快讯|近期|近况|最近|本周|新闻(?!学|专业|史|传播)|\b(?:today|news|latest|recent)\b/i

export function timeProfile(query, { bounded = false, now = Date.now(), expand = true } = {}) {
  const text = normalize(query)
  const year = new Date(now + 8 * 3600000).getUTCFullYear()
  const pastYear = [...text.matchAll(/(?<![a-z0-9])(?:19|20)\d{2}(?!\d|元|万|亿|人|条|个)/g)].some(([y]) => Number(y) < year)
  const explicit = /历史|旧版|老版|往年|去年|前年|当年|回顾|沿革|存档|\b(?:archive|history|legacy)\b|\bv\d+\b|(?:版本|版号)\s*\d+/i
  const version = /\d+\.\d+(?!\d|\s*(?:[%元万亿倍折度]|公里|厘米|毫米|公斤|小时|美元|万元|亿元))/
  let kind = 'normal'
  if (bounded || pastYear || explicit.test(text) || version.test(text)) kind = 'historical'
  else if (policyWords.test(text)) kind = 'policy'
  else if (releaseWords.test(text) || /(?:软件|系统|驱动|固件|浏览器)版本/.test(text)) kind = 'release'
  else if (newsWords.test(text)) kind = 'news'

  const { weight, halfLife } = profiles[kind]
  // 「最新消息」等共同字样不是主题，例如「上海地铁最新消息」不能奖励「深圳楼市最新消息」。
  const subject = halfLife ? text.replace(releaseWords, ' ').replace(newsWords, ' ').replace(policyWords, ' ')
    .replace(/[?？]/g, '').replace(/(?:的|是什么|是多少|有哪些|怎么样)\s*$/g, '').trim() : ''
  const topic = subject && expandQuery(subject, expand).coverage
  const evaluate = (date, match = 1) => {
    if (!weight || typeof date !== 'string' || !/^\d{4}-\d\d-\d\d(?:[T ]|$)/.test(date)) return 0.5
    const age = (now - Date.parse(date)) / 86400000
    if (!Number.isFinite(age) || age < 0) return 0.5
    // Date.parse 会把非闰年 2 月 29 日等无效日期自动顺延。
    const day = date.slice(0, 10)
    if (new Date(day).toISOString().slice(0, 10) !== day) return 0.5
    if (!halfLife) return Math.max(0, 1 - age / 730)
    if (match < 0.4) return 0.5
    return 0.5 + (2 ** (-age / halfLife) - 0.5) * Math.min(1, match / 0.8)
  }
  return { kind, weight, evaluate, topic: topic || null }
}
