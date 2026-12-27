import test from 'node:test'
import assert from 'node:assert/strict'
import { searchImages } from '../image-search.js'

const key = 'sk-test-only'
const image = 'data:image/jpeg;base64,/9j/2Q=='
const region = { x_min: 0.05, x_max: 0.9, y_min: 0.1, y_max: 0.55 }
const page = 'https://example.com/story'
const link = 'https://cdn.example.org/a%2Fb?key=A%2Fb%3D&tag=Z+z&tag=a'
const thumbnail = 'https://cdn.example.org/preview'
const hit = {
  url: page, title: '红叶', site_name: '山间', snippet: '一片红叶',
  image: { originurl: 'https://img.example.com/a.jpg', image_alt: '树叶', url: link, thumbnail_url: thumbnail },
}

function upstream(t, reply, status = 200) {
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    calls.push({ url, headers: opts.headers, body: JSON.parse(opts.body), redirect: opts.redirect })
    return Response.json(reply, { status })
  })
  return calls
}

test('以文搜图：只走原生 Search，签名链接原样保留，来源页与图片分别去重', async t => {
  const calls = upstream(t, { type: 'text_to_image', results: [
    hit,
    { ...hit, url: page + '/2', image: { ...hit.image, url: link + 'other' } },
    { ...hit, image: { url: null, thumbnail_url: thumbnail + '2' } },
    { url: page + '/3', image: { url: null, thumbnail_url: null } },
  ] })
  const out = await searchImages({ query: ' 秋天的枫叶 ' }, { key })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://api.deepseek.com/v1/tools/search')
  assert.equal(calls[0].headers.authorization, `Bearer ${key}`)
  assert.equal(calls[0].redirect, 'error')
  assert.deepEqual(calls[0].body, { type: 'text_to_image', query: '秋天的枫叶', count: 24, need_content: false })
  assert.equal(out.billable, true)
  assert.equal(out.images.length, 2)
  assert.deepEqual(out.images[0], {
    imageUrl: link, thumbnailUrl: thumbnail, pageUrl: page, title: '红叶', alt: '树叶', snippet: '一片红叶', siteName: '山间',
  })
  assert.equal(out.images[1].imageUrl, thumbnail + '2')
  assert.deepEqual(out.pages.map(p => p.url), [page, page + '/2', page + '/3'])
})

test('本地图 + 文字 + 局部：只发纯 Base64，空结果不计次；相似图复用 URL 不带空 query', async t => {
  const calls = upstream(t, { type: 'image_to_image', results: [] })
  const out = await searchImages({ image, query: ' 同款黑色 ', count: 50, region }, { key })
  assert.deepEqual(calls[0].body, {
    type: 'image_to_image', image: { base64: '/9j/2Q==', region }, query: '同款黑色', count: 50, need_content: false,
  })
  assert.equal(out.billable, false)
  assert.deepEqual(out.images, [])
  await searchImages({ image: link, query: '', count: 1 }, { key })
  assert.deepEqual(calls[1].body, { type: 'image_to_image', image: { url: link }, count: 1, need_content: false })
})

test('识图独立调用 Messages，不发搜索工具、不计为 Search 次数，不回传输入', async t => {
  const calls = upstream(t, { content: [{ type: 'thinking', thinking: '...' }, { type: 'text', text: '天空' }] })
  const out = await searchImages({ image, mode: 'recognize' }, { key })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://api.deepseek.com/anthropic/v1/messages')
  assert.equal(calls[0].headers['x-api-key'], key)
  assert.equal(calls[0].body.model, 'deepseek-flash')
  assert.equal(calls[0].body.tools, undefined)
  assert.deepEqual(calls[0].body.messages[0].content[0].source, { type: 'base64', media_type: 'image/jpeg', data: '/9j/2Q==' })
  assert.deepEqual(out, { type: 'recognize', engine: 'deepseek-vision', recognition: '天空', billable: false, images: [], pages: [] })
})

test('屏蔽来源/原图域名并排除不安全链接：计费以过滤前非空为准', async t => {
  upstream(t, { results: [
    { ...hit, url: 'https://sub.blocked.com./' },
    { ...hit, image: { ...hit.image, originurl: 'https://blocked.com/f.jpg' } },
    { ...hit, url: 'javascript:alert(1)' },
    { ...hit, image: { url: 'https://user:password@foo.com', thumbnail_url: 'http://127.0.0.1/abc' } },
  ] })
  const out = await searchImages({ query: '秋叶' }, { key, blockedDomains: ['blocked.com'] })
  assert.equal(out.billable, true)
  assert.deepEqual(out.images, [])
  assert.deepEqual(out.pages.map(p => p.url), [page])
})

test('无效格式、局部坐标、内网地址、超限参数及缺失 Key 在请求前拦截', async t => {
  const calls = upstream(t, { results: [] })
  for (const [payload, message] of [
    [{ query: '  ' }, 'EMPTY_QUERY'], [{ query: 'a'.repeat(10001) }, 'QUERY_TOO_LONG'],
    [{ query: 'a', count: 51 }, 'BAD_COUNT'], [{ query: 'a', count: 1.5 }, 'BAD_COUNT'],
    [{ query: 'a', region }, 'BAD_REGION'], [{ image, region: { ...region, y_max: 0.1 } }, 'BAD_REGION'],
    [{ image, region: { x_min: '0' } }, 'BAD_REGION'], [{ image, region: { x_max: 1.1 } }, 'BAD_REGION'],
    [{ image: link, mode: 'recognize' }, 'IMAGE_FORMAT'], [{ image: 'data:image/svg+xml;base64,AAAA' }, 'IMAGE_FORMAT'],
    [{ image: 'data:image/png;base64,@@==' }, 'IMAGE_FORMAT'],
  ]) await assert.rejects(searchImages(payload, { key }), { message, status: 400 })
  for (const url of ['file:///abc', 'ftp://foo.com', 'https://localhost.', 'http://127.1', 'http://10.1.2.3',
    'http://[::ffff:7f00:1]', 'https://[::1]/', 'https://u:pass@foo.com', 'https://foo.com/' + 'x'.repeat(8192)]) {
    await assert.rejects(searchImages({ image: url }, { key }), { message: 'IMAGE_FORMAT' })
  }
  await assert.rejects(searchImages({ query: 'a' }, {}), { message: 'NO_DEEPSEEK_KEY' })
  assert.equal(calls.length, 0)
})

test('图片上限按解码后的字节数判断：32 MiB 可通过校验，多一字节拒绝', async t => {
  const calls = upstream(t, { results: [] })
  const header = 'data:image/png;base64,'
  const body = 'AAAA'.repeat(Math.floor(32 * 1024 * 1024 / 3))
  // 32 MiB = 3n + 2；通过校验后用缺失的 key 停止，不传输大图。
  await assert.rejects(searchImages({ image: header + body + 'AAA=' }, {}), { message: 'NO_DEEPSEEK_KEY' })
  await assert.rejects(searchImages({ image: header + body + 'AAAA' }, { key }), { status: 413, message: 'IMAGE_TOO_LARGE' })
  assert.equal(calls.length, 0)
})

test('上游失败或响应畸形时只发固定错误码，不泄漏输入内容和密钥', async t => {
  const cases = [
    [400, 'CONTENT_RISK', { error: { message: 'Content Exists Risk' } }],
    [401, 'INVALID_DEEPSEEK_KEY'], [402, 'INSUFFICIENT_BALANCE'], [429, 'RATE_LIMITED'],
    [200, 'IMAGE_SEARCH_FAILED', { type: 'text', results: [] }], [503, 'IMAGE_SEARCH_FAILED'],
    [504, 'IMAGE_SEARCH_TIMEOUT'],
  ]
  for (const [status, message, body] of cases) {
    upstream(t, body ?? { error: { message: `${key} ${image}` } }, status)
    await assert.rejects(searchImages({ image }, { key }), { message })
    t.mock.restoreAll()
  }
  t.mock.method(globalThis, 'fetch', async () => { throw new Error(`${key} ${image}`) })
  await assert.rejects(searchImages({ image }, { key }), { message: 'IMAGE_SEARCH_FAILED', status: 502 })
})
