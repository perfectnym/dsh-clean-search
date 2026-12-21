# 清爽搜索 · dsh-clean-search

给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 用的**无广告搜索首页**插件：搜索结果官网优先、竞价广告降权，并把天气、行情走势、特殊号码与以图搜图收进同一个搜索页。

![首页](docs/screenshots/home.png)

## 功能

- **无广告搜索**：DeepSeek Search API，结果按「考试官方 > 品牌/权威官网 > 其他」排序；内置广告域名库与营销文案特征，竞价/培训/医疗广告降权并打标
- **意图感知重排（0.3.4）**：上游先召回 `fetchCount`（默认 28）条原始候选再在本地实时重排；识别寻址 / 下载 / 技术排障 / 消费评测 / 通用五类意图——「Python 下载」把第三方下载站降权并打标、技术排障优先一手文档、评测词压制排榜营销站；同时反媒体寄生商讯路径（`/shangxun/`、`/tuiguang/` 等）、反内容农场与 SEO 堆砌、剥离 `utm_*`/`bd_vid` 等追踪参数；标题/摘要高重合的搬运镜像去重并优先保留权威源；同域名超出 `maxPerDomain` 的结果折叠为可展开的「同站其余 N 条」
- **越用越顺手**：每条结果悬停可「置顶官网 / 屏蔽此站」，保存在 `$DSH_HOME/clean-search/user-prefs.json`（跨会话记住，可随时在 `/api/prefs` 查看）
- **偏好闭环（0.3.5；撤销语义 0.3.6 修正）**：置顶/屏蔽后顶部弹出 5 秒「撤销」提示条；已置顶行按钮自动切换为「取消置顶」；工具栏「偏好管理」可查看并移除已置顶官网 / 已屏蔽域名（误触一键恢复）。**置顶撤销会恢复本次置顶前值**：首次置顶 A 撤销→无置顶；A→B 撤销→恢复 A；A→B→C 后撤销 B 的旧操作不会覆盖 C。主动「取消置顶」仍是无条件删除
- **折叠区质量门禁 & 防误判（0.3.5）**：干净主卡不接收 warn/sponsored 的同域软广，单卡最多折叠 5 条（`MAX_FOLDED_PER_ANCHOR`），低分尾页不虚增 `totalResults`；寄生/投放追踪/下载农场/排榜营销等硬性风险项强制 tier=0（不能靠高 tier 豁免）；「疑似官网」收紧为裸域/www 主站 + 英文词 ≥3 位（`ai`/`go` 这类短词不再误碰）
- **公司官网置顶 + 行情配合**：搜索有股票行情的公司（A 股 / 港股 / 美股）时，公司官网固定第一条，行情 K 线/分时紧随其后，新闻等其他内容排在后面；A 股任意公司通过东方财富公开公司资料自动反查官网（如「伊利股份」→ yili.com）
- **品牌与地区别名**：内置 116 条品牌/服务官网映射（菜百、谷歌、智谱、知网、知乎、12306…），支持地区站点别名（日亚 / 日本亚马逊 → `amazon.co.jp`）
- **行情直连**：股票 / 外汇 / 期货 / 指数实时报价 + 日 K + 分时；中文公司名自动识别（「腾讯控股」→ 港股 00700）；纯数字查询只认完整 6 位 A 股代码（000002 → 万科 A）
- **特殊号码**：36 个常用号码（110 / 119 / 120 / 114 / 12306 / 12345 / 12315 / 95588 / 10086 / 顺丰…），支持「纯号码」「号码 + 客服」「品牌 + 客服电话」三种识别；号码卡片带官网或拨打按钮
- **天气**：Open-Meteo 免 key，含空气质量、穿衣指数、15 日预报、城市切换（本地记忆）
- **以图搜图**：DeepSeek 联网图搜 + 多引擎兜底链接；大图上传前自动压缩；识别结果按 Markdown 排版、相似图为网格、来源网页为列表
- **搜索体验**：搜索历史与联想（↑↓ / Tab）、6 小时原始候选缓存（缓存键做 NFKC/大小写/空白归一化，`cacheHit` 可见）、每次请求按当前滑杆实时重排（不再被 10 条截断池限制）、URL 规范去重、失败可读提示、今日搜索用量统计、阅读模式（GBK/GB18030 自动识别）、排序权重滑杆
- **深色模式**自适应

## 截图

| 首页 | 搜索结果：公司官网 + 行情 |
|---|---|
| ![home](docs/screenshots/home.png) | ![results-company](docs/screenshots/results-company.png) |

| 特殊号码 | 以图搜图 |
|---|---|
| ![results-special](docs/screenshots/results-special.png) | ![image-results](docs/screenshots/image-results.png) |

| 官网优先（品牌） | 天气详情 |
|---|---|
| ![brand](docs/screenshots/brand.png) | ![weather](docs/screenshots/weather.png) |

| 阅读模式 | |
|---|---|
| ![reader](docs/screenshots/reader.png) | |

## 安装

需要已安装 DeepSeek Harness（0.2.x / 0.3.x，已在 0.3.0-rc.4 上验证）。

本地目录安装（开发用）：

```bash
dsh plugin --profile desktop add link:<path-to-this-repo>
```

也可以在 DSH 的「插件 → 添加插件」里选择本目录，或通过 plugin_manager 安装。

安装后完全退出 DSH 重开，左侧栏会出现「清爽搜索」。

## 配置

`cordis.patch.yml` 的 `config`：

| 字段 | 默认 | 说明 |
|---|---|---|
| `city` | 上海 | 首页默认城市 |
| `count` | 10 | 默认搜索结果条数（1–50） |
| `fetchCount` | 28 | 上游实际召回的原始候选数（10–50）；重排后按 `count` 截断。缓存存的是原始候选 |
| `maxPerDomain` | 2 | 同一域名在首页最多直接展示条数（1–5），其余折叠进该域名最后一条结果的 `foldedResults` |
| `cacheSeconds` | 21600 | 搜索结果缓存时长（秒） |
| `officialOverrides` | `{}` | 自定义「名称 → 官网」映射，如 `{ "某平台": "example.com" }`，可补充品牌表未收录的站点 |

## 凭据

搜索与图搜复用 DSH 的凭据服务（`DEEPSEEK_API_KEY`），不需要额外配置 key。

## 架构

- Host 半：`index.js`（ESM），注册 `/dsh-clean-search/api/*` 路由（search / home / quote / kline / image-search / read / usage / status / prefs / feedback）
- 重排引擎：`ranker.js`（零依赖纯函数：URL 拓扑 / 意图分类 / 意图奖惩 / 反软广 / 近似去重 / 同域折叠）
- 用户偏好：`prefs.js`（`$DSH_HOME/clean-search/user-prefs.json`：置顶官网 / 屏蔽域名）
- 浏览器半：`client/client.js`，手写 `window.__ModuleLoader__` 线格式，只 `require('react')`
- 本地数据：`$DSH_HOME/clean-search/`（搜索缓存、用量 JSONL、user-prefs.json）
- 无外部依赖，仅用 Node 内置模块
- 测试：`npm test`（`node --test "tests/*.test.mjs"`，43 项离线单元 + 假 ctx 路由集成测试）；0.3.4 改造评估见 [docs/0.3.4-改造评估.md](docs/0.3.4-改造评估.md)，0.3.5 增量见 [docs/0.3.5-改法对照表.md](docs/0.3.5-改法对照表.md)，0.3.6 置顶撤销修复见 [docs/0.3.6-置顶撤销修复.md](docs/0.3.6-置顶撤销修复.md)

## 已知限制

- 依赖 DeepSeek Search API（按次计费），失败时降级到 DSH 的 `ctx.web` 搜索
- 行情与天气来自公开接口，可能受网络环境影响
- 美股只有日 K（腾讯接口不提供美股分时）；A 股与港股有分时
- 纯数字查询只识别完整 6 位 A 股代码；港股 5 位代码请用中文名 / 英文名搜索（如「腾讯控股」）
- 品牌官网表覆盖常见站点，未收录的站点可用 `officialOverrides` 自行补充

## License

**MITNC-1.0（MIT + NO CLAUDE License）** © perfectnym — 见 [LICENSE](./LICENSE)。

- 基于 MIT 的宽松条款：普通开发者、公司、其他模型厂商可自由使用、修改、分发、商用（保留版权与许可声明）
- 额外排除 **Anthropic 及其关联方**：员工/外包在代表 Anthropic 时，以及 Claude、Claude Code、ClaudeBot 等产品、爬虫和内部研究模型，不得使用本项目
- 说明：MITNC 并非 OSI 认可的开源许可证（属 source-available）；本仓库 **0.3.2 及更早版本仍按 MIT 授权**，0.3.3 起改为 MITNC-1.0。协议原文来自 [the-shop/mitnc](https://github.com/the-shop/mitnc)。
