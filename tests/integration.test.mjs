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

test('GET /status：版本、默认配置与偏好快照', async () => {
  const routes = makeHarness()
  const res = await invoke(routes, 'status')
  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.equal(res.body.version, '0.3.6')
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

test('POST /feedback：置顶官网 → 下游没召回也会补官方卡片并排第一', async () => {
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
    assert.equal(search.body.results[0].official, true)
    assert.equal(search.body.results[0].badge.type, 'official')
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
