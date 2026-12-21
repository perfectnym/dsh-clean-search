/**
 * prefs.js — 用户本地搜索偏好（置顶官网 / 屏蔽域名），零外部依赖。
 *
 * 存储：$DSH_HOME/clean-search/user-prefs.json
 *   { "pinnedOfficials": { "菜百": "caibai.com.cn" }, "blockedDomains": ["example.com"] }
 * 写入采用原子替换（tmp + rename），读失败时退化为空记忆，不影响搜索。
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { normalizeBlockedDomain } from './ranker.js'

/** 与查询的置顶 key 对齐：去掉"官网/官方/网站/首页/登录/入口"等修饰并折叠空白。 */
export function normalizePrefsQuery(query) {
  return String(query ?? '').trim().toLowerCase()
    .replace(/(官网|官方|网站|首页|登录|入口|\s+)/g, '')
    .slice(0, 64)
}

function cleanState(parsed) {
  const pinned = (parsed !== null && typeof parsed === 'object' && parsed.pinnedOfficials !== null && typeof parsed.pinnedOfficials === 'object')
    ? parsed.pinnedOfficials
    : {}
  const cleanedPinned = {}
  for (const [key, value] of Object.entries(pinned)) {
    const k = normalizePrefsQuery(key)
    const v = normalizeBlockedDomain(value)
    if (k !== '' && v !== '') cleanedPinned[k] = v
  }
  const blocked = Array.isArray(parsed?.blockedDomains) ? parsed.blockedDomains : []
  const cleanedBlocked = []
  for (const value of blocked) {
    const v = normalizeBlockedDomain(value)
    if (v !== '' && !cleanedBlocked.includes(v)) cleanedBlocked.push(v)
  }
  return { pinnedOfficials: cleanedPinned, blockedDomains: cleanedBlocked }
}

/**
 * @param {{dir:string}} options 存储目录（通常 $DSH_HOME/clean-search）
 */
export function createPrefsStore({ dir }) {
  const filePath = join(dir, 'user-prefs.json')
  let state = { pinnedOfficials: {}, blockedDomains: [] }
  let loaded = false
  let loading = null

  function getSnapshot() {
    return {
      pinnedOfficials: { ...state.pinnedOfficials },
      blockedDomains: [...state.blockedDomains],
    }
  }

  async function load() {
    try {
      const raw = await readFile(filePath, 'utf8')
      state = cleanState(JSON.parse(raw))
    } catch {
      /* 首次运行或文件损坏：使用空记忆 */
      state = { pinnedOfficials: {}, blockedDomains: [] }
    }
    loaded = true
    return getSnapshot()
  }

  async function ready() {
    if (!loaded) {
      if (loading === null) loading = load().finally(() => { loading = null })
      await loading
    }
    return getSnapshot()
  }

  async function save() {
    await mkdir(dir, { recursive: true })
    const tmp = filePath + '.tmp'
    await writeFile(tmp, JSON.stringify(state, null, 2), 'utf8')
    await rename(tmp, filePath)
  }

  /**
   * @param {{action:'block_domain'|'unblock_domain'|'pin_official', query?:string, domain:string}} input
   */
  async function applyFeedback({ action, query = '', domain = '' } = {}) {
    await ready()
    const cleanDomain = normalizeBlockedDomain(domain)
    if (cleanDomain === '') return getSnapshot()
    if (action === 'block_domain') {
      if (!state.blockedDomains.includes(cleanDomain)) state.blockedDomains.push(cleanDomain)
    } else if (action === 'unblock_domain') {
      state.blockedDomains = state.blockedDomains.filter(item => item !== cleanDomain)
    } else if (action === 'pin_official') {
      const key = normalizePrefsQuery(query)
      if (key === '') return getSnapshot()
      state.pinnedOfficials[key] = cleanDomain
    } else {
      return getSnapshot()
    }
    await save()
    return getSnapshot()
  }

  return { ready, getSnapshot, applyFeedback, filePath }
}
