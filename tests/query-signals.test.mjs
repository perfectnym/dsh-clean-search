import test from 'node:test'
import assert from 'node:assert/strict'
import { expandQuery, timeProfile } from '../query-signals.js'
import { classifyQueryIntent } from '../ranker.js'

const now = Date.parse('2026-03-02T08:00:00+08:00')
const ago = days => new Date(now - days * 86400000).toISOString()
const profile = q => timeProfile(q, { now })

test('同义词双向匹配，完全命中始终优于只有扩展词的标题', () => {
  for (const [q, title] of [
    ['医保报销', '医疗保险报销'], ['个人所得税申报', '个税申报'],
    ['Ｋ８Ｓ 集群', 'Kubernetes 集群'], ['AI 模型', '人工智能模型'],
    ['LLM 推理', '大语言模型推理'], ['显卡 GPU', '显卡图形处理器'],
    ['公积金异地提取', '住房公积金跨省支取'], ['编译器更新日志', '编译器 changelog'],
  ]) {
    const { coverage, direct } = expandQuery(q)
    assert.equal(coverage(q), 1)
    assert.ok(coverage(title) > direct(title), q)
    assert.ok(coverage(title) < 1, q)
  }
})

test('歧义和词边界：不从单词、文件名、无上下文缩写或普通动词推断全称', () => {
  for (const q of ['TS 视频转换', 'RSSD 寿命', 'HTMLJS 函数', 'node.js 报错', 'LLM_01 模型', 'SSD目标检测', '提取文字', 'AI 文件', 'JS']) {
    const plan = expandQuery(q)
    assert.equal(plan.hint, '', q)
    assert.equal(plan.coverage, plan.direct, q)
  }
  assert.equal(expandQuery('AI 模型').coverage('painting'), 0)
  assert.equal(expandQuery('社保卡查询').hint, '社会保障卡')
  assert.equal(expandQuery('K8S Kubernetes 集群').hint, '')
  assert.equal(expandQuery('社会保险社保缴费').hint, '')
  assert.equal(expandQuery('LLM ' + '测'.repeat(124)).hint, '')
})

test('保留高级检索、字面值和导航，不对原始短语扩词', () => {
  for (const q of ['"SSD 寿命"', '社保缴费 -广告', '社保缴费 site:foo.org', 'OCR 识别官网', 'K8s OR 容器']) {
    const plan = expandQuery(q)
    assert.equal(plan.coverage, plan.direct, q)
    assert.equal(plan.hint, '', q)
  }
  assert.equal(expandQuery('社保缴费', false).hint, '')
})

test('同龄网页：新闻衰减最快，版本次之，政策更缓；普通内容不加强', () => {
  const news = profile('成都地铁最新消息'), release = profile('Blender 最新版'), policy = profile('成都购房新规')
  assert.deepEqual([news.kind, release.kind, policy.kind], ['news', 'release', 'policy'])
  assert.ok(news.evaluate(ago(15)) < release.evaluate(ago(15)))
  assert.ok(release.evaluate(ago(15)) < policy.evaluate(ago(15)))
  assert.equal(news.evaluate('2026-02-28T08:00:00+08:00'), 0.5)
  assert.equal(profile('新闻学专业介绍').kind, 'normal')
  assert.equal(profile('育儿补贴2000元政策').kind, 'policy')
  assert.equal(profile('房贷利率 3.5% 最新政策').kind, 'policy')
  assert.equal(profile('利率 3.25 ％ 最新消息').kind, 'news')
  assert.equal(profile('成都最新落户政策').kind, 'policy')
  assert.notEqual(classifyQueryIntent('Blender 最新版本'), 'download')
  assert.equal(classifyQueryIntent('Blender 最新版下载'), 'download')
})

test('不把未知、无效、未来日期当作新鲜页面，无主题命中不赚时效分', () => {
  const news = profile('上海地铁最新消息')
  for (const date of [null, '', '昨天', '2026-02-29', '2026-02-31T00:00:00Z', ago(-0.02)]) {
    assert.equal(news.evaluate(date), 0.5, String(date))
  }
  assert.equal(news.evaluate(ago(0), news.topic('深圳楼市最新消息')), 0.5)
  assert.equal(news.evaluate(ago(0), news.topic('上海地铁开通')), 1)
})

test('历史政策、指定版本和明确时间范围不以今天为排序基准', () => {
  for (const q of ['2008年新闻', '2021 上海落户政策', 'Python 3.10 安装', '历史版本', '上个版本 v2', '昨年旧版软件']) {
    assert.equal(profile(q).weight, 0, q)
  }
  assert.equal(timeProfile('最新消息', { now, bounded: true }).weight, 0)
  assert.equal(profile('2026年新规').kind, 'policy')
})
