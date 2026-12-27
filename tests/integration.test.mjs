import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { apply } from '../index.js'

const root = await mkdtemp(join(tmpdir(), 'clean-search-it-'))
process.env.DSH_HOME = root
after(async () => { await rm(root, { recursive: true, force: true }) })

const API_BASE = '/dsh-clean-search/api/'

function makeHarness(config = {}) {
  const routes = new Map()
  const ctx = {
    get(name) {
      if (name === 'credentials') {
        return { resolve: async key => ({ value: key === 'DEEPSEEK_API_KEY' ? 'sk-test' : '' }) }
      }
      return undefined
    },
    inject(_deps, fn) {
      fn({
        webServer: {
          register({ path, handler }) { routes.set(path, handler); return () => routes.delete(path) },
        },
      })
    },
    effect(fn) { try { return fn() } catch { return undefined } },
  }
  apply(ctx, config)
  return routes
}

function invoke(routes, name, { method = 'GET', query = {}, body } = {}) {
  const handler = routes.get(API_BASE + name)
  assert.ok(handler, 'route should be registered: ' + name)
  const request = new Readable({ read() {} })
  request.url = API_BASE + name + (Object.keys(query).length > 0 ? '?' + new URLSearchParams(query).toString() : '')
  request.method = method
  request.headers = { 'content-type': 'application/json' }
  if (body !== undefined) request.push(typeof body === 'string' ? body : JSON.stringify(body))
  request.push(null)
  return new Promise((resolve, reject) => {
    const response = {
      status: 0,
      writeHead(status) { this.status = status },
      end(payload) {
        let parsed = payload
        try { parsed = payload ? JSON.parse(payload) : null } catch { /* 保留原文 */ }
        resolve({ status: this.status, body: parsed })
      },
    }
    Promise.resolve(handler(request, response)).catch(reject)
  })
}

async function withFetch(handler, fn) {
  const previous = globalThis.fetch
  globalThis.fetch = handler
  try { return await fn() } finally { globalThis.fetch = previous }
}

function jsonResponse(value) {
  return new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } })
}

test('DSH 清单、客户端加载标识、补丁名称和语言文件一致，图片模块随包分发', async () => {
  const read = path => readFile(new URL('../' + path, import.meta.url), 'utf8')
  const pkg = JSON.parse(await read('package.json'))
  const client = await read(pkg.exports['./client'])
  const patch = await read(pkg.dsh.bundle.patch)
  assert.equal(pkg.name, '@perfectnym/dsh-clean-search')
  assert.equal(client.match(/__ModuleLoader__\.load\(\{\s*id: '([^']+)'/)?.[1], pkg.name)
  assert.equal(patch.match(/^\s*name: '([^']+)'/m)?.[1], pkg.name)
  assert.match(patch, /- id: clean-search\s/)
  assert.ok(client.includes("key: 'clean-search'") && client.includes("'dsh-clean-search:history'"))
  assert.ok(pkg.files.includes('image-search.js'))
  assert.ok(pkg.files.includes('query-signals.js'))
  assert.equal(pkg.version, (await invoke(makeHarness(), 'status')).body.version)
  for (const lang of ['zh', 'en']) assert.ok(JSON.parse(await read(`locale/${lang}.json`)).meta.description)
})

test('网页筛选：原始问题、操作符、站点复核、图标、缓存隔离与重排复用', async () => {
  const routes = makeHarness()
  const calls = []
  const query = { q: '12306', site: 'example.net', excludeSite: 'ad.example.net', exact: '1',
    after: '2026-01-01', before: '2026-12-31', lang: 'zh' }
  const icon = 'https://static.example.net/favicon.png'
  await withFetch(searchFetch([
    { title: '12306 车票', url: 'https://rail.example.net/tickets', site_icon: icon },
    { title: '12306 广告', url: 'https://a.ad.example.net/' },
    { title: '12306 假站', url: 'https://notexample.net/' },
  ], body => calls.push(body)), async () => {
    const first = await invoke(routes, 'search', { query })
    assert.equal(first.status, 200)
    assert.equal(calls[0].type, 'text')
    assert.equal(calls[0].ori_question, '12306')
    assert.equal(calls[0].query, '"12306" site:example.net -site:ad.example.net lang:zh after:2026-01-01 before:2026-12-31')
    assert.equal(first.body.special, null)
    assert.deepEqual(first.body.results.map(row => row.url), ['https://rail.example.net/tickets'])
    assert.equal(first.body.results[0].siteIcon, icon)
    assert.equal((await invoke(routes, 'search', { query: { ...query, rel: 0.1 } })).body.cacheHit, true)
    for (const change of [{ lang: 'en' }, { q: '12 306' }, { exact: '0' }]) {
      assert.equal((await invoke(routes, 'search', { query: { ...query, ...change } })).body.cacheHit, false)
    }
    assert.equal(calls.length, 4)
  })
})

test('网页检索：自动补官网仍传 ori_question，空结果与缓存不增加预估费用', async () => {
  const routes = makeHarness()
  const calls = []
  const before = (await invoke(routes, 'usage')).body.today.cost
  await withFetch(searchFetch([], body => calls.push(body)), async () => {
    const query = { q: '知乎' }
    const first = await invoke(routes, 'search', { query: { ...query, fresh: '1' } })
    assert.equal(first.status, 200)
    assert.equal(calls[0].query, '知乎 官网')
    assert.equal(calls[0].ori_question, '知乎')
    assert.equal((await invoke(routes, 'search', { query })).body.cacheHit, true)
    assert.equal(calls.length, 1)
  })
  assert.equal((await invoke(routes, 'usage')).body.today.cost, before)
})

test('网页筛选：域名注入、错误语言和无效日期在检索前拦截', async () => {
  const routes = makeHarness()
  for (const [params, code] of [
    [{ site: 'a.com -site:b.com' }, 'BAD_SITE'], [{ excludeSite: 'https://a.com' }, 'BAD_SITE'],
    [{ lang: 'zh en' }, 'BAD_LANGUAGE'], [{ after: '2026-02-29' }, 'BAD_DATE'],
    [{ after: '2026-12-01', before: '2026-01-01' }, 'BAD_DATE'],
  ]) {
    const res = await invoke(routes, 'search', { query: { q: 'test', ...params } })
    assert.equal(res.status, 400)
    assert.equal(res.body.error, code)
  }
})

test('图片路由：继承屏蔽、区分搜索和识图费用，用量日志不含图片、描述、签名或密钥', async () => {
  const routes = makeHarness()
  const post = body => invoke(routes, 'image-search', { method: 'POST', body })
  const image = 'data:image/jpeg;base64,/9j/2Q=='
  const region = { x_min: 0.2, x_max: 0.6, y_min: 0, y_max: 1 }
  const before = (await invoke(routes, 'usage')).body.today
  const calls = []
  const block = await invoke(routes, 'feedback', { method: 'POST', body: { action: 'block_domain', domain: 'block-pictures.net' } })
  assert.equal(block.status, 200)
  await withFetch(async (url, opts) => {
    const body = JSON.parse(opts.body)
    calls.push(body)
    if (url.endsWith('/messages')) return jsonResponse({ content: [{ type: 'text', text: '识图私密结果' }] })
    return jsonResponse({ type: body.type, results: body.image ? [
      { url: 'https://a.block-pictures.net/', image: { url: 'https://cdn.example.org/a' } },
      { url: 'https://page.example.org/', image: { url: 'https://cdn.example.org/b?sig=privateSig' } },
    ] : [] })
  }, async () => {
    const match = await post({ query: '搜图私密条件', image, region })
    assert.equal(match.status, 200)
    assert.deepEqual(match.body.images.map(row => row.pageUrl), ['https://page.example.org/'])
    assert.equal(match.body.billable, true)
    assert.deepEqual(calls[0].image, { base64: '/9j/2Q==', region })
    assert.equal((await post({ query: '搜图私密条件' })).body.billable, false)
    assert.equal((await post({ mode: 'recognize', image })).body.recognition, '识图私密结果')
    assert.equal(calls.length, 3)
    assert.equal(calls[2].tools, undefined)
  })
  const stats = (await invoke(routes, 'usage')).body.today
  assert.equal(stats.count - before.count, 2)
  assert.equal(stats.imageCount - before.imageCount, 2)
  assert.equal(stats.recognitionCount - before.recognitionCount, 1)
  assert.equal(Math.round((stats.cost - before.cost) * 1000), 5)
  const log = await readFile(join(root, 'clean-search', 'search-usage.jsonl'), 'utf8')
  assert.doesNotMatch(log, /私密|privateSig|sk-test|9j\/2Q/)
  await invoke(routes, 'feedback', { method: 'POST', body: { action: 'unblock_domain', domain: 'block-pictures.net' } })
})

test('图片路由：拒绝非 POST、错误 JSON、无效选区；上游报错不泄露请求内容', async () => {
  const routes = makeHarness()
  const post = body => invoke(routes, 'image-search', { method: 'POST', body })
  assert.equal((await invoke(routes, 'image-search')).status, 405)
  for (const body of ['{', 'null', '[]']) assert.equal((await post(body)).body.error, 'BAD_JSON')
  assert.equal((await post({ query: 'a', region: {} })).body.error, 'BAD_REGION')
  await withFetch(async () => new Response('private', { status: 429 }), async () => {
    assert.deepEqual(await post({ query: 'a' }), { status: 429, body: { error: 'RATE_LIMITED' } })
  })
})

/** 同时处理 smartbox（返回失败 → 不识别股票）与 DeepSeek Search API 的 mock fetch。 */
function searchFetch(results, onSearchBody) {
  return async (url, options = {}) => {
    const text = String(url)
    if (text.includes('smartbox.gtimg.cn')) return new Response('', { status: 500 })
    if (text.includes('api.deepseek.com/v1/tools/search')) {
      if (typeof onSearchBody === 'function') onSearchBody(JSON.parse(options.body))
      return jsonResponse({ results })
    }
    throw new Error('unexpected fetch: ' + text)
  }
}

/** 走真实 POST /api/feedback 置顶；返回响应体（含服务端签发的 pin.token / previousDomain）。 */
async function pinOfficial(routes, query, domain) {
  const res = await invoke(routes, 'feedback', { method: 'POST', body: { action: 'pin_official', query, domain } })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  return res.body
}

/** 走真实 POST /api/feedback 撤销置顶（与 client 的撤销条发送的 payload 同形：action + token）。 */
async function undoPinOfficial(routes, token) {
  const res = await invoke(routes, 'feedback', { method: 'POST', body: { action: 'undo_pin_official', token } })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  return res.body
}

/** 按当前服务端偏好重新拉一次搜索结果，模拟用户看到的刷新后界面数据。 */
async function searchSnapshot(routes, query, results) {
  let payload = null
  await withFetch(searchFetch(results), async () => {
    const res = await invoke(routes, 'search', { query: { q: query } })
    assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 300))
    payload = res.body
  })
  return payload
}

// 同一组冻结候选跑真实搜索路由；不用本机历史或在线凭据。
for (const [q, expected, candidates] of [
  ['苹果怎么保存', 'food.example.org', [
    ['food.example.org', '苹果储存指南：冷藏与保鲜', 2.8], ['apple.com', 'Apple 中国', 0.2],
  ]],
  ['小米粥怎么煮', 'cook.example.net', [
    ['cook.example.net', '小米粥的做法和水米比例', 2.9],
  ]],
  ['DeepSeek API 报错 429', 'api-docs.deepseek.com', [
    ['deepseek.com', 'DeepSeek 首页', 0.2], ['api-docs.deepseek.com', 'DeepSeek API 429 错误码与限流处理', 3],
  ]],
  ['上海公积金异地提取流程', 'service.example.org', [
    ['news.example.net', '住房金融动态', 2.1], ['service.example.org', '上海住房公积金：异地提取办理流程', 2.1],
  ]],
  ['路由器散热评测', 'lab.example.net', [
    ['people.com.cn', '城镇基础设施建设动态', 0.1], ['lab.example.net', '路由器散热性能实测', 2.9],
  ]],
  ['pytorch 官网', 'pytorch.org', [
    ['pytorch.unrelated.net', 'pytorch 官网入口', 2.9], ['pytorch.org', 'PyTorch', 2.6],
  ]],
  ['nginx 502 报错', 'guide.example.net', [
    ['docs.unknown.net', '云服务产品介绍', 0.1], ['guide.example.net', 'nginx 502 报错怎么排查', 2.9],
  ]],
  ['深圳周末徒步路线', 'walk.example.org', [
    ['old.example.net', '深圳周末徒步路线合集', 0.3, 2], ['walk.example.org', '深圳周末徒步路线实测', 2.9, 0],
  ]],
  ['日亚官网', 'amazon.co.jp', [['blog.example.org', '日亚海淘经验', 2.6]]],
  ['Python 安装包下载', 'python.org', [
    ['onlinedown.net', 'Python 安装包下载最新版', 2.9], ['python.org', 'Python 安装包下载', 2.7],
  ]],
]) {
  test('质量回放 / 首条：' + q, async () => {
    const rows = candidates.map(([host, title, rerank_score, authority = 0]) => ({ title, url: `https://${host}/`, rerank_score, authority }))
    const out = await searchSnapshot(makeHarness(), q, rows)
    assert.equal(out.results[0]?.host, expected)
  })
}

test('质量回放 / 问题不加官网、不查股价；品牌导航不重复拼接官网', async () => {
  const routes = makeHarness()
  const calls = [], requests = []
  const mock = searchFetch([], body => calls.push(body.query))
  await withFetch(async (url, opts) => { requests.push(String(url)); return mock(url, opts) }, async () => {
    for (const q of ['苹果怎么保存', '小米粥怎么煮', 'DeepSeek API 报错 429', '知乎官网']) {
      await invoke(routes, 'search', { query: { q, fresh: '1' } })
    }
  })
  assert.deepEqual(calls, ['苹果怎么保存', '小米粥怎么煮', 'DeepSeek API 报错 429', '知乎官网'])
  assert.equal(requests.length, 4)
})

test('质量回放 / 相似 URL 优先无推广参数的版本，不误删有意义参数', async () => {
  const links = ['?id=1&gclid=ad', '?id=1', '?id=1&bd_vid=x', '?id=2']
  const out = await searchSnapshot(makeHarness(), '试题解析', links.map(suffix => ({
    title: '试题解析', url: 'https://test.example.org/p' + suffix, rerank_score: 2,
  })))
  assert.deepEqual(out.results.map(row => new URL(row.url).search), ['?id=1', '?id=2'])
  assert.equal(out.totalResults, 2)
})

test('质量回放 / 英文单词边界影响缓存，而大小写与连续空格不影响', async () => {
  const routes = makeHarness()
  const hits = []
  for (const q of ['now here', 'NOW   HERE', 'nowhere']) {
    hits.push((await searchSnapshot(routes, q, [])).cacheHit)
  }
  assert.deepEqual(hits, [false, true, false])
})

test('质量回放 / 同名短标题不是搬运证据', async () => {
  const rows = ['library.example.net', 'archive.example.org'].map(host => ({ title: '查阅指南', url: `https://${host}/` }))
  assert.equal((await searchSnapshot(makeHarness(), '查阅指南', rows)).results.length, 2)
})

test('质量回放 / 已召回的手动置顶优先于默认品牌主页', async () => {
  const routes = makeHarness()
  const q = '华为官网'
  await pinOfficial(routes, q, 'chosen.example.org')
  const out = await searchSnapshot(routes, q, [
    { title: '华为官网', url: 'https://huawei.com/', rerank_score: 3 },
    { title: '指定入口', url: 'https://chosen.example.org/help', rerank_score: 1 },
  ])
  assert.equal(out.results[0].url, 'https://chosen.example.org/help')
  assert.equal(out.results[0].userPinned, true)
})

// 两条固定候选，日期相对于同一个测试时钟。首条故意放干扰项。
for (const [q, distractor, expected, ages = [null, null]] of [
  ['公积金异地提取', '公积金异地贷款', '住房公积金跨省支取'],
  ['上海社保缴费', '上海社保查询', '上海社会保险缴费'],
  ['医保报销比例', '医保报销材料', '医疗保险报销比例'],
  ['SSD 寿命检测', 'SSD 寿命排名', '固态硬盘寿命检测'],
  ['大语言模型推理加速', '大语言模型训练', 'LLM 推理加速'],
  ['杭州交通最新消息', '杭州交通最新消息：上月通报', '杭州交通最新消息：今日通报', [30, 0.1]],
  ['深圳落户政策', '深圳落户政策 旧规', '深圳落户政策 新规', [400, 15]],
  ['Blender 最新版本', 'Blender 最新版本 旧版', 'Blender 最新版本 新版', [150, 1]],
  ['2020年购房政策', '2020年购房政策 后续评论', '2020年购房政策 原文', [2, 2222]],
  ['Python 3.8 发布说明', 'Python 3.8 发布说明 转载', 'Python 3.8 发布说明 原文', [3, 2500]],
]) {
  test('扩词时效回放 / ' + q, async () => {
    const now = Date.now()
    const dated = ages[0] !== null
    const historical = dated && ages[1] > ages[0]
    const results = [distractor, expected].map((title, i) => ({
      title, url: `https://case.example.org/${i}`,
      rerank_score: dated && !historical ? [2.9, 2.0][i] : [2.2, 2.6][i],
      date: dated ? new Date(now - ages[i] * 86400000).toISOString() : null,
    }))
    const out = await searchSnapshot(makeHarness(), q, results)
    assert.equal(out.results[0]?.title, expected)
  })
}

test('扩词：单次提交最多补一个全称，保留原问题，筛选或排除词不改写', async () => {
  const routes = makeHarness(), calls = []
  const q = 'K8s 部署 LLM 模型'
  await withFetch(searchFetch([{ title: 'Kubernetes 集群', url: 'https://example.net/k' }], body => calls.push(body)), async () => {
    const first = (await invoke(routes, 'search', { query: { q } })).body
    assert.equal(first.queryHint, 'Kubernetes')
    assert.equal(calls[0].ori_question, q)
    assert.equal(first.query, q)
    assert.equal((await invoke(routes, 'search', { query: { q, rel: 70 } })).body.cacheHit, true)
    assert.equal(calls.length, 1)
    for (const params of [{ q, exact: 1 }, { q, site: 'example.net' }, { q: q + ' -广告' }]) {
      const data = (await invoke(routes, 'search', { query: params })).body
      assert.equal(data.queryHint, '')
      assert.equal(data.results[0].scores.title, 0)
    }
    assert.deepEqual(calls.map(body => body.query), [q + ' Kubernetes', `"${q}"`, q + ' site:example.net', q + ' -广告'])
  })
})

test('时效：调整滑杆用同一批候选，关闭后按相关性排，指定日期不额外偏新', async () => {
  const routes = makeHarness(), calls = []
  const q = '成都地铁最新消息'
  const results = [
    { title: q + ' 路线', url: 'https://example.org/old', rerank_score: 2.9, date: '2020-01-15' },
    { title: q + ' 线路', url: 'https://example.org/new', rerank_score: 2.2, date: new Date().toISOString() },
  ]
  await withFetch(searchFetch(results, body => calls.push(body)), async () => {
    const run = async params => (await invoke(routes, 'search', { query: { q, ...params } })).body
    const on = await run({})
    assert.equal(on.timeIntent, 'news')
    assert.equal(on.results[0].title, results[1].title)
    const off = await run({ freshW: 0 })
    assert.equal(off.cacheHit, true)
    assert.equal(off.weights.freshness, 0)
    assert.equal(off.results[0].title, results[0].title)
    assert.equal(calls.length, 1)
    assert.equal((await run({ before: '2021-01-01' })).weights.freshness, 0)
    assert.equal((await run({ q: q + ' before:2021' })).weights.freshness, 0)
  })
})

test('时效：新鲜但跑题的版本页不能靠“最新版本”压过目标软件发布页', async () => {
  const out = await searchSnapshot(makeHarness(), 'Inkscape 最新版本', [
    { title: '其他软件 最新版本', url: 'https://other.example.org/a', date: new Date().toISOString(), rerank_score: 1 },
    { title: 'Inkscape 1.4 Released', url: 'https://inkscape.org/news/', date: null, rerank_score: 2.8 },
  ])
  assert.equal(out.timeIntent, 'release')
  assert.equal(out.results[0].host, 'inkscape.org')
  assert.equal(out.results[1].scores.freshness, 0.5)
})

test('置顶只提升所选主机，不认证官网，也不提升同级或下级子站', async () => {
  const routes = makeHarness({ maxPerDomain: 3 })
  const q = '站点置顶范围检查'
  await pinOfficial(routes, q, 'docs.example.org')
  const { results } = await searchSnapshot(routes, q, [
    { title: '相关博客文章', url: 'https://blog.example.org/news', rerank_score: 3 },
    { title: '社区说明', url: 'https://child.docs.example.org/info', rerank_score: 2.8 },
    { title: '指定页面', url: 'https://docs.example.org/page', rerank_score: 1.5 },
  ])
  assert.equal(results.length, 3)
  assert.equal(results[0].url, 'https://docs.example.org/page')
  assert.equal(results[0].scores.rank, 0.5)
  assert.deepEqual(results.map(row => !!row.userPinned), [true, false, false])
  assert.ok(results.every(row => !row.official && row.badge?.type !== 'official'))
})

test('GET /status：版本、默认配置与偏好快照', async () => {
  const routes = makeHarness()
  const res = await invoke(routes, 'status')
  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.equal(res.body.version, '0.4.0')
  assert.equal(res.body.fetchCount, 28)
  assert.equal(res.body.maxPerDomain, 2)
  assert.ok(res.body.prefs && Array.isArray(res.body.prefs.blockedDomains))
})

test('GET /search：上游多召回（count=28）、tech 意图奖惩、badge 与排序', async () => {
  const routes = makeHarness()
  let captured = null
  const results = [
    { title: 'python 报错 解决', url: 'https://www.cnblogs.com/a/1', snippet: 'python 报错 排查', rerank_score: 9.5, authority: 0 },
    { title: 'python 官方文档 csv', url: 'https://docs.python.org/3/library/csv.html', snippet: 'csv 模块', rerank_score: 8, authority: 0 },
    { title: 'python 报错 大全', url: 'https://cloud.tencent.com/developer/article/123', snippet: 'python 报错', rerank_score: 8.5, authority: 0 },
    { title: 'python 报错 issue', url: 'https://github.com/x/y/issues/1', snippet: 'python 报错', rerank_score: 7, authority: 0 },
  ]
  await withFetch(searchFetch(results, body => { captured = body }), async () => {
    const res = await invoke(routes, 'search', { query: { q: 'python 报错' } })
    assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 300))
    assert.equal(res.body.intent, 'tech')
    assert.equal(captured.count, 28)
    const hosts = res.body.results.map(row => row.host)
    assert.deepEqual(hosts.slice(0, 2).sort(), ['docs.python.org', 'github.com'])
    assert.ok(hosts.indexOf('cloud.tencent.com') > 1)
    const githubRow = res.body.results.find(row => row.host === 'github.com')
    assert.equal(githubRow.badge.text, '技术文档/一手源')
    assert.ok(res.body.results[0].badge)
    assert.ok(res.body.totalResults >= res.body.results.length)
    assert.equal(typeof res.body.elapsedMs, 'number')
  })
})

test('GET /search：同域名折叠 foldedResults 与 totalResults', async () => {
  const routes = makeHarness()
  const results = [
    { title: '折叠测试 文章1', url: 'https://example.com/1', snippet: '内容一', rerank_score: 9, authority: 0 },
    { title: '折叠测试 文章2', url: 'https://example.com/2', snippet: '内容二', rerank_score: 8, authority: 0 },
    { title: '折叠测试 文章3', url: 'https://example.com/3', snippet: '内容三', rerank_score: 7, authority: 0 },
    { title: '折叠测试 文章4', url: 'https://example.com/4', snippet: '内容四', rerank_score: 6, authority: 0 },
    { title: '折叠测试 其他站', url: 'https://other.org/1', snippet: '别的结果', rerank_score: 5, authority: 0 },
  ]
  await withFetch(searchFetch(results), async () => {
    const res = await invoke(routes, 'search', { query: { q: '折叠测试' } })
    assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 300))
    assert.equal(res.body.results.length, 3)
    assert.equal(res.body.totalResults, 5)
    const primary = res.body.results.filter(row => row.host === 'example.com')
    assert.equal(primary.length, 2)
    assert.equal(primary[1].foldedResults.length, 2)
    assert.equal(primary[1].foldedResults[0].title, '折叠测试 文章3')
  })
})

test('POST /feedback：屏蔽域名立即生效；GET /prefs 可查', async () => {
  const routes = makeHarness()
  let res = await invoke(routes, 'feedback', {
    method: 'POST',
    body: { action: 'block_domain', query: '屏蔽测试', domain: 'https://www.bad.example.com/x' },
  })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.ok(res.body.blockedDomains.includes('bad.example.com'))

  res = await invoke(routes, 'prefs')
  assert.equal(res.status, 200)
  assert.ok(res.body.blockedDomains.includes('bad.example.com'))

  const results = [
    { title: '屏蔽测试 好站', url: 'https://good.example.org/1', snippet: '正常内容', rerank_score: 9, authority: 0 },
    { title: '屏蔽测试 坏站', url: 'https://bad.example.com/1', snippet: '被屏蔽内容', rerank_score: 10, authority: 0 },
  ]
  await withFetch(searchFetch(results), async () => {
    const search = await invoke(routes, 'search', { query: { q: '屏蔽测试' } })
    assert.equal(search.status, 200, JSON.stringify(search.body).slice(0, 300))
    assert.ok(search.body.results.every(row => row.host !== 'bad.example.com'))
    assert.equal(search.body.results.length, 1)
    assert.equal(search.body.results[0].host, 'good.example.org')
  })
})

test('POST /feedback：未召回的置顶站点补卡排第一，不冒充官方认证', async () => {
  const routes = makeHarness()
  const res = await invoke(routes, 'feedback', {
    method: 'POST',
    body: { action: 'pin_official', query: '置顶测试 官网', domain: 'https://www.pinned.example.com/' },
  })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.equal(res.body.pinnedOfficials['置顶测试'], 'pinned.example.com')

  const results = [
    { title: '置顶测试 博客', url: 'https://blog.example.net/1', snippet: '普通结果', rerank_score: 9, authority: 0 },
  ]
  await withFetch(searchFetch(results), async () => {
    const search = await invoke(routes, 'search', { query: { q: '置顶测试' } })
    assert.equal(search.status, 200, JSON.stringify(search.body).slice(0, 300))
    assert.equal(search.body.results[0].host, 'pinned.example.com')
    assert.equal(search.body.results[0].userPinned, true)
    assert.equal(search.body.results[0].official, false)
    assert.equal(search.body.results[0].badge, null)
    assert.ok(search.body.results[0].title.includes('置顶'))
  })
})

test('POST /feedback 参数校验：BAD_DOMAIN / BAD_ACTION / 405', async () => {
  const routes = makeHarness()
  let res = await invoke(routes, 'feedback', { method: 'POST', body: { action: 'block_domain', domain: 'not a domain' } })
  assert.equal(res.status, 400)
  assert.equal(res.body.error, 'BAD_DOMAIN')
  res = await invoke(routes, 'feedback', { method: 'POST', body: { action: 'nope', domain: 'a.com' } })
  assert.equal(res.status, 400)
  assert.equal(res.body.error, 'BAD_ACTION')
  res = await invoke(routes, 'feedback', { method: 'GET' })
  assert.equal(res.status, 405)
  res = await invoke(routes, 'feedback', { method: 'POST', body: '{broken' })
  assert.equal(res.status, 400)
  assert.equal(res.body.error, 'BAD_JSON')
})

test('GET /read：拒绝本机/内网地址（SSRF）', async () => {
  const routes = makeHarness()
  const res = await invoke(routes, 'read', { query: { url: 'http://127.0.0.1:8080/v1/models' } })
  assert.equal(res.status, 400)
  assert.equal(res.body.error, 'PRIVATE_URL')
})

test('GET /read：重定向到内网同样被拒绝', async () => {
  const routes = makeHarness()
  await withFetch(async (url) => {
    if (String(url).includes('93.184.216.34/redir')) {
      return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:9/secret' } })
    }
    throw new Error('unexpected fetch: ' + url)
  }, async () => {
    const res = await invoke(routes, 'read', { query: { url: 'http://93.184.216.34/redir' } })
    assert.equal(res.status, 400)
    assert.equal(res.body.error, 'PRIVATE_URL')
  })
})

test('GET /read：GBK/GB18030 页面自动解码（meta 与 Content-Type 两种来源）', async () => {
  const routes = makeHarness()
  const gbk = Buffer.concat([
    Buffer.from('<html><head><meta charset="gbk"><title>GBK Page</title></head><body><article><p>'),
    Buffer.from('d6d0cec4b2e2cad4d5fdcec4', 'hex'), // 中文测试正文
    Buffer.from('</p></article></body></html>'),
  ])
  const gbkHeader = Buffer.from('<html><head><title>Header Charset</title></head><body><article><p>')
  await withFetch(async (url) => {
    const text = String(url)
    if (text.includes('93.184.216.34/gbk-meta')) return new Response(gbk, { status: 200, headers: { 'content-type': 'text/html' } })
    if (text.includes('93.184.216.34/gbk-header')) {
      return new Response(Buffer.concat([gbkHeader, Buffer.from('d6d0cec4', 'hex'), Buffer.from('</p></article></body></html>')]), {
        status: 200, headers: { 'content-type': 'text/html; charset=gbk' },
      })
    }
    throw new Error('unexpected fetch: ' + text)
  }, async () => {
    const meta = await invoke(routes, 'read', { query: { url: 'http://93.184.216.34/gbk-meta' } })
    assert.equal(meta.status, 200, JSON.stringify(meta.body).slice(0, 200))
    assert.ok(meta.body.content.includes('中文测试正文'), meta.body.content.slice(0, 200))
    assert.equal(meta.body.encoding, 'gb18030')
    const header = await invoke(routes, 'read', { query: { url: 'http://93.184.216.34/gbk-header' } })
    assert.equal(header.status, 200)
    assert.ok(header.body.content.includes('中文'))
    assert.equal(header.body.encoding, 'gb18030')
  })
})

test('GET /read：声明超限 → 413；流式超限 → 截断并标记 truncated', async () => {
  const routes = makeHarness()
  await withFetch(async (url) => {
    const text = String(url)
    if (text.includes('93.184.216.34/huge')) {
      return new Response('<p>small</p>', { status: 200, headers: { 'content-type': 'text/html', 'content-length': '99999999' } })
    }
    if (text.includes('93.184.216.34/stream')) {
      const chunk = new TextEncoder().encode('<p>' + 'a'.repeat(600000) + '</p>')
      let sent = 0
      const stream = new ReadableStream({
        pull(controller) {
          if (sent >= 5) { controller.close(); return }
          sent += 1
          controller.enqueue(chunk)
        },
      })
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/html' } })
    }
    throw new Error('unexpected fetch: ' + text)
  }, async () => {
    const huge = await invoke(routes, 'read', { query: { url: 'http://93.184.216.34/huge' } })
    assert.equal(huge.status, 413)
    assert.equal(huge.body.error, 'PAGE_TOO_LARGE')
    const streamed = await invoke(routes, 'read', { query: { url: 'http://93.184.216.34/stream' } })
    assert.equal(streamed.status, 200, JSON.stringify(streamed.body).slice(0, 200))
    assert.equal(streamed.body.truncated, true)
    assert.ok(streamed.body.content.length > 0)
  })
})

test('GET /read：不支持的 Content-Type → 415', async () => {
  const routes = makeHarness()
  await withFetch(async () => new Response('%PDF-1.4', { status: 200, headers: { 'content-type': 'application/pdf' } }), async () => {
    const res = await invoke(routes, 'read', { query: { url: 'http://93.184.216.34/doc.pdf' } })
    assert.equal(res.status, 415)
    assert.equal(res.body.error, 'UNSUPPORTED_TYPE')
  })
})

test('置顶结果带 userPinned；unpin_official（不传 domain）后取消置顶并恢复', async () => {
  const routes = makeHarness()
  let res = await invoke(routes, 'feedback', {
    method: 'POST',
    body: { action: 'pin_official', query: '闭环测试 官网', domain: 'https://www.pinned2.example.com/' },
  })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.equal(res.body.pinnedOfficials['闭环测试'], 'pinned2.example.com')
  const results = [
    { title: '闭环测试 博客', url: 'https://blog.example.net/2', snippet: '普通结果', rerank_score: 9, authority: 0 },
    { title: '闭环测试 官网', url: 'https://pinned2.example.com/1', snippet: '官网内容', rerank_score: 5, authority: 0 },
  ]
  await withFetch(searchFetch(results), async () => {
    let search = await invoke(routes, 'search', { query: { q: '闭环测试' } })
    assert.equal(search.status, 200, JSON.stringify(search.body).slice(0, 300))
    assert.equal(search.body.results[0].host, 'pinned2.example.com')
    assert.equal(search.body.results[0].userPinned, true)
    assert.equal(search.body.results[0].pinnedQueryKey, '闭环测试')
    // unpin：不带 domain，不应误报 BAD_DOMAIN
    res = await invoke(routes, 'feedback', { method: 'POST', body: { action: 'unpin_official', query: '闭环测试 官网' } })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.equal(res.body.pinnedOfficials['闭环测试'], undefined)
    search = await invoke(routes, 'search', { query: { q: '闭环测试', fresh: '1' } })
    assert.equal(search.status, 200, JSON.stringify(search.body).slice(0, 300))
    assert.ok(search.body.results.every(row => row.host !== 'pinned2.example.com') || search.body.results.every(row => row.userPinned !== true))
    assert.ok(!search.body.results.some(row => row.userPinned === true))
    assert.ok(!search.body.results.some(row => String(row.title).includes('你置顶的')))
  })
})

test('缓存键归一化：大小写/空白差异命中同一批原始候选（cacheHit:true）', async () => {
  const routes = makeHarness()
  let deepseekCalls = 0
  const results = [
    { title: 'Python下载 官方页面', url: 'https://www.python.org/downloads/', snippet: 'python 下载', rerank_score: 9, authority: 0 },
    { title: 'Python下载 教程', url: 'https://example.org/python', snippet: 'python 下载教程', rerank_score: 7, authority: 0 },
  ]
  await withFetch(searchFetch(results, () => { deepseekCalls += 1 }), async () => {
    const first = await invoke(routes, 'search', { query: { q: 'Python下载' } })
    assert.equal(first.status, 200, JSON.stringify(first.body).slice(0, 300))
    assert.equal(first.body.cacheHit, false)
    assert.equal(first.body.fetchCount, 28)
    assert.equal(deepseekCalls, 1)
    const second = await invoke(routes, 'search', { query: { q: 'python下载', rel: '40', freshW: '70', off: '90' } })
    assert.equal(second.status, 200, JSON.stringify(second.body).slice(0, 300))
    assert.equal(second.body.cacheHit, true)
    assert.equal(deepseekCalls, 1)
    assert.equal(second.body.fetchCount, 28)
  })
})

test('unpin_official 空查询返回 400 EMPTY_QUERY（不误报 BAD_DOMAIN）', async () => {
  const routes = makeHarness()
  const res = await invoke(routes, 'feedback', { method: 'POST', body: { action: 'unpin_official', query: '官网' } })
  assert.equal(res.status, 400)
  assert.equal(res.body.error, 'EMPTY_QUERY')
})

test('置顶撤销 ①：首次置顶 A，走真实撤销请求后无置顶（服务端 + 刷新界面一致）', async () => {
  const routes = makeHarness()
  const results = [
    { title: '撤销一 博客文章', url: 'https://blog.example.net/1', snippet: '普通博客内容', rerank_score: 9, authority: 0 },
    { title: '撤销一 A站官网页面', url: 'https://a1.example.com/', snippet: 'A 站独有内容', rerank_score: 6, authority: 0 },
  ]
  const first = await pinOfficial(routes, '撤销一', 'https://a1.example.com/')
  assert.equal(first.pinnedOfficials['撤销一'], 'a1.example.com')
  assert.equal(first.pin.previousDomain, null, '首次置顶没有前值')
  assert.match(first.pin.token, /^[0-9a-f-]{36}$/)
  // 置顶后界面：A 站第一且标了 userPinned
  let search = await searchSnapshot(routes, '撤销一', results)
  assert.equal(search.results[0].host, 'a1.example.com')
  assert.equal(search.results[0].userPinned, true)
  // 真实撤销请求（token 来自服务端 pin 响应，而不是前端自己拼 unpin）
  const undone = await undoPinOfficial(routes, first.pin.token)
  assert.equal(undone.undo.applied, true)
  assert.equal(undone.undo.restored, null)
  assert.equal(undone.pinnedOfficials['撤销一'], undefined)
  // 核对服务端持久状态
  const prefs = await invoke(routes, 'prefs')
  assert.equal(prefs.status, 200)
  assert.equal(prefs.body.pinnedOfficials['撤销一'], undefined)
  // 刷新后的界面（第二次可命中原始候选缓存，仍按最新 prefs 重排）：A 不再被置顶
  search = await searchSnapshot(routes, '撤销一', results)
  assert.equal(search.results[0].host, 'blog.example.net')
  assert.ok(!search.results.some(row => row.userPinned === true))
  assert.ok(!search.results.some(row => String(row.title).includes('你置顶的')))
  // 同一 token 再次撤销：已消费，幂等不报错、不改变状态
  const again = await undoPinOfficial(routes, first.pin.token)
  assert.equal(again.undo.applied, false)
  assert.equal(again.undo.reason, 'unknown_token')
  assert.equal(again.pinnedOfficials['撤销一'], undefined)
})

test('置顶撤销 ②：A 换成 B，撤销 B 的这次操作恢复 A（服务端 + 刷新界面一致）', async () => {
  const routes = makeHarness()
  const results = [
    { title: '撤销二 博客文章', url: 'https://blog.example.net/2', snippet: '普通博客内容', rerank_score: 9, authority: 0 },
    { title: '撤销二 A站官网页面', url: 'https://a2.example.com/', snippet: 'A 站独有内容', rerank_score: 6, authority: 0 },
    { title: '撤销二 B站首页', url: 'https://b2.example.com/', snippet: 'B 站独有内容', rerank_score: 8, authority: 0 },
  ]
  const pinA = await pinOfficial(routes, '撤销二', 'https://a2.example.com/')
  const pinB = await pinOfficial(routes, '撤销二', 'https://b2.example.com/')
  assert.equal(pinB.pinnedOfficials['撤销二'], 'b2.example.com')
  assert.equal(pinB.pin.previousDomain, 'a2.example.com', '替换置顶时要记录前值 A')
  assert.notEqual(pinA.pin.token, pinB.pin.token)
  // 置顶 B 后界面：B 第一且 userPinned，A 不再 userPinned
  let search = await searchSnapshot(routes, '撤销二', results)
  assert.equal(search.results[0].host, 'b2.example.com')
  assert.equal(search.results[0].userPinned, true)
  assert.ok(!search.results.some(row => row.host === 'a2.example.com' && row.userPinned === true))
  // 撤销 B 的操作 → 应恢复 A，而不是清空
  const undone = await undoPinOfficial(routes, pinB.pin.token)
  assert.equal(undone.undo.applied, true)
  assert.equal(undone.undo.restored, 'a2.example.com')
  assert.equal(undone.pinnedOfficials['撤销二'], 'a2.example.com')
  const prefs = await invoke(routes, 'prefs')
  assert.equal(prefs.body.pinnedOfficials['撤销二'], 'a2.example.com')
  search = await searchSnapshot(routes, '撤销二', results)
  assert.equal(search.results[0].host, 'a2.example.com')
  assert.equal(search.results[0].userPinned, true)
  assert.ok(!search.results.some(row => row.host === 'b2.example.com' && row.userPinned === true))
  // A 的旧 token 对应的操作已被 B 覆盖；即使 A 被恢复，也不能用旧 token 把 A 清掉
  const staleA = await undoPinOfficial(routes, pinA.pin.token)
  assert.equal(staleA.undo.applied, false)
  assert.equal(staleA.undo.reason, 'superseded')
  assert.equal(staleA.pinnedOfficials['撤销二'], 'a2.example.com')
  // 前端撤销条必须把服务端 token 作为 undo_pin_official 发出（防回归到 unpin_official）
  const clientSource = await readFile(new URL('../client/client.js', import.meta.url), 'utf8')
  const pinBannerBlock = clientSource.slice(
    clientSource.indexOf("payload.action === 'pin_official'"),
    clientSource.indexOf("payload.action === 'unpin_official'"),
  )
  assert.ok(pinBannerBlock.includes("action: 'undo_pin_official'"), 'pin 的撤销条应使用 undo_pin_official')
  assert.ok(pinBannerBlock.includes('token: pinInfo.token'), 'pin 的撤销条应携带服务端签发的 token')
  assert.ok(!pinBannerBlock.includes("action: 'unpin_official'"), 'pin 的撤销条不应再复用 unpin_official')
  assert.ok(clientSource.includes('token: payload.token'), 'feedback 请求体应带上 token')
})

test('置顶撤销 ③：A → B → C 后撤销 B 的旧操作，C 保持不变（服务端 + 界面）', async () => {
  const routes = makeHarness()
  const results = [
    { title: '撤销三 博客文章', url: 'https://blog.example.net/3', snippet: '普通博客内容', rerank_score: 9, authority: 0 },
    { title: '撤销三 A站官网页面', url: 'https://a3.example.com/', snippet: 'A 站独有内容', rerank_score: 6, authority: 0 },
    { title: '撤销三 B站首页', url: 'https://b3.example.com/', snippet: 'B 站独有内容', rerank_score: 8, authority: 0 },
    { title: '撤销三 C站首页', url: 'https://c3.example.com/', snippet: 'C 站独有内容', rerank_score: 7, authority: 0 },
  ]
  await pinOfficial(routes, '撤销三', 'https://a3.example.com/')
  const pinB = await pinOfficial(routes, '撤销三', 'https://b3.example.com/')
  const pinC = await pinOfficial(routes, '撤销三', 'https://c3.example.com/')
  assert.equal(pinC.pinnedOfficials['撤销三'], 'c3.example.com')
  assert.equal(pinC.pin.previousDomain, 'b3.example.com')
  // 撤销 B 的旧操作：此时当前置顶已是 C → 必须判定 superseded，不覆盖 C
  const stale = await undoPinOfficial(routes, pinB.pin.token)
  assert.equal(stale.undo.applied, false)
  assert.equal(stale.undo.reason, 'superseded')
  assert.equal(stale.undo.currentDomain, 'c3.example.com')
  assert.equal(stale.pinnedOfficials['撤销三'], 'c3.example.com')
  // 服务端状态
  const prefs = await invoke(routes, 'prefs')
  assert.equal(prefs.body.pinnedOfficials['撤销三'], 'c3.example.com')
  // 刷新后的界面：仍是 C 第一且 userPinned，A/B 均未置顶
  const search = await searchSnapshot(routes, '撤销三', results)
  assert.equal(search.results[0].host, 'c3.example.com')
  assert.equal(search.results[0].userPinned, true)
  assert.ok(!search.results.some(row => row.host === 'a3.example.com' && row.userPinned === true))
  assert.ok(!search.results.some(row => row.host === 'b3.example.com' && row.userPinned === true))
})

test('置顶撤销 ④：主动「取消置顶」保持无条件删除，不恢复前值、不与撤销混用', async () => {
  const routes = makeHarness()
  await pinOfficial(routes, '撤销四', 'https://a4.example.com/')
  const pinB = await pinOfficial(routes, '撤销四', 'https://b4.example.com/')
  // 用户主动取消置顶（unpin_official）：直接清空，不恢复 A
  let res = await invoke(routes, 'feedback', { method: 'POST', body: { action: 'unpin_official', query: '撤销四 官网' } })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.equal(res.body.pinnedOfficials['撤销四'], undefined)
  // 取消后 B 的旧撤销 token 不能复活 A（当前置顶不是该操作写入的 B）
  const stale = await undoPinOfficial(routes, pinB.pin.token)
  assert.equal(stale.undo.applied, false)
  assert.equal(stale.undo.reason, 'superseded')
  assert.equal(stale.pinnedOfficials['撤销四'], undefined)
  // undo 请求缺少 token → 400 BAD_TOKEN（不是 BAD_DOMAIN / BAD_ACTION）
  res = await invoke(routes, 'feedback', { method: 'POST', body: { action: 'undo_pin_official' } })
  assert.equal(res.status, 400)
  assert.equal(res.body.error, 'BAD_TOKEN')
  res = await invoke(routes, 'feedback', { method: 'POST', body: { action: 'undo_pin_official', query: '撤销四' } })
  assert.equal(res.status, 400)
  assert.equal(res.body.error, 'BAD_TOKEN')
  // 重新置顶 C：没有前值（因为当前无置顶），撤销后回到无置顶
  const pinC = await pinOfficial(routes, '撤销四', 'https://c4.example.com/')
  assert.equal(pinC.pin.previousDomain, null)
  const undone = await undoPinOfficial(routes, pinC.pin.token)
  assert.equal(undone.pinnedOfficials['撤销四'], undefined)
})
