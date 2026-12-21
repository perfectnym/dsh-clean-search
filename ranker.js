/**
 * ranker.js — 清爽搜索的搜索意图路由与多因子重排（零外部依赖）。
 *
 * 与 index.js 的 rank() 配合：
 *  - index.js 保留既有的品牌/考试/公司官网 tier、广告域名库、token 相关性等基础打分（tier/score）
 *  - 本模块负责：URL 规范化与双后缀安全的域名拆解、查询意图分类、按意图的奖惩、
 *    反软广/内容农场/SEO 堆砌/追踪参数降权、标题摘要近似去重、同域名折叠、badge 标注
 *
 * 设计原则：纯函数、可单测；不读文件、不发网络请求。
 */

/** 国内常见二级公共后缀（避免把 cpta.com.cn 的主域名主体提成 com）。 */
export const COMPOUND_TLDS = new Set([
  'com.cn', 'gov.cn', 'edu.cn', 'org.cn', 'net.cn', 'ac.cn', 'mil.cn',
  'com.hk', 'org.hk', 'edu.hk', 'gov.hk', 'com.tw', 'org.tw', 'edu.tw', 'gov.tw',
  'com.mo', 'org.mo', 'edu.mo', 'gov.mo',
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'co.jp', 'ne.jp', 'or.jp', 'ac.jp', 'go.jp',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au', 'com.sg', 'com.my',
])

/** 竞价 / 返利追踪参数（命中即视为推广落地页）。 */
const AD_TRACKING_PARAMS = new Set([
  'bd_vid', 'qhclickid', 'gclid', 'msclkid', 'hmsr', 'cps', 'aff_id', 'clickid',
  'gbraid', 'wbraid', 'fbclid',
])

/** 仅用于去重、不参与语义的噪音参数。 */
const STRIP_QUERY_PARAMS = new Set([
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
  'spm', 'from', 'isappinstalled', 'vd_source', 'igshid', 'ref', 'source', 'scene',
  'share', 'share_token',
])

/** 媒体站内的软广/商讯寄生路径（如 /shangxun/、/tuiguang/）。 */
const PARASITE_PATH_REGEX = /(^|\/)(shangxun|tuiguang|zhaoshang|jiameng|paihang|pinpai|advert|promotion|softad|ruanwen)(\/|[-_])|\/软文/i

/** SEO 聚合页/标签页路径（内容农场常见形态）。 */
const SEO_TAG_FARM_REGEX = /^\/(tag|tags|topic|wenda|ask|juhe|baike|search)(\/|$)/i

/** 典型"软件下载站"域名集合（仅 download 意图下惩罚）。 */
const DOWNLOAD_FARM_DOMAINS = new Set([
  'onlinedown.net', 'pc6.com', 'zol.com.cn', 'pconline.com.cn', 'crsky.com', 'duote.com',
  'downza.cn', 'yesky.com', 'softonic.com', 'cncrk.com', 'ddooo.com', 'mydown.com', 'xz7.com',
  'greenxf.com', 'pcsoft.com', 'xiazai.com', 'd9pc.com',
])

/** 技术场景可信信源（一手文档 / 代码托管 / 官方文档）。 */
const TECH_TRUSTED_DOMAINS = new Set([
  'github.com', 'stackoverflow.com', 'developer.mozilla.org', 'npmjs.com', 'pypi.org',
  'crates.io', 'pkg.go.dev', 'nodejs.org', 'react.dev', 'vuejs.org', 'python.org',
  'rust-lang.org', 'kernel.org', 'arxiv.org', 'learn.microsoft.com', 'docs.python.org',
  'readthedocs.io', 'w3.org', 'ietf.org', 'git-scm.com', 'docker.com', 'kubernetes.io',
])

/** 消费评测类"排行/导购"营销站。 */
const REVIEW_FARM_PATTERN = /(排行榜123|十大品牌|买购网|maigoo|phb123|chinapp\.com)/i

/** 内容农场 / 营销软文 / 洗稿常见句式。 */
const CONTENT_FARM_PATTERNS = [
  /在当今(数字化|信息化|快速发展)的时代/,
  /众所周知[，,]随着.{2,15}的不断?发展/,
  /(很多|不少)\s?(小伙伴|朋友|网友)都?在问(小编)?/,
  /(十大|10大).{1,10}(品牌|排行榜|排名).{0,8}(揭晓|盘点|推荐)/,
  /点击(下方|在线|免费)\s?(咨询|领取|获取报价|试用)/,
  /官方客服(电话|热线|微信)[:：\s]/,
]

const TRACKING_KEYS = new Set([...STRIP_QUERY_PARAMS, ...AD_TRACKING_PARAMS])

/**
 * 拆解 URL：返回规范化 key 与域名/路径拓扑特征。
 * 双后缀安全：www.cpta.com.cn → rootDomain=cpta.com.cn、sld=cpta。
 */
export function dissectUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl))
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return { valid: false, canonicalKey: String(rawUrl) }
    const host = u.hostname.toLowerCase()
    const bare = host.replace(/^www\./, '')
    const parts = bare.split('.')
    let rootDomain = bare
    let sld = parts[0] ?? ''
    if (parts.length >= 3) {
      const lastTwo = parts.slice(-2).join('.')
      if (COMPOUND_TLDS.has(lastTwo)) {
        rootDomain = parts.slice(-3).join('.')
        sld = parts[parts.length - 3] ?? ''
      } else {
        rootDomain = lastTwo
        sld = parts[parts.length - 2] ?? ''
      }
    } else if (parts.length === 2) {
      rootDomain = bare
      sld = parts[0]
    }
    const cleanPath = u.pathname.replace(/\/+$/, '')
    const pathSegments = cleanPath === '' ? [] : cleanPath.split('/').filter(Boolean)
    const isHomeLike = pathSegments.length === 0
      || (pathSegments.length === 1 && /^(cn|zh|zh-cn|en|index\.html?|home)$/i.test(pathSegments[0]))
    let hasAdTracking = false
    for (const [key, value] of u.searchParams.entries()) {
      const k = key.toLowerCase()
      if (AD_TRACKING_PARAMS.has(k) || (k === 'utm_medium' && /^(cpc|ppc|paid|ads)$/i.test(value))) {
        hasAdTracking = true
        break
      }
    }
    const norm = new URL(u.toString())
    norm.hash = ''
    const kept = []
    for (const [key, value] of norm.searchParams.entries()) {
      if (!TRACKING_KEYS.has(key.toLowerCase())) kept.push([key, value])
    }
    kept.sort(([a], [b]) => a.localeCompare(b))
    const query = kept.length === 0
      ? ''
      : '?' + kept.map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&')
    const path = norm.pathname.replace(/\/+$/, '') || '/'
    const canonicalKey = `${bare}${path}${query}`
    const pathname = u.pathname.toLowerCase()
    return {
      valid: true,
      host,
      bareHost: bare,
      rootDomain,
      sld,
      pathname: u.pathname,
      pathDepth: pathSegments.length,
      isHomeLike,
      hasAdTracking,
      isGovOrEdu: /(^|\.)(gov|edu)(\.cn)?$/i.test(rootDomain),
      isParasitePath: PARASITE_PATH_REGEX.test(pathname),
      isSeoTagFarm: SEO_TAG_FARM_REGEX.test(pathname),
      canonicalKey,
    }
  } catch {
    return { valid: false, canonicalKey: String(rawUrl) }
  }
}

/** 轻量查询意图分类（<1ms）：navigational / download / tech / review / general。 */
export function classifyQueryIntent(query) {
  const q = String(query ?? '').trim()
  const lower = q.toLowerCase()
  if (/(下载|安装包|客户端|最新版|绿色版|便携版|离线包|\bapk\b|\bdmg\b|\bmsi\b|\bexe\b|\.zip\b)/i.test(lower)) {
    return 'download'
  }
  if (/(error|exception|undefined|traceback|errno|cannot|failed to|报错|乱码|怎么配置|源码|\bsdk\b|docker|nginx|python|react|node\.?js|linux|\bsql\b|\bapi\b)\b/i.test(lower)
    || /[{}()[\];=]|_/.test(q)) {
    return 'tech'
  }
  if (/(哪个好|值得买|推荐|评测|测评|对比|避坑|排行榜|靠谱吗|智商税|平替)/.test(lower)) {
    return 'review'
  }
  if (/(官网|官方|登录|入口|查询|报名|考试|政务|银行|证券|交易所|公积金|社保|大学)$/.test(lower)
    || (q.length >= 2 && q.length <= 7 && !/[？?吗呢怎什为哪]/.test(q))) {
    return 'navigational'
  }
  return 'general'
}

/** 标题里分隔符堆砌程度（"XX官网_XX入口_XX怎么下载_XX客服"）。 */
export function countTitleSeoStuffing(title = '') {
  const separators = String(title).match(/[|｜_—－-]/g) ?? []
  return separators.length
}

/** 提取双字符 bigram 集合（标题+摘要近似去重用）。 */
export function toBigrams(text = '') {
  const clean = String(text).toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .slice(0, 140)
  const set = new Set()
  for (let i = 0; i < clean.length - 1; i += 1) set.add(clean.slice(i, i + 2))
  return set
}

export function jaccardSimilarity(setA, setB) {
  if (!setA || !setB || setA.size === 0 || setB.size === 0) return 0
  let inter = 0
  for (const x of setA) if (setB.has(x)) inter += 1
  return inter / (setA.size + setB.size - inter)
}

/** 域名清洗：去掉协议 / www / 路径 / 端口；非法返回空串。 */
export function normalizeBlockedDomain(value) {
  let v = String(value ?? '').trim().toLowerCase()
  if (v === '') return ''
  v = v.replace(/^https?:\/\//, '').split(/[/?#]/)[0].replace(/^www\./, '').replace(/:\d+$/, '').replace(/\.$/, '')
  if (v.length > 253 || !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/.test(v)) return ''
  return v
}

/** host 是否命中域名（等于或为其子域）。 */
export function hostMatchesDomain(host, domain) {
  const h = String(host ?? '').toLowerCase()
  const d = String(domain ?? '').toLowerCase()
  return d !== '' && (h === d || h.endsWith('.' + d))
}

/** host 是否被用户屏蔽（blocked 里可存 rootDomain 或具体 host）。 */
export function isBlockedHost(host, blockedDomains = []) {
  return blockedDomains.some(domain => hostMatchesDomain(host, domain))
}

/** 官方域名清洗（可含协议/路径/端口）。 */
export function normalizeOfficialDomain(value) {
  return normalizeBlockedDomain(value)
}

function normSlider(value, fallback = 1) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(Math.max(n > 1 ? n / 100 : n, 0), 1)
}

/**
 * 意图路由 + 多因子重排（在基础 tier/score 之上叠加）。
 *
 * @param {Array} rows 基础打分后的候选（需含 title/url/host/snippet/official/tier/score 等）
 * @param {string} query 用户原始查询
 * @param {object} options
 * @param {{rel?:number,fresh?:number,off?:number}} [options.sliders] 三滑杆（0-100 或 0-1）
 * @param {string[]} [options.officialHosts] 本查询的已知官网 host/domain（品牌/考试/公司/别名/用户置顶）
 * @param {string} [options.pinnedOfficialDomain] 用户置顶 / 东财反查的官网 domain
 * @param {string[]} [options.blockedDomains] 用户屏蔽域名
 * @param {{isAuthorityHost?:Function,adHostKind?:Function}} [options.hooks]
 * @param {number} [options.maxPerDomain=2]
 * @param {number} [options.limit=10]
 * @returns {{intent:string,results:Array,totalResults:number,blockedCount:number}}
 */
export function rerankSearchResults(rows = [], query = '', options = {}) {
  const {
    sliders = {},
    officialHosts = [],
    pinnedOfficialDomain = '',
    blockedDomains = [],
    hooks = {},
    maxPerDomain = 2,
    limit = 10,
    intent: forcedIntent,
  } = options

  const intent = forcedIntent ?? classifyQueryIntent(query)
  const wOff = normSlider(sliders.off, 1)
  const officialScale = intent === 'navigational' ? (0.8 + wOff * 0.9) : (0.4 + wOff * 0.6)
  const officialDomains = [...new Set([
    ...officialHosts.map(normalizeOfficialDomain),
    normalizeOfficialDomain(pinnedOfficialDomain),
  ].filter(Boolean))]
  const blocked = [...new Set(blockedDomains.map(normalizeBlockedDomain).filter(Boolean))]
  const perDomain = Math.min(Math.max(Math.round(Number(maxPerDomain) || 2), 1), 5)
  const limitN = Math.min(Math.max(Math.round(Number(limit) || 10), 1), 50)
  const cleanQueryCore = String(query).toLowerCase()
    .replace(/(官网|官方|网站|首页|登录|入口|下载|最新版|客户端|\s+)/g, '')
  const isAuthority = typeof hooks.isAuthorityHost === 'function' ? hooks.isAuthorityHost : () => false
  const adHostKind = typeof hooks.adHostKind === 'function' ? hooks.adHostKind : () => undefined

  const scored = []
  let blockedCount = 0
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row === null || typeof row !== 'object' || typeof row.url !== 'string') continue
    const u = dissectUrl(row.url)
    if (!u.valid || u.host === '') continue
    const host = row.host || u.host
    if (isBlockedHost(host, blocked) || isBlockedHost(u.bareHost, blocked)) { blockedCount += 1; continue }
    const fullText = `${row.title ?? ''} ${row.snippet ?? ''}`
    const govOrEdu = u.isGovOrEdu
    const authority = govOrEdu || Boolean(isAuthority(host))
    const officialMatch = officialDomains.length > 0 && officialDomains.some(domain => hostMatchesDomain(host, domain))
    const isExam = row.tier === 3

    // 未知官网自动嗅探（仅"寻址"意图 + 首页 + 无投放尾巴 + 非寄生路径）
    let autoOfficial = false
    if (!officialMatch && !govOrEdu && intent === 'navigational'
      && cleanQueryCore.length >= 2 && !/^(www|com|cn|net|org|gov|edu)$/.test(cleanQueryCore)
      && (u.sld === cleanQueryCore || (cleanQueryCore.length >= 4 && u.sld.includes(cleanQueryCore)))
      && u.isHomeLike && !u.hasAdTracking && !u.isParasitePath) {
      autoOfficial = true
    }
    const knownOfficial = officialMatch || isExam || autoOfficial

    let add = 0
    let warnBadge = null
    let intentBadge = null

    // ---- 全场景通用：反软广 / 反寄生 / 反内容农场 / 反追踪 ----
    if (u.isParasitePath && !knownOfficial) {
      add -= 14
      warnBadge = { type: 'warn', text: '媒体商讯/软广' }
    }
    if (u.isSeoTagFarm && !knownOfficial) add -= 6
    if (u.hasAdTracking && !knownOfficial) {
      add -= 8
      if (warnBadge === null) warnBadge = { type: 'warn', text: '推广落地页' }
    }
    const sepCount = countTitleSeoStuffing(row.title)
    if (sepCount >= 3 && !knownOfficial && !govOrEdu) add -= Math.min(8, (sepCount - 2) * 3)
    let farmHits = 0
    for (const pattern of CONTENT_FARM_PATTERNS) if (pattern.test(fullText)) farmHits += 1
    if (farmHits > 0 && !knownOfficial && !govOrEdu) {
      add -= 4 * farmHits
      if (farmHits >= 2 && warnBadge === null) warnBadge = { type: 'warn', text: '疑似营销软文' }
    }

    // ---- 按意图的专项奖惩 ----
    if (intent === 'download') {
      if (DOWNLOAD_FARM_DOMAINS.has(u.rootDomain) || adHostKind(host) === 'download') {
        add -= 12
        warnBadge = { type: 'warn', text: '第三方下载站' }
      } else if (/(官方下载|绿色版|最新版|免费下载)/.test(row.title ?? '')
        && !knownOfficial && u.rootDomain !== 'github.com' && !u.isHomeLike) {
        add -= 8
        if (warnBadge === null) warnBadge = { type: 'warn', text: '非官方下载页' }
      }
      if (u.rootDomain === 'github.com' && /\/releases\b/i.test(u.pathname)) {
        add += 8
        if (intentBadge === null) intentBadge = { type: 'authority', text: 'GitHub 官方发布' }
      }
    } else if (intent === 'tech') {
      if (TECH_TRUSTED_DOMAINS.has(u.rootDomain) || /^(docs|developer|dev)\./i.test(u.host)) {
        add += 6
        if (intentBadge === null) intentBadge = { type: 'authority', text: '技术文档/一手源' }
      }
      if (/\/(developer\/article|developer\/ask|aliyun\.com\/article|cloud\.tencent\.com\/developer\/information)\b/i.test(row.url)) add -= 4
    } else if (intent === 'review') {
      if (REVIEW_FARM_PATTERN.test(`${u.rootDomain} ${row.title ?? ''}`)) {
        add -= 10
        warnBadge = { type: 'warn', text: '排榜营销站' }
      }
    }

    // 已知官网 / 政务高校的轻微意图补强
    if (officialMatch || isExam || autoOfficial) {
      if (u.isHomeLike) add += 3 * officialScale
    } else if (authority && !u.isParasitePath && (intent === 'navigational' || /政策|公告|通知|官网|报名|法规|条例|规定|数据|统计|考试|指南|目录|标准|办法|文件|政府|部门|银行|利率|股票|指数|汇率|基金|期货|签证|护照|社保|公积金|税务|发票|驾照|违章|天气|预警|地震|台风|招标|采购|预算|规划|补贴|落户|居住证/.test(query))) {
      add += 2 * officialScale
    }

    const score = Number(row.score ?? 0) + add
    let tier = row.tier === 3 ? 3 : (row.official === true || row.tier === 2 ? 2 : 0)
    if (isExam) tier = 3
    else if (autoOfficial || officialMatch) tier = Math.max(tier, 2)
    if (u.isParasitePath && !knownOfficial) tier = 0

    let badge = warnBadge
    if (badge === null) {
      if (isExam) badge = { type: 'official', text: '官方报名入口' }
      else if (officialMatch || autoOfficial) badge = { type: 'official', text: autoOfficial && !officialMatch ? '疑似官网' : '官方站点' }
      else if (row.tier === 2 && row.official === true) badge = { type: 'official', text: '官方站点' }
      else if (intentBadge !== null) badge = intentBadge
      else if (govOrEdu) badge = { type: 'authority', text: '政务/高校' }
      else if (authority) badge = { type: 'authority', text: '权威机构' }
    }

    const priority = tier * 3 + (knownOfficial ? 1 : 0) + (authority ? 1 : 0)
    scored.push({
      ...row,
      official: row.official === true || autoOfficial || officialMatch,
      tier,
      score: Math.round(score * 100) / 100,
      badge,
      domain: u.rootDomain,
      _u: u,
      _bigrams: toBigrams(fullText),
      _pri: priority,
    })
  }

  scored.sort((a, b) => (b.tier - a.tier) || (b.score - a.score))

  // ---- 标题/摘要高重合去重（搬运镜像站）：优先保留更权威的一手源 ----
  const deduped = []
  for (const cand of scored) {
    let mirrorIdx = -1
    for (let i = 0; i < deduped.length; i += 1) {
      const kept = deduped[i]
      if (kept._u.rootDomain === cand._u.rootDomain) continue
      if (jaccardSimilarity(kept._bigrams, cand._bigrams) > 0.72) { mirrorIdx = i; break }
    }
    if (mirrorIdx >= 0) {
      if (cand._pri <= deduped[mirrorIdx]._pri) continue
      deduped.splice(mirrorIdx, 1)
    }
    deduped.push(cand)
  }
  deduped.sort((a, b) => (b.tier - a.tier) || (b.score - a.score))

  // ---- 同域名折叠（Host Clustering）：首页最多 maxPerDomain 条/域名，其余折叠进该域名最后一条主结果 ----
  const perDomainCount = new Map()
  const primary = []
  const overflow = []
  for (const row of deduped) {
    const key = row._u.rootDomain
    const count = perDomainCount.get(key) ?? 0
    if (primary.length < limitN && count < perDomain) {
      row.foldedResults = []
      perDomainCount.set(key, count + 1)
      primary.push(row)
    } else {
      overflow.push(row)
    }
  }
  for (const row of overflow) {
    const key = row._u.rootDomain
    let anchor = null
    for (let i = primary.length - 1; i >= 0; i -= 1) {
      if (primary[i]._u.rootDomain === key) { anchor = primary[i]; break }
    }
    if (anchor === null) continue
    anchor.foldedResults.push({
      title: row.title,
      url: row.url,
      host: row.host,
      domain: key,
      snippet: row.snippet ?? '',
      date: row.date ?? '',
      siteName: row.siteName ?? '',
      engine: row.engine ?? '',
      official: row.official === true,
      badge: row.badge ?? null,
    })
  }

  const results = primary.map(row => {
    const { _u, _bigrams, _pri, ...clean } = row
    return clean
  })
  let totalResults = 0
  for (const row of results) totalResults += 1 + (Array.isArray(row.foldedResults) ? row.foldedResults.length : 0)
  return { intent, results, totalResults, blockedCount }
}
