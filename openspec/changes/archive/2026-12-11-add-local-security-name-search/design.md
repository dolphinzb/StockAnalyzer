## Context

**现状（交易录入）**：`src/components/TradeEditor.vue` 的股票代码框在 `@blur` / `Enter` 时调用 `window.positionApi.getStockName(code)` → `ipcRenderer.invoke('stock:get-name')` → `electron/services/priceFetcher.ts` 的 `fetchStockName` → 按 `config.api.provider` 选适配器 → 外部行情 HTTP 接口取快照 `name`。只有「输入完成」时有一次反馈，且依赖网络与 provider 可用性。

**已有本地能力**（无需新增）：

- 表：`sql/market-migrations/001_init.sql` 的 `securities`（`code` 主键、`name`、`exchange`、`type`、`is_active`、`delist_date` …），位于独立行情库 `market_data.db`。
- 仓储：`electron/services/marketRepository.ts` 的 `searchSecurities(db, query)`，`keyword` 非空时追加 `(code LIKE ? OR name LIKE ?)`，固定 `ORDER BY code ASC` + 分页；`getSecurity(db, code)` 只做精确单查。
- 通道：`market:securities:list`（`electron/index.ts`，经 `handleValidated` + `SCHEMAS.marketSecuritiesList` 校验：`keyword ≤ 64`、`pageSize ≤ 200`）→ `preload/index.ts` 暴露为 `marketDataAPI.listSecurities`。
- 前端既有联想先例（同一模式三处）：`MarketKlineUpdatePanel.vue`、`MarketKlineView.vue`、`PatternSimilarityView.vue`——300ms 防抖 + 序号丢弃过期响应 + 候选点击回填。

**约束**：

- 渲染进程与主进程只能通过既有 preload 契约通信；本次不新增 IPC。
- `securities` 名录由用户在「证券名录/行情库同步」页触发同步，可能为空或滞后于最新上市。
- 项目无 Vue 组件测试基础设施，前端可验证逻辑按既有惯例抽到 `src/utils/*.ts` 并用 vitest 单测（先例：`marketKlineUpdatePanel.ts` + `tests/unit/marketKlineUpdatePanel.test.ts`）。

## Goals / Non-Goals

**Goals:**

- 交易录入的股票名称来自本地 `securities` 表，输入过程中即可检索并有候选，降低手填与错码概率。
- 交易录入不再产生外部行情请求（`stock:get-name` 调用次数为 0）。
- 检索、回填与降级规则可测：核心挑选规则是纯函数并有单测。
- 改动面收敛在 `TradeEditor.vue` + 新增一个工具文件与测试，主进程零改动。

**Non-Goals:**

- 不改自选股录入（`StockEditor.vue`）的远端反查行为，不删除 `stock:get-name`、`fetchStockName` 与 provider 适配器。
- 不改 `market:securities:list` 的契约、校验、排序与 `searchSecurities` 语义（其它三处在用，任何排序变化都会影响它们）。
- 不做候选的键盘上下键导航、虚拟滚动、按拼音/简拼检索。
- 不做名录缺失时的远端兜底。
- 不改交易保存、持仓快照链与资金明细一致性逻辑。

## Decisions

### D1：复用 `market:securities:list`，不新增「按代码取名称」通道

`searchSecurities` 已具备「代码或名称包含匹配 + 分页」，正好覆盖输入过程联想；`getSecurity` 只能精确单查，无法支持逐字检索。

替代方案与否决理由：

- **新增 `market:securities:get`（精确单查）**：多一条通道、多一份校验与测试，且仍无法解决「输入过程没有候选」的核心诉求。
- **渲染进程直接读库**：渲染进程无 DB 访问权，违背现有进程边界。

### D2：检索请求在渲染进程发起，主进程与 IPC 契约零改动

`TradeEditor.vue` 直接调用 `window.marketDataAPI.listSecurities(...)`，与 `MarketKlineUpdatePanel` 等页面共用同一通道与同一校验 schema。入参固定 `{ keyword, status: 'all', page: 1, pageSize: 20 }`，不会触发 `pageSize ≤ 200` 的拒绝路径。

### D3：防抖 250ms + 序号丢弃过期响应 + 失焦取消挂起检索

- 输入去抖 250ms（既有三处用 300ms，本次取 250ms 以缩短键入到候选的延迟；两者都在 spec 的「最后一次输入后 400ms 内发出」范围内）。
- 每次请求自增 `searchSeq`，响应回来时不匹配即丢弃，避免慢请求覆盖新关键字的候选。
- 失焦时清空挂起的定时器并把序号推进到「本次回填」，防止「失焦后又弹出候选列表」。

### D4：候选挑选规则抽成纯函数，组件只负责状态

新增 `src/utils/tradeStockSearch.ts`：

- `TRADE_SECURITY_CANDIDATE_LIMIT = 20`
- `buildTradeSecuritySearchQuery(keyword)` → `{ keyword: 去空白, status: 'all', page: 1, pageSize: 20 }`
- `pickSecurityCandidate(items, keyword)` → 代码完全相等优先；否则唯一候选；否则 `null`

理由：与 `marketKlineUpdatePanel.ts` 的既有做法一致，规则可在 `tests/unit/tradeStockSearch.test.ts` 里覆盖「精确优先 / 唯一候选 / 多候选不猜 / 空输入」，无需组件测试设施。

### D5：`status: 'all'`，候选区分退市

历史交易补录可能涉及已退市证券，因此不能默认 `active`。候选项右侧显示 `exchange`，`isActive = false` 时追加「退市」标识。排序沿用后端 `code ASC`，前端不二次排序，避免与名录页行为不一致。

### D6：名称回填「精确优先 → 唯一候选 → 不猜」

- 精确代码命中：只回填名称，代码保持用户输入（视觉上无跳变）。
- 唯一候选且代码不等（用户按名称检索）：同时补全代码与名称。
- 多候选：不改写任何输入，把选择权留给用户点候选。
- 名称输入框始终可编辑，回填只是建议值，不锁定。

### D7：不做远端兜底

本地无匹配时不回退 `stock:get-name`。理由：需求目标就是去掉远端依赖；两个来源混用时「为什么有时带不出名称」无法向用户解释，且会把每次录入重新绑回网络。降级路径为手填，靠输入框下方的 helper 文案说明数据来源。

### D8：交互细节

- 候选项用 `@mousedown.prevent` 触发选择：避免 `blur` 先把列表收掉导致点不到。
- 输入框重新聚焦且已有候选时重新展开列表，便于「失焦后想换一只」的场景。
- 编辑态（props 有 `record`）时输入框本身 disabled，检索与回填全部跳过，名称沿用记录值。
- 回车：候选展开时先尝试选中（精确 → 唯一），否则按失焦规则回填。

## Risks / Trade-offs

- [名录未同步导致无法自动带名] → 名称框可手填 + helper 文案说明「来自本地证券名录」；名录同步入口已在「证券名录」页，属用户可自行修复的状态。
- [2600 条以上同名关键字结果过多，用户难以定位] → 候选限 20 条且按代码升序；输入更精确的关键字即可收敛，不做拼音/模糊增强。
- [候选列表被 Modal 的 `overflow-y: auto` 裁剪] → 候选绝对定位在输入框正下方、限高可滚动，位于表单第一项，实际不会超出弹窗可视区。
- [本地检索结果与用户手上券商 App 名称不一致（如带后缀）] → 名称可手改，落库以用户提交值为准，不改既有保存逻辑。
- [与 `quote-data-source` 现有 requirement 冲突] → 本次以 MODIFIED delta 收窄该 requirement 到自选股录入，并新增「交易记录录入不经过 provider」场景，归档时同步主规格。

## Migration Plan

- 无数据迁移、无 DB 结构变更、无 IPC 契约变更、无新增依赖。
- 上线即生效；无需配置开关。
- 回滚：恢复 `TradeEditor.vue` 原实现，删除 `src/utils/tradeStockSearch.ts` 与 `tests/unit/tradeStockSearch.test.ts`，规格随 change 一并撤回。

## Open Questions

- 自选股录入是否也应统一改为本地名录检索？（本次不做，留作后续 change；`stock:get-name` 通道暂不废弃。）
- 是否需要在候选列表中加入「最近使用/持仓中标的」优先排序？（当前固定代码升序，先观察实际录入体验。）
