import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPrefsStore, normalizePrefsQuery } from '../prefs.js'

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
