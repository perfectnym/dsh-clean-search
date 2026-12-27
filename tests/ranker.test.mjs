import test from 'node:test'
import assert from 'node:assert/strict'
import {
  dissectUrl, classifyQueryIntent, countTitleSeoStuffing, toBigrams, jaccardSimilarity,
  rerankSearchResults, normalizeBlockedDomain, isBlockedHost, hostMatchesDomain, queryCoverage,
} from '../ranker.js'

test('查询覆盖率：中文允许部分匹配，英文、编程语言和版本号保留边界', () => {
  const partial = queryCoverage('上海公积金异地提取流程')('上海住房公积金：异地提取办理流程')
  assert.ok(partial > 0.5 && partial < 1)
  assert.equal(queryCoverage('API')('rapid'), 0)
  assert.equal(queryCoverage('Ｃ＋＋ 3.12')('C++ 3.12'), 1)
  assert.equal(queryCoverage('C++ 3.12')('C 3.120'), 0)
  assert.equal(classifyQueryIntent('程序报错'), 'tech')
})

test('官网判断：已知品牌不接受同名异后缀，未知品牌不接受前缀相似站点', () => {
  for (const [host, officialHosts] of [['apple.example', ['apple.com']], ['applepromo.com', []]]) {
    const row = baseRow({ url: `https://${host}/`, title: 'Apple' })
    const [result] = rerankSearchResults([row], 'apple 官网', { officialHosts }).results
    assert.equal(result.tier, 0)
    assert.equal(result.official, false)
    assert.notEqual(result.badge?.type, 'official')
  }
})

function baseRow(over = {}) {
  const url = over.url ?? 'https://example.com/a'
  let host = 'example.com'
  try { host = new URL(url).hostname } catch { /* 保留默认 */ }
  return {
    title: '示例标题', url, host, snippet: '示例摘要', summary: '', siteName: '', date: '',
    engine: 'deepseek-search-api', official: false, sponsored: false, sponsoredKind: undefined,
    tier: 0, scores: { title: 0.5, snippet: 0.5, rank: 0.5, quality: 1, freshness: 0.5, total: 0.5 },
    score: 5,
    ...over,
  }
}

test('dissectUrl：双后缀主域名不会被拆成 com / gov / edu', () => {
  const cpta = dissectUrl('https://www.cpta.com.cn/')
  assert.equal(cpta.rootDomain, 'cpta.com.cn')
  assert.equal(cpta.sld, 'cpta')
  assert.equal(cpta.isGovOrEdu, false)
  const pbc = dissectUrl('https://www.pbc.gov.cn/zhengcehuobisi/')
  assert.equal(pbc.rootDomain, 'pbc.gov.cn')
  assert.equal(pbc.sld, 'pbc')
  assert.equal(pbc.isGovOrEdu, true)
  const thu = dissectUrl('https://www.tsinghua.edu.cn/index.html')
  assert.equal(thu.rootDomain, 'tsinghua.edu.cn')
  assert.equal(thu.sld, 'tsinghua')
  assert.equal(thu.isGovOrEdu, true)
  const bbc = dissectUrl('https://www.bbc.co.uk/news')
  assert.equal(bbc.rootDomain, 'bbc.co.uk')
  assert.equal(bbc.sld, 'bbc')
  assert.equal(dissectUrl('javascript:alert(1)').valid, false)
})

test('dissectUrl：追踪参数 / 寄生路径 / SEO 标签页 / 首页判定', () => {
  const tracked = dissectUrl('https://www.example.com/path/?utm_source=x&bd_vid=1&id=2#frag')
  assert.equal(tracked.hasAdTracking, true)
  assert.equal(tracked.canonicalKey, 'example.com/path?id=2')
  assert.equal(dissectUrl('https://news.example.com/shangxun/123.html').isParasitePath, true)
  assert.equal(dissectUrl('https://example.com/tuiguang/abc').isParasitePath, true)
  assert.equal(dissectUrl('https://example.com/tag/python').isSeoTagFarm, true)
  assert.equal(dissectUrl('https://example.com/news/2026/1.html').isHomeLike, false)
  assert.equal(dissectUrl('https://example.com/').isHomeLike, true)
  assert.equal(dissectUrl('https://example.com/zh-cn').isHomeLike, true)
})

test('classifyQueryIntent 覆盖五类意图', () => {
  assert.equal(classifyQueryIntent('Python 下载'), 'download')
  assert.equal(classifyQueryIntent('python read_csv 报错'), 'tech')
  assert.equal(classifyQueryIntent('某某 哪个好'), 'review')
  assert.equal(classifyQueryIntent('菜百官网'), 'navigational')
  assert.equal(classifyQueryIntent('今天天气怎么样'), 'general')
  assert.equal(classifyQueryIntent('清华大学'), 'navigational')
  assert.equal(classifyQueryIntent('pytorch'), 'navigational')
})

test('download 意图：第三方下载站降权并打标，官网首位', () => {
  const rows = [
    baseRow({ url: 'https://www.python.org/downloads/', title: 'Python 官方下载', score: 12 }),
    baseRow({ url: 'https://www.onlinedown.net/soft/123.htm', title: 'Python 下载 最新版 绿色版', score: 14 }),
    baseRow({ url: 'https://www.pc6.com/soft/555.html', title: 'Python 下载', score: 13 }),
  ]
  const out = rerankSearchResults(rows, 'Python 下载', {
    officialHosts: ['python.org'], sliders: { rel: 100, fresh: 100, off: 100 },
  })
  assert.equal(out.intent, 'download')
  assert.equal(out.results[0].host, 'www.python.org')
  assert.equal(out.results[0].badge.type, 'official')
  const farm = out.results.find(row => row.host === 'www.onlinedown.net')
  assert.equal(farm.badge.type, 'warn')
  assert.equal(farm.badge.text, '第三方下载站')
  assert.ok(farm.score < 14)
})

test('navigational 意图：SLD 与查询一致的首页自动识别为官网（疑似官网）', () => {
  const rows = [
    baseRow({ url: 'https://pytorch.org/', title: 'PyTorch', score: 4 }),
    baseRow({ url: 'https://www.zhihu.com/question/1', title: 'PyTorch 怎么用', score: 9 }),
  ]
  const out = rerankSearchResults(rows, 'pytorch', { sliders: { rel: 100, fresh: 100, off: 100 } })
  assert.equal(out.intent, 'navigational')
  const official = out.results.find(row => row.host === 'pytorch.org')
  assert.equal(official.tier, 2)
  assert.equal(official.badge.type, 'official')
  assert.equal(official.badge.text, '疑似官网')
  assert.equal(out.results[0].host, 'pytorch.org')
})

test('off 滑杆影响官网加成', () => {
  const rows = [baseRow({ url: 'https://pytorch.org/', score: 10 })]
  const high = rerankSearchResults(rows, 'pytorch', { sliders: { rel: 100, fresh: 100, off: 100 } })
  const low = rerankSearchResults(rows, 'pytorch', { sliders: { rel: 100, fresh: 100, off: 0 } })
  assert.ok(high.results[0].score > low.results[0].score)
})

test('反媒体寄生商讯路径：权威域名的软广路径也会被降级并打标', () => {
  const rows = [
    baseRow({ url: 'https://www.gov.cn/shangxun/123.html', title: '某医院培训招生', score: 11, tier: 2, official: true }),
    baseRow({ url: 'https://www.gov.cn/zhengce/2026/1.html', title: '政策文件', score: 9, tier: 2, official: true }),
  ]
  const out = rerankSearchResults(rows, '政策', { sliders: { rel: 100, fresh: 100, off: 100 } })
  const parasite = out.results.find(row => row.url.includes('shangxun'))
  assert.equal(parasite.tier, 0)
  assert.equal(parasite.badge.type, 'warn')
  assert.equal(parasite.badge.text, '媒体商讯/软广')
  assert.ok(out.results[0].url.includes('/zhengce/'))
})

test('内容农场与 SEO 堆砌降权并打标', () => {
  const rows = [
    baseRow({
      url: 'https://spam.example.com/a',
      title: '某某产品怎么样_价格_图片_评测_推荐',
      snippet: '在当今数字化的时代，众所周知，随着科技的发展，很多小伙伴都在问小编，十大品牌排行榜揭晓，点击下方领取。',
      score: 12,
    }),
    baseRow({ url: 'https://good.example.org/b', title: '正规评测：产品参数与价格', snippet: '参数对比与价格分析。', score: 10 }),
  ]
  const out = rerankSearchResults(rows, '产品 评测', { sliders: { rel: 100, fresh: 100, off: 100 } })
  const spam = out.results.find(row => row.host === 'spam.example.com')
  const good = out.results.find(row => row.host === 'good.example.org')
  assert.ok(spam.score < 5)
  assert.equal(good.score, 10)
  assert.equal(spam.badge.type, 'warn')
  assert.equal(spam.badge.text, '疑似营销软文')
  assert.equal(out.results[0].host, 'good.example.org')
})

test('近似搬运去重：保留更权威的一手源', () => {
  const title = 'Python 官方文档：csv 模块说明'
  const snippet = 'csv 模块实现了读写 CSV 表格数据的类，支持方言、分隔符与引号规则，本文介绍常用函数。'
  const source = baseRow({ url: 'https://docs.python.org/3/library/csv.html', title, snippet, score: 8 })
  const mirror = baseRow({ url: 'https://mirror.example.com/python-csv.html', title, snippet, score: 12 })
  const out = rerankSearchResults([mirror, source], 'python csv', {
    sliders: { rel: 100, fresh: 100, off: 100 },
    hooks: { isAuthorityHost: host => host === 'docs.python.org' },
  })
  assert.equal(out.results.length, 1)
  assert.equal(out.results[0].host, 'docs.python.org')
})

test('同域名折叠（maxPerDomain）与 limit / totalResults', () => {
  const rows = [
    baseRow({ url: 'https://example.com/1', title: '折叠测试 文章一', snippet: '内容一' , score: 9 }),
    baseRow({ url: 'https://example.com/2', title: '折叠测试 文章二', snippet: '内容二', score: 8 }),
    baseRow({ url: 'https://example.com/3', title: '折叠测试 文章三', snippet: '内容三', score: 7 }),
    baseRow({ url: 'https://example.com/4', title: '折叠测试 文章四', snippet: '内容四', score: 6 }),
    baseRow({ url: 'https://other.org/1', title: '折叠测试 其他站', snippet: '别的', score: 5 }),
  ]
  const out = rerankSearchResults(rows, '折叠测试', { maxPerDomain: 2, limit: 10 })
  const primary = out.results.filter(row => row.domain === 'example.com')
  assert.equal(primary.length, 2)
  assert.equal(primary[0].foldedResults.length, 0)
  assert.equal(primary[1].foldedResults.length, 2)
  assert.equal(out.results.length, 3)
  assert.equal(out.totalResults, 5)

  const limited = rerankSearchResults(rows, '折叠测试', { maxPerDomain: 2, limit: 1 })
  assert.equal(limited.results.length, 1)
  assert.equal(limited.results[0].foldedResults.length, 3)
  assert.equal(limited.totalResults, 4)
})

test('用户屏蔽域名被过滤', () => {
  const rows = [
    baseRow({ url: 'https://bad.example.com/x', score: 10 }),
    baseRow({ url: 'https://good.example.com/y', score: 5 }),
  ]
  const out = rerankSearchResults(rows, '测试', { blockedDomains: ['bad.example.com'] })
  assert.equal(out.blockedCount, 1)
  assert.ok(out.results.every(row => !row.host.includes('bad.example.com')))
  assert.equal(out.results.length, 1)
})

test('badge 优先级：官方域名命中 → 官方站点；权威域名 → 政务/高校；告警覆盖', () => {
  const official = baseRow({ url: 'https://www.brand.com/', title: 'Brand 官网', score: 10 })
  const out = rerankSearchResults([official], 'Brand 官网', {
    officialHosts: ['brand.com'], sliders: { rel: 100, fresh: 100, off: 100 },
  })
  const row = out.results[0]
  assert.equal(row.badge.type, 'official')
  assert.equal(row.badge.text, '官方站点')
  assert.equal(row.tier, 2)
  assert.equal(row.domain, 'brand.com')

  const gov = baseRow({ url: 'https://www.beijing.gov.cn/zhengce/1.html', title: '政策文件', score: 9 })
  const govOut = rerankSearchResults([gov], '政策', {
    sliders: { rel: 100, fresh: 100, off: 100 }, hooks: { isAuthorityHost: () => true },
  })
  assert.equal(govOut.results[0].badge.type, 'authority')
  assert.equal(govOut.results[0].badge.text, '政务/高校')
})

test('发布页：带推广参数的落地页降权并打标', () => {
  const rows = [
    baseRow({ url: 'https://ads.example.com/landing?bd_vid=abc', title: '产品官网', score: 12 }),
    baseRow({ url: 'https://labs.example.org/post', title: '产品测评', score: 8 }),
  ]
  const out = rerankSearchResults(rows, '产品测评', { sliders: { rel: 100, fresh: 100, off: 100 } })
  const ad = out.results.find(row => row.url.includes('bd_vid'))
  assert.equal(ad.badge.type, 'warn')
  assert.equal(ad.badge.text, '推广落地页')
  assert.ok(ad.score < 12)
  assert.equal(out.results[0].host, 'labs.example.org')
})

test('工具函数：SEO 堆砌计数 / bigram / 域名规范化 / 屏蔽匹配', () => {
  assert.equal(countTitleSeoStuffing('a_b_c_d'), 3)
  assert.equal(countTitleSeoStuffing('正常标题-副标题'), 1)
  const sim = jaccardSimilarity(toBigrams('Python csv 模块'), toBigrams('Python csv 模块'))
  assert.equal(sim, 1)
  assert.ok(jaccardSimilarity(toBigrams('完全不同的标题'), toBigrams('另外一个结果')) < 0.3)
  assert.equal(normalizeBlockedDomain('https://www.Bad.com/path?x=1'), 'bad.com')
  assert.equal(normalizeBlockedDomain('not a domain'), '')
  assert.equal(normalizeBlockedDomain('localhost'), '')
  assert.equal(isBlockedHost('www.bad.com', ['bad.com']), true)
  assert.equal(isBlockedHost('goodbad.com', ['bad.com']), false)
  assert.equal(hostMatchesDomain('sub.cpta.com.cn', 'cpta.com.cn'), true)
  assert.equal(hostMatchesDomain('cpta.com.cn.evil.com', 'cpta.com.cn'), false)
})

test('折叠区质量门禁：同域 warn 软广不进干净主卡折叠区，也不计入 totalResults', () => {
  const rows = [
    baseRow({ url: 'https://newsportal.com/a1', title: '折叠门禁 新闻一', snippet: '正常新闻内容一', score: 9 }),
    baseRow({ url: 'https://newsportal.com/a2', title: '折叠门禁 新闻二', snippet: '正常新闻内容二', score: 8 }),
    baseRow({ url: 'https://newsportal.com/a3', title: '折叠门禁 新闻三', snippet: '正常新闻内容三', score: 7 }),
    baseRow({ url: 'https://newsportal.com/shangxun/ad123.html', title: '折叠门禁 商讯软广', snippet: '软广内容', score: 12 }),
  ]
  const out = rerankSearchResults(rows, '折叠门禁', { maxPerDomain: 2, limit: 10, sliders: { rel: 100, fresh: 100, off: 100 } })
  assert.equal(out.results.length, 2)
  assert.equal(out.results[1].foldedResults.length, 1)
  assert.ok(out.results[1].foldedResults[0].url.includes('/a3'))
  assert.equal(out.totalResults, 3)
  assert.ok(!JSON.stringify(out).includes('shangxun'))
})

test('单主卡折叠上限 MAX_FOLDED_PER_ANCHOR = 5', () => {
  const rows = Array.from({ length: 10 }, (_, i) => baseRow({
    url: `https://farm.example.com/p${i}`,
    title: `折叠上限 第${i + 1}条`,
    snippet: `第${i + 1}条独特内容${'甲乙丙丁戊己庚辛壬癸'[i]}`,
    score: 10 - i,
  }))
  const out = rerankSearchResults(rows, '折叠上限', { maxPerDomain: 2, limit: 10 })
  assert.equal(out.results.length, 2)
  assert.equal(out.results[1].foldedResults.length, 5)
  assert.equal(out.totalResults, 7)
})

test('硬性风险项强制 tier=0：投放追踪 / 下载农场即使初始 tier=2 也不豁免', () => {
  const rows = [
    baseRow({ url: 'https://ads.example.com/landing?bd_vid=xx', title: '产品官网', snippet: '推广落地页', score: 12, tier: 2, official: true }),
    baseRow({ url: 'https://www.onlinedown.net/soft/1.htm', title: 'Python 下载 官方', snippet: '下载', score: 12, tier: 2, official: false }),
    baseRow({ url: 'https://good.example.org/a', title: 'Python 下载 正规页', snippet: '正常内容', score: 6 }),
  ]
  const dl = rerankSearchResults(rows, 'Python 下载', { sliders: { rel: 100, fresh: 100, off: 100 } })
  const farm = dl.results.find(row => row.host === 'www.onlinedown.net')
  assert.equal(farm.tier, 0)
  assert.equal(dl.results[0].host, 'good.example.org')
  const adOut = rerankSearchResults(rows, '产品测评', { sliders: { rel: 100, fresh: 100, off: 100 } })
  const ad = adOut.results.find(row => row.url.includes('bd_vid'))
  assert.equal(ad.tier, 0)
  assert.equal(ad.badge.type, 'warn')
})

test('疑似官网收紧：拒绝非 www 子域与 2 字母英文短词；www 主站仍识别', () => {
  const short = rerankSearchResults([baseRow({ url: 'https://ai.com/', title: 'AI', score: 9 })], 'ai', { sliders: { rel: 100, fresh: 100, off: 100 } })
  assert.equal(short.results[0].tier, 0)
  const sub = rerankSearchResults([baseRow({ url: 'https://promo.mybrand.com/', title: 'mybrand', score: 9 })], 'mybrand', { sliders: { rel: 100, fresh: 100, off: 100 } })
  assert.equal(sub.results[0].tier, 0)
  const www = rerankSearchResults([baseRow({ url: 'https://www.mybrand.com/', title: 'mybrand', score: 9 })], 'mybrand', { sliders: { rel: 100, fresh: 100, off: 100 } })
  assert.equal(www.results[0].tier, 2)
  assert.equal(www.results[0].badge.text, '疑似官网')
})
