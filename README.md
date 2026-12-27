# 清爽搜索 · @perfectnym/dsh-clean-search

给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 用的**无广告搜索首页**插件：搜索结果官网优先、竞价广告降权，并把天气、行情走势、特殊号码与以图搜图收进同一个搜索页。

> **v0.4.0**：在首页或网页结果页输入关键词，点「图片」直接搜图。相机按钮只选择文件，不立即上传。旧版链接用户请先按下方「安装」迁移包名。

## 功能

- **同义词与缩写**：网页搜索支持「社保 / 社会保险」「K8s / Kubernetes」等双向匹配，也能在公积金问题中匹配「异地提取 / 跨省支取」。部分缩写会在同一次检索中补一个全称，结果页显示补充词；需要原样搜索时，打开「搜索工具 → 精确匹配」。
- **按问题调整时效**：新闻优先近期报道，软件版本和政策变化采用更长的时间窗口。查询往年资料、具体版本号或设置日期筛选时，不给新页面额外加分。缓存仍默认 6 小时，命中时显示缓存年龄；要获取新候选可点「刷新」。在「排序偏好」把时效滑杆调到 0 可关闭日期加权。
- **搜索质量（0.4.0）**：按 [Search API](https://api-docs.deepseek.com/zh-cn/api/search/) 的 0–3 分归一化排序分；中文长查询按相邻字对匹配，英文保留单词边界。「苹果怎么保存」不加官网，「知乎」仍优先官网。媒体不自动算官网，同页优先无追踪链接，短标题相同不直接判搬运。离线复测：`node --test --test-name-pattern=质量回放 tests/integration.test.mjs`。
- **意图感知重排（0.3.4）**：上游先召回 `fetchCount`（默认 28）条原始候选再在本地实时重排；识别寻址 / 下载 / 技术排障 / 消费评测 / 通用五类意图——「Python 下载」把第三方下载站降权并打标、技术排障优先一手文档、评测词压制排榜营销站；同时反媒体寄生商讯路径（`/shangxun/`、`/tuiguang/` 等）、反内容农场与 SEO 堆砌、剥离 `utm_*`/`bd_vid` 等追踪参数；标题/摘要高重合的搬运镜像去重并优先保留权威源；同域名超出 `maxPerDomain` 的结果折叠为可展开的「同站其余 N 条」
- **个人偏好**：结果可选「置顶此站 / 屏蔽此站」，保存在 `$DSH_HOME/clean-search/user-prefs.json`。置顶只针对当前搜索词和所选主机名（忽略 `www.`），优先于默认品牌首页。「你已置顶」不代表官方认证。
- **撤销与管理**：置顶或屏蔽后，结果重新显示时开始计时，5.5 秒内可以「撤销」。从「偏好管理」可移除已置顶站点或已屏蔽域名。撤销 A→B 会恢复 A；若已改为 C，旧撤销操作不会覆盖 C。「取消置顶」则直接移除，不恢复前值。
- **折叠区质量门禁 & 防误判（0.3.5）**：干净主卡不接收 warn/sponsored 的同域软广，单卡最多折叠 5 条（`MAX_FOLDED_PER_ANCHOR`），低分尾页不虚增 `totalResults`；寄生/投放追踪/下载农场/排榜营销等硬性风险项强制 tier=0（不能靠高 tier 豁免）；「疑似官网」收紧为裸域/www 主站 + 英文词 ≥3 位（`ai`/`go` 这类短词不再误碰）
- **公司官网与行情**：搜索有股票行情的公司时，优先展示已识别的公司官网和行情图；手动置顶站点优先于默认官网。A 股可通过东方财富公开公司资料反查官网（如「伊利股份」→ yili.com）。
- **品牌与地区别名**：内置 116 条品牌/服务官网映射（菜百、谷歌、智谱、知网、知乎、12306…），支持地区站点别名（日亚 / 日本亚马逊 → `amazon.co.jp`）
- **行情直连**：股票 / 外汇 / 期货 / 指数实时报价 + 日 K + 分时；中文公司名自动识别（「腾讯控股」→ 港股 00700）；纯数字查询只认完整 6 位 A 股代码（000002 → 万科 A）
- **特殊号码**：36 个常用号码（110 / 119 / 120 / 114 / 12306 / 12345 / 12315 / 95588 / 10086 / 顺丰…），支持「纯号码」「号码 + 客服」「品牌 + 客服电话」三种识别；号码卡片带官网或拨打按钮
- **天气**：Open-Meteo 免 key，含空气质量、穿衣指数、15 日预报、城市切换（本地记忆）
- **图片频道**：通过 [DeepSeek Search API](https://api-docs.deepseek.com/zh-cn/guides/search/) 支持文搜图、以图搜图、图文混搜和局部框选。选图或拖入文件后可拖动框选、补充描述，再点「搜图」。框选指示搜索区域，**仍发送整图和坐标**，不用于遮挡隐私。支持 PNG、JPEG、WebP、GIF，文件最大 32 MiB，大图本地压缩。
- **图片预览**：缩略图按需加载；点击放大，方向键翻图、Esc 关闭；可打开图片、访问网页或再搜相似图，返回上组无需再次检索。搜索结果按上游顺序去重，沿用屏蔽列表。
- **独立 AI 识图**：只在选择本地图片后手动点击，识别整图，不联网搜图。另按模型 Token 计费，不包含在搜索费用估算中。
- **网页搜索工具**：限定或排除网站、语言、日期、精确短语。筛选时不补官网或行情卡片；网页结果支持网站图标，失败时回退到域名首字母。
- **搜索体验**：搜索历史与联想（↑↓ / Tab）、6 小时原始候选缓存（缓存键做 NFKC/大小写/空白归一化，`cacheHit` 可见）、每次请求按当前滑杆实时重排（不再被 10 条截断池限制）、URL 规范去重、失败可读提示、今日搜索用量统计、阅读模式（GBK/GB18030 自动识别）、排序权重滑杆
- **深色模式**自适应

## 截图（旧版，图片频道已更新）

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

需要已安装 DeepSeek Harness。包名为 `@perfectnym/dsh-clean-search`，侧边栏名称仍为「清爽搜索」。

本地目录安装（开发用）：

```bash
dsh plugin --profile desktop add link:<path-to-this-repo>
```

也可以在 DSH 的「插件 → 添加插件」里选择本目录，或通过 plugin_manager 安装。

**从旧本地链接迁移**：先确认旧插件来源是本仓库目录，在插件管理器中移除旧的 `dsh-clean-search` 链接，再添加同一本地目录。不要同时安装两个名字，不要删除数据目录。API 路径、面板 ID、历史记录、城市和排序偏好键、置顶和屏蔽数据目录保持不变。新版使用新的网页缓存键，首次查询可能重新请求上游。

**注意**：npm 上无作用域的 `dsh-clean-search` 属于其他项目。本仓库保留 `private: true` 防止误发布。安装后在左侧栏打开「清爽搜索」；如果插件管理器提示需要重启，再完全退出并重开 DSH。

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
- 图片检索：`image-search.js`，原生 Search 与按需 Messages 分开调用；图片请求不写入网页缓存，用量日志不保存图片、描述或签名链接。
- 重排引擎：`ranker.js`（零依赖纯函数：URL 拓扑 / 意图分类 / 意图奖惩 / 反软广 / 近似去重 / 同域折叠）
- 查询处理：`query-signals.js`（上下文词表、缩写边界、查询主题和发布时间评分）。只影响网页检索，不增加请求轮次或调用 AI 重排。
- 用户偏好：`prefs.js`（`$DSH_HOME/clean-search/user-prefs.json`：置顶站点 / 屏蔽域名）
- 浏览器半：`client/client.js`，手写 `window.__ModuleLoader__` 线格式，只 `require('react')`
- 本地数据：`$DSH_HOME/clean-search/`（搜索缓存、用量 JSONL、user-prefs.json）
- 无外部依赖，仅用 Node 内置模块
- 测试：`npm test`（`node --test "tests/*.test.mjs"`，离线单元 + 假 ctx 路由集成测试）；0.3.4 改造评估见 [docs/0.3.4-改造评估.md](docs/0.3.4-改造评估.md)，0.3.5 增量见 [docs/0.3.5-改法对照表.md](docs/0.3.5-改法对照表.md)，0.3.6 置顶撤销修复见 [docs/0.3.6-置顶撤销修复.md](docs/0.3.6-置顶撤销修复.md)

## 已知限制

- DeepSeek 原生搜索按成功且上游非空的请求估算，每次 ¥0.005。仅网页支持降级到 DSH 的 `ctx.web`；图片搜索失败不会将图片转交其他引擎。临时图片链接会过期，建议保存来源网页。
- 行情与天气来自公开接口，可能受网络环境影响
- 美股只有日 K（腾讯接口不提供美股分时）；A 股与港股有分时
- 纯数字查询只识别完整 6 位 A 股代码；港股 5 位代码请用中文名 / 英文名搜索（如「腾讯控股」）
- 品牌官网表覆盖常见站点，未收录的站点可用 `officialOverrides` 自行补充

## License

**MITNC-1.0（MIT + NO CLAUDE License）** © perfectnym — 见 [LICENSE](./LICENSE)。

- 基于 MIT 的宽松条款：普通开发者、公司、其他模型厂商可自由使用、修改、分发、商用（保留版权与许可声明）
- 额外排除 **Anthropic 及其关联方**：员工/外包在代表 Anthropic 时，以及 Claude、Claude Code、ClaudeBot 等产品、爬虫和内部研究模型，不得使用本项目
- 说明：MITNC 并非 OSI 认可的开源许可证（属 source-available）；本仓库 **0.3.2 及更早版本仍按 MIT 授权**，0.3.3 起改为 MITNC-1.0。协议原文来自 [the-shop/mitnc](https://github.com/the-shop/mitnc)。
