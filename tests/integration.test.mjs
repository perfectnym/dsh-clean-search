import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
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

test('GET /status：版本、默认配置与偏好快照', async () => {
  const routes = makeHarness()
  const res = await invoke(routes, 'status')
  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.equal(res.body.version, '0.3.5')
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
