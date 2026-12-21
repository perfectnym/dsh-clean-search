import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPrefsStore, normalizePrefsQuery, normalizePinQuery } from '../prefs.js'

test('normalizePrefsQuery：去掉官网/官方等修饰并折叠空白', () => {
  assert.equal(normalizePrefsQuery(' 菜百 官网 '), '菜百')
  assert.equal(normalizePrefsQuery('Brand 官方'), 'brand')
  assert.equal(normalizePrefsQuery('菜百'), '菜百')
})

test('prefs 存储：屏蔽 / 置顶 / 持久化 / 取消屏蔽 / 非法域名', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'clean-search-prefs-'))
  try {
    const store = createPrefsStore({ dir })
    const initial = await store.ready()
    assert.deepEqual(initial, { pinnedOfficials: {}, blockedDomains: [] })

    // 屏蔽域名（传完整 URL 也要归一化成域名）
    let snap = await store.applyFeedback({ action: 'block_domain', query: 'x', domain: 'https://www.bad.example.com/path' })
    assert.deepEqual(snap.blockedDomains, ['bad.example.com'])

    // 置顶官网（query 带"官网"后缀 → key 归一）
    snap = await store.applyFeedback({ action: 'pin_official', query: '菜百 官网', domain: 'https://www.caibai.com.cn/' })
    assert.equal(snap.pinnedOfficials['菜百'], 'caibai.com.cn')

    // 落盘
    const raw = JSON.parse(await readFile(join(dir, 'user-prefs.json'), 'utf8'))
    assert.deepEqual(raw.blockedDomains, ['bad.example.com'])
    assert.equal(raw.pinnedOfficials['菜百'], 'caibai.com.cn')

    // 重新创建 store（模拟重启）→ 记忆仍在
    const store2 = createPrefsStore({ dir })
    const snap2 = await store2.ready()
    assert.deepEqual(snap2.blockedDomains, ['bad.example.com'])
    assert.equal(snap2.pinnedOfficials['菜百'], 'caibai.com.cn')

    // 取消屏蔽
    snap = await store2.applyFeedback({ action: 'unblock_domain', query: '', domain: 'bad.example.com' })
    assert.deepEqual(snap.blockedDomains, [])

    // 非法域名 / 未知动作：不写入
    snap = await store2.applyFeedback({ action: 'block_domain', query: '', domain: 'not a domain' })
    assert.deepEqual(snap.blockedDomains, [])
    snap = await store2.applyFeedback({ action: 'unknown', query: '', domain: 'good.com' })
    assert.deepEqual(snap.blockedDomains, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('prefs 容错：损坏的 JSON / 非对象字段退化为空记忆', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'clean-search-prefs-bad-'))
  try {
    const { writeFile } = await import('node:fs/promises')
    await writeFile(join(dir, 'user-prefs.json'), '{ not json', 'utf8')
    const store = createPrefsStore({ dir })
    assert.deepEqual(await store.ready(), { pinnedOfficials: {}, blockedDomains: [] })

    await writeFile(join(dir, 'user-prefs.json'), JSON.stringify({
      pinnedOfficials: { ' 菜百 官网 ': 'https://www.caibai.com.cn', bad: 'not a domain' },
      blockedDomains: ['WWW.Bad.com', 'bad.com', 'not a domain', 42],
    }), 'utf8')
    const store2 = createPrefsStore({ dir })
    const snap = await store2.ready()
    assert.deepEqual(snap.blockedDomains, ['bad.com'])
    assert.deepEqual(snap.pinnedOfficials, { 菜百: 'caibai.com.cn' })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('normalizePinQuery：单一真源（NFKC/小写/去空白/去后缀/≤64）', () => {
  assert.equal(normalizePinQuery(' 菜百 官网 '), '菜百')
  assert.equal(normalizePinQuery('Brand 官方'), 'brand')
  assert.equal(normalizePinQuery('ＡＩ 官方网站'), 'ai')
  assert.equal(normalizePinQuery('官网'), '')
  assert.equal(normalizePinQuery('官方网站'), '')
  assert.equal(normalizePinQuery('a'.repeat(80)).length, 64)
  assert.equal(normalizePrefsQuery('菜百官网'), normalizePinQuery('菜百官网'))
})

test('unpin_official：解除置顶且幂等，不传 domain 也可', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'clean-search-unpin-'))
  try {
    const store = createPrefsStore({ dir })
    let snap = await store.applyFeedback({ action: 'pin_official', query: '菜百官网', domain: 'caibai.com.cn' })
    assert.equal(snap.pinnedOfficials['菜百'], 'caibai.com.cn')
    snap = await store.applyFeedback({ action: 'unpin_official', query: '菜百' })
    assert.deepEqual(snap.pinnedOfficials, {})
    const raw = JSON.parse(await readFile(join(dir, 'user-prefs.json'), 'utf8'))
    assert.deepEqual(raw.pinnedOfficials, {})
    // 幂等：再次取消不报错
    snap = await store.applyFeedback({ action: 'unpin_official', query: '菜百' })
    assert.deepEqual(snap.pinnedOfficials, {})
    // 带后缀的 query 也能取消同一 key
    await store.applyFeedback({ action: 'pin_official', query: '菜百', domain: 'caibai.com.cn' })
    snap = await store.applyFeedback({ action: 'unpin_official', query: ' 菜百 官网 ' })
    assert.deepEqual(snap.pinnedOfficials, {})
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('unpin_official / pin_official：归一化后为空的 query 抛 EMPTY_QUERY', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'clean-search-unpin-empty-'))
  try {
    const store = createPrefsStore({ dir })
    await assert.rejects(
      () => store.applyFeedback({ action: 'unpin_official', query: '官网' }),
      error => error.code === 'EMPTY_QUERY',
    )
    await assert.rejects(
      () => store.applyFeedback({ action: 'pin_official', query: '官方网站', domain: 'a.com' }),
      error => error.code === 'EMPTY_QUERY',
    )
    assert.deepEqual((await store.ready()).pinnedOfficials, {})
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('pinUndo 持久化：重启后撤销 B 仍恢复 A；B 的旧 token 不覆盖 C；A→B→C 旧撤销不外溢', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'clean-search-pinundo-'))
  try {
    const store = createPrefsStore({ dir })
    const pinA = await store.applyFeedback({ action: 'pin_official', query: '菜百官网', domain: 'https://www.caibai.com.cn/' })
    assert.equal(pinA.pin.previousDomain, null)
    assert.ok(pinA.pin.token)
    const pinB = await store.applyFeedback({ action: 'pin_official', query: '菜百', domain: 'https://b.example.com/' })
    assert.equal(pinB.pin.previousDomain, 'caibai.com.cn')

    // 前值与 token 落盘
    const raw = JSON.parse(await readFile(join(dir, 'user-prefs.json'), 'utf8'))
    assert.equal(raw.pinUndo[pinB.pin.token].previousDomain, 'caibai.com.cn')
    assert.equal(raw.pinUndo[pinB.pin.token].domain, 'b.example.com')
    assert.equal(raw.pinUndo[pinB.pin.token].key, '菜百')

    // 模拟重启：新 store 从磁盘读，仍能凭 token 恢复前值 A
    const store2 = createPrefsStore({ dir })
    const undone = await store2.applyFeedback({ action: 'undo_pin_official', token: pinB.pin.token })
    assert.equal(undone.undo.applied, true)
    assert.equal(undone.undo.restored, 'caibai.com.cn')
    assert.equal(undone.pinnedOfficials['菜百'], 'caibai.com.cn')

    // 已消费的 token 不能重放
    const replay = await store2.applyFeedback({ action: 'undo_pin_official', token: pinB.pin.token })
    assert.equal(replay.undo.applied, false)
    assert.equal(replay.undo.reason, 'unknown_token')
    assert.equal(replay.pinnedOfficials['菜百'], 'caibai.com.cn')

    // 再置顶 C，拿更早的 token 撤销 → C 必须保持
    const pinC = await store2.applyFeedback({ action: 'pin_official', query: '菜百', domain: 'https://c.example.com/' })
    assert.equal(pinC.pin.previousDomain, 'caibai.com.cn')
    const stale = await store2.applyFeedback({ action: 'undo_pin_official', token: pinA.pin.token })
    assert.equal(stale.undo.applied, false)
    assert.equal(stale.undo.reason, 'superseded')
    assert.equal(stale.pinnedOfficials['菜百'], 'c.example.com')

    // 撤销 C 自己的操作 → 恢复 C 的前值 A（不是 B）
    const undoC = await store2.applyFeedback({ action: 'undo_pin_official', token: pinC.pin.token })
    assert.equal(undoC.undo.applied, true)
    assert.equal(undoC.undo.restored, 'caibai.com.cn')
    assert.equal(undoC.pinnedOfficials['菜百'], 'caibai.com.cn')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
