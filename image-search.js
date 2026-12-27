/** 原生图片检索与独立识图。只向固定的 DeepSeek 端点发请求，不代理下载结果图片。 */
import { BlockList, isIP } from 'node:net'
import { isBlockedHost } from './ranker.js'

const MAX_BYTES = 32 * 1024 * 1024
const privateIPs = new BlockList()
for (const [ip, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3],
]) privateIPs.addSubnet(ip, bits)

function fail(status, message) {
  throw Object.assign(new Error(message), { status })
}

// 仅检查链接本身，不对来自搜索结果的主机发起本地 DNS 或 HTTP 请求。
// 只用 URL 做检查；临时链接带签名，不能重写查询串、路径或编码。
export function publicUrl(raw, blocked = []) {
  if (typeof raw !== 'string' || !/^https?:\/\//i.test(raw) || /[\s\\\x00-\x1f]/.test(raw)) return ''
  try {
    const url = new URL(raw)
    const host = url.hostname.replace(/\.$/, '').replace(/^\[|\]$/g, '')
    if (url.username || url.password || isBlockedHost(host, blocked)) return ''
    const family = isIP(host)
    if (family === 6) return /^[23][0-9a-f]{3}:/.test(host) ? raw : ''
    if (family === 4) return privateIPs.check(host) ? '' : raw
    if (!host.includes('.') || /\.(localhost|local|internal|lan|home\.arpa)$/.test(host)) return ''
    return raw
  } catch { return '' }
}

function parseImage(image) {
  if (typeof image !== 'string') fail(400, 'IMAGE_FORMAT')
  const header = /^data:(image\/(?:png|jpeg|webp|gif));base64,/i.exec(image)
  if (!header) {
    if (image.length > 8192 || !publicUrl(image)) fail(400, 'IMAGE_FORMAT')
    return { url: image }
  }
  const base64 = image.slice(header[0].length)
  if (Buffer.byteLength(base64, 'base64') > MAX_BYTES) fail(413, 'IMAGE_TOO_LARGE')
  if (base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) fail(400, 'IMAGE_FORMAT')
  return { base64, mediaType: header[1].toLowerCase() }
}

function parseRegion(region) {
  if (!region || typeof region !== 'object' || Array.isArray(region)) fail(400, 'BAD_REGION')
  const { x_min = 0, y_min = 0, x_max = 1, y_max = 1 } = region
  const rect = { x_min, y_min, x_max, y_max }
  if (Object.keys(region).some(key => !Object.hasOwn(rect, key))
    || !Object.values(rect).every(n => Number.isFinite(n) && n >= 0 && n <= 1)
    || x_min >= x_max || y_min >= y_max) fail(400, 'BAD_REGION')
  return rect
}

async function request(key, body, recognize) {
  if (!key) fail(400, 'NO_DEEPSEEK_KEY')
  const endpoint = recognize ? '/anthropic/v1/messages' : '/v1/tools/search'
  const auth = recognize ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' } : { authorization: `Bearer ${key}` }
  let response, data
  try {
    response = await fetch('https://api.deepseek.com' + endpoint, {
      method: 'POST', headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(recognize ? 90000 : 30000),
    })
    data = await response.json()
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') fail(504, 'IMAGE_SEARCH_TIMEOUT')
    if (!response || response.ok) fail(502, 'IMAGE_SEARCH_FAILED')
  }
  // 上游错误文本可能包含用户输入甚至整段 Base64，不回传或记录。
  if (!response.ok) {
    const status = response.status
    if (status === 400 && data?.error?.message === 'Content Exists Risk') fail(400, 'CONTENT_RISK')
    if (status === 400) fail(400, 'IMAGE_FORMAT')
    if (status === 413) fail(413, 'IMAGE_TOO_LARGE')
    if (status === 401) fail(401, 'INVALID_DEEPSEEK_KEY')
    if (status === 402) fail(402, 'INSUFFICIENT_BALANCE')
    if (status === 429) fail(429, 'RATE_LIMITED')
    if (status === 408 || status === 504) fail(504, 'IMAGE_SEARCH_TIMEOUT')
    fail(502, 'IMAGE_SEARCH_FAILED')
  }
  return data
}

function mapResults(results, blockedDomains) {
  const images = [], pages = []
  const seenImages = new Set(), seenPages = new Set()
  const text = value => typeof value === 'string' ? value : ''
  for (const row of results) {
    const pageUrl = publicUrl(row?.url, blockedDomains)
    if (!pageUrl) continue
    const image = row.image
    const origin = publicUrl(image?.originurl, blockedDomains)
    if (image?.originurl && !origin) continue
    const title = text(row.title) || text(image?.image_alt)
    const snippet = text(row.snippet)
    if (!seenPages.has(pageUrl)) {
      seenPages.add(pageUrl)
      pages.push({ title, url: pageUrl, snippet })
    }
    // 两个临时链接都为空时，只保留来源页，不自动请求外站原图。
    const thumbnail = publicUrl(image?.thumbnail_url, blockedDomains)
    const imageUrl = publicUrl(image?.url, blockedDomains) || thumbnail
    if (!imageUrl || seenImages.has(imageUrl) || (origin && seenImages.has(origin))) continue
    seenImages.add(imageUrl)
    if (origin) seenImages.add(origin)
    images.push({
      imageUrl, thumbnailUrl: thumbnail || imageUrl, pageUrl, title, snippet,
      siteName: text(row.site_name), alt: text(image?.image_alt),
    })
  }
  return { images, pages }
}

export async function searchImages(payload, { key, blockedDomains = [] }) {
  const { image, query = '', region, count = 24, mode } = payload ?? {}
  if (typeof query !== 'string') fail(400, 'EMPTY_QUERY')
  const prompt = query.trim()
  if (prompt.length > 20000 || Array.from(prompt).length > 10000) fail(400, 'QUERY_TOO_LONG')
  const input = image == null || image === '' ? null : parseImage(image)
  if (mode === 'recognize') {
    if (!input?.base64) fail(400, 'IMAGE_FORMAT')
    if (region !== undefined) fail(400, 'BAD_REGION')
    const data = await request(key, {
      model: 'deepseek-flash', max_tokens: 800,
      messages: [{ role: 'user', content: [
        { type: 'image', source: { type: 'base64', media_type: input.mediaType, data: input.base64 } },
        { type: 'text', text: '请用中文简要描述画面、识别主体及可见文字。仅依据图片作答，不确定的地方请明确说明。' },
      ] }],
    }, true)
    const recognition = Array.isArray(data?.content) ? data.content
      .filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n').trim() : ''
    if (!recognition) fail(502, 'IMAGE_SEARCH_FAILED')
    return { engine: 'deepseek-vision', type: 'recognize', images: [], pages: [], recognition, billable: false }
  }
  if (mode !== undefined && mode !== 'search') fail(400, 'IMAGE_FORMAT')
  if (!input && !prompt) fail(400, 'EMPTY_QUERY')
  if (!Number.isInteger(count) || count < 1 || count > 50) fail(400, 'BAD_COUNT')
  const type = input ? 'image_to_image' : 'text_to_image'
  const body = { type, count, need_content: false }
  if (prompt) body.query = prompt
  if (input) body.image = input.url ? { url: input.url } : { base64: input.base64 }
  if (region !== undefined) {
    if (!input) fail(400, 'BAD_REGION')
    body.image.region = parseRegion(region)
  }
  const data = await request(key, body, false)
  if (!Array.isArray(data?.results) || (data.type && data.type !== type)) fail(502, 'IMAGE_SEARCH_FAILED')
  return {
    engine: 'deepseek-search-api', type, ...mapResults(data.results, blockedDomains), recognition: '',
    // 费用按上游非空结果判定，与本机去重、屏蔽后的数量无关。识图另按模型 token 计费。
    billable: data.results.length > 0,
  }
}
