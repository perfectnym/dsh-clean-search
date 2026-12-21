/**
 * prefs.js — 用户本地搜索偏好（置顶官网 / 屏蔽域名），零外部依赖。
 *
 * 存储：$DSH_HOME/clean-search/user-prefs.json
 *   {
 *     "pinnedOfficials": { "菜百": "caibai.com.cn" },
 *     "blockedDomains": ["example.com"],
 *     "pinEpoch": { "菜百": 3 },                 // 每个 pin key 的状态版本（任何 pin/unpin/撤销都会 +1）
 *     "pinUndo": { "<token>": { key, domain, previousDomain, epoch, at } } // 每次置顶操作的前值记录（最多 50 条）
 *   }
 * 写入采用原子替换（tmp + rename），读失败时退化为空记忆，不影响搜索。
 *
 * 0.3.5：置顶查询归一化函数 normalizePinQuery 为单一真源（写/取消/查询共用）；
 *        新增 unpin_official（取消置顶，幂等；空查询抛 EMPTY_QUERY）。
 *
 * 0.3.6（置顶撤销修复）：
 *  - 每次 pin_official 写入都记录“本次操作前值 previousDomain + 写入后的 pinEpoch”，并发放一次性 token；
 *  - 新增 undo_pin_official：只有当前置顶仍是该 token 写入的域名、且 pinEpoch 未被后续 pin/unpin/撤销推进时，
 *    才恢复 previousDomain（没有前值则清除置顶）；否则视为已被覆盖（superseded），绝不覆盖后来写入的 C；
 *  - unpin_official 保持原来的“无条件取消置顶”语义（用户主动操作），不恢复前值，不与撤销混用。
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { normalizeBlockedDomain } from './ranker.js'

/** 最多保留的置顶撤销记录数（防止 user-prefs.json 无限增长）。 */
export const MAX_PIN_UNDO_RECORDS = 50

/**
 * 置顶查询的归一化（单一真源，index.js / prefs.js 共用）：
 * NFKC → 去首尾空白 → 小写 → 去所有空白 → 去掉结尾的 官网/官方网站/官方/网站/首页/登录/入口 → 截断 64 字符。
 */
export function normalizePinQuery(rawQuery = '') {
  return String(rawQuery ?? '').normalize('NFKC').trim().toLowerCase()
    .replace(/\s+/g, '')
    .replace(/\s*(官网|官方网站|官方|网站|首页|登录|入口)\s*$/g, '')
    .trim()
    .slice(0, 64)
}

/** 向后兼容别名（0.3.4 起的名字）。 */
export function normalizePrefsQuery(query) {
  return normalizePinQuery(query)
}

function emptyError(code) {
  const error = new Error(code)
  error.code = code
  return error
}

function emptyState() {
  return { pinnedOfficials: {}, blockedDomains: [], pinEpoch: {}, pinUndo: {} }
}

function cleanUndoRecords(rawUndo) {
  const cleaned = {}
  if (rawUndo === null || typeof rawUndo !== 'object' || Array.isArray(rawUndo)) return cleaned
  for (const [token, record] of Object.entries(rawUndo)) {
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(token)) continue
    if (record === null || typeof record !== 'object') continue
    const key = normalizePinQuery(record.key)
    const domain = normalizeBlockedDomain(record.domain)
    const previousDomain = record.previousDomain === null || record.previousDomain === undefined
      ? null
      : normalizeBlockedDomain(record.previousDomain)
    const epoch = Number(record.epoch)
    const at = Number(record.at)
    if (key === '' || domain === '' || !Number.isFinite(epoch) || epoch < 1) continue
    cleaned[token] = {
      key,
      domain,
      previousDomain: previousDomain === '' ? null : previousDomain,
      epoch,
      at: Number.isFinite(at) ? at : 0,
    }
  }
  // 只保留最新的 MAX_PIN_UNDO_RECORDS 条
  const entries = Object.entries(cleaned).sort((a, b) => a[1].at - b[1].at)
  if (entries.length > MAX_PIN_UNDO_RECORDS) {
    const keep = entries.slice(entries.length - MAX_PIN_UNDO_RECORDS)
    return Object.fromEntries(keep)
  }
  return cleaned
}

function cleanState(parsed) {
  const pinned = (parsed !== null && typeof parsed === 'object' && parsed.pinnedOfficials !== null && typeof parsed.pinnedOfficials === 'object')
    ? parsed.pinnedOfficials
    : {}
  const cleanedPinned = {}
  for (const [key, value] of Object.entries(pinned)) {
    const k = normalizePinQuery(key)
    const v = normalizeBlockedDomain(value)
    if (k !== '' && v !== '') cleanedPinned[k] = v
  }
  const blocked = Array.isArray(parsed?.blockedDomains) ? parsed.blockedDomains : []
  const cleanedBlocked = []
  for (const value of blocked) {
    const v = normalizeBlockedDomain(value)
    if (v !== '' && !cleanedBlocked.includes(v)) cleanedBlocked.push(v)
  }
  const cleanedEpoch = {}
  if (parsed?.pinEpoch !== null && typeof parsed?.pinEpoch === 'object' && !Array.isArray(parsed?.pinEpoch)) {
    for (const [key, value] of Object.entries(parsed.pinEpoch)) {
      const k = normalizePinQuery(key)
      const n = Number(value)
      if (k !== '' && Number.isFinite(n) && n >= 0) cleanedEpoch[k] = Math.floor(n)
    }
  }
  return {
    pinnedOfficials: cleanedPinned,
    blockedDomains: cleanedBlocked,
    pinEpoch: cleanedEpoch,
    pinUndo: cleanUndoRecords(parsed?.pinUndo),
  }
}

/**
 * @param {{dir:string}} options 存储目录（通常 $DSH_HOME/clean-search）
 */
export function createPrefsStore({ dir }) {
  const filePath = join(dir, 'user-prefs.json')
  let state = emptyState()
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
      state = emptyState()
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

  function bumpEpoch(key) {
    const next = (state.pinEpoch[key] ?? 0) + 1
    state.pinEpoch[key] = next
    return next
  }

  function pruneUndoRecords() {
    const entries = Object.entries(state.pinUndo)
    if (entries.length <= MAX_PIN_UNDO_RECORDS) return
    entries.sort((a, b) => a[1].at - b[1].at)
    for (const [token] of entries.slice(0, entries.length - MAX_PIN_UNDO_RECORDS)) {
      delete state.pinUndo[token]
    }
  }

  /**
   * @param {{action:'block_domain'|'unblock_domain'|'pin_official'|'unpin_official'|'undo_pin_official', query?:string, domain?:string, token?:string}} input
   */
  async function applyFeedback({ action, query = '', domain = '', token = '' } = {}) {
    await ready()

    // ---- 撤销一次置顶操作：只有当前状态仍与那次操作对应时才恢复前值 ----
    if (action === 'undo_pin_official') {
      const tokenKey = String(token ?? '').trim()
      const record = tokenKey !== '' && Object.prototype.hasOwnProperty.call(state.pinUndo, tokenKey)
        ? state.pinUndo[tokenKey]
        : null
      if (record === null || record === undefined) {
        return { ...getSnapshot(), undo: { applied: false, reason: 'unknown_token' } }
      }
      // token 一次性：无论是否生效都消费掉，避免重复撤销/旧撤销被反复重放
      delete state.pinUndo[tokenKey]
      const current = Object.prototype.hasOwnProperty.call(state.pinnedOfficials, record.key)
        ? state.pinnedOfficials[record.key]
        : null
      const currentEpoch = state.pinEpoch[record.key] ?? 0
      const stillCorresponds = current === record.domain && currentEpoch === record.epoch
      if (!stillCorresponds) {
        await save()
        return {
          ...getSnapshot(),
          undo: {
            applied: false,
            reason: 'superseded',
            key: record.key,
            currentDomain: current,
          },
        }
      }
      if (record.previousDomain !== null && record.previousDomain !== undefined && record.previousDomain !== '') {
        state.pinnedOfficials[record.key] = record.previousDomain
      } else {
        delete state.pinnedOfficials[record.key]
      }
      bumpEpoch(record.key)
      await save()
      return {
        ...getSnapshot(),
        undo: {
          applied: true,
          key: record.key,
          restored: record.previousDomain ?? null,
          from: record.domain,
        },
      }
    }

    // ---- 用户主动「取消置顶」：保持原行为——无条件删除当前置顶，不恢复前值，也不需要 token ----
    if (action === 'unpin_official') {
      const pinKey = normalizePinQuery(query)
      if (pinKey === '') throw emptyError('EMPTY_QUERY')
      if (Object.prototype.hasOwnProperty.call(state.pinnedOfficials, pinKey)) {
        delete state.pinnedOfficials[pinKey]
        bumpEpoch(pinKey)
        await save()
      }
      return getSnapshot()
    }

    const cleanDomain = normalizeBlockedDomain(domain)
    if (cleanDomain === '') return getSnapshot()

    if (action === 'block_domain') {
      if (!state.blockedDomains.includes(cleanDomain)) state.blockedDomains.push(cleanDomain)
    } else if (action === 'unblock_domain') {
      state.blockedDomains = state.blockedDomains.filter(item => item !== cleanDomain)
    } else if (action === 'pin_official') {
      const key = normalizePinQuery(query)
      if (key === '') throw emptyError('EMPTY_QUERY')
      const previousDomain = Object.prototype.hasOwnProperty.call(state.pinnedOfficials, key)
        ? state.pinnedOfficials[key]
        : null
      state.pinnedOfficials[key] = cleanDomain
      const epoch = bumpEpoch(key)
      const undoToken = randomUUID()
      const at = Date.now()
      state.pinUndo[undoToken] = { key, domain: cleanDomain, previousDomain, epoch, at }
      pruneUndoRecords()
      await save()
      return {
        ...getSnapshot(),
        pin: { token: undoToken, key, domain: cleanDomain, previousDomain, at },
      }
    } else {
      return getSnapshot()
    }
    await save()
    return getSnapshot()
  }

  return { ready, getSnapshot, applyFeedback, filePath }
}
