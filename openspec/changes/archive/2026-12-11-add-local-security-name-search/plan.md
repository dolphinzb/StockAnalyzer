# 计划：交易记录录入改用本地证券名录实时检索

## 1. 背景与目标

- 关联 proposal：`openspec/changes/add-local-security-name-search/proposal.md`
- 业务问题：交易录入的股票名称依赖「输入完成 → 远端行情 provider 反查」，每笔录入一次外部请求，网络/provider 异常时名称带不出，且输入过程中无候选、易错码。
- 用户场景：在持仓页点「新增交易」，输 `6005` 时看到 `600519 贵州茅台` 候选并点选，代码与名称一次填好；或直接输 `600519` 后失焦由本地名录补名称；名录未同步时仍能手填保存。
- 成功标准：交易录入期间主进程不再收到 `stock:get-name`；输入停止后 400ms 内出候选；精确代码命中只补名称；多候选不擅自改写输入；检索失败不阻断保存。
- 不在范围内：自选股录入名称来源、`stock:get-name` 与 provider 适配器删除、`market:securities:list` 契约/排序调整、拼音检索与键盘导航、候选虚拟滚动、交易保存与持仓/资金链逻辑。

## 2. 现状与约束

- 当前系统行为：`src/components/TradeEditor.vue` 的 `handleStockCodeBlur` / `handleStockCodeEnter` → `fetchStockName()` → `window.positionApi.getStockName(code)` → `stock:get-name` → `priceFetcher.fetchStockName` → provider HTTP → 回填 `stockName`。编辑态（`props.record` 存在）与空输入直接返回。
- 现有模块/接口/数据表：
  - 表 `securities`（`sql/market-migrations/001_init.sql`，行情库 `market_data.db`）：`code` 主键、`name`、`exchange`、`type`、`is_active`、`delist_date` 等。
  - 仓储 `marketRepository.searchSecurities`：`keyword` 非空时 `(code LIKE ? OR name LIKE ?)`，`ORDER BY code ASC`，支持 `status`/`type`/`exchange`/分页。
  - IPC `market:securities:list`（`electron/index.ts`，`SCHEMAS.marketSecuritiesList`，`keyword ≤ 64`、`pageSize ≤ 200`）→ preload `marketDataAPI.listSecurities`。
  - 前端联想先例：`MarketKlineUpdatePanel.vue` / `MarketKlineView.vue` / `PatternSimilarityView.vue`（防抖 + 序号丢弃过期响应 + 点击回填）。
  - 前端纯逻辑 + 单测先例：`src/utils/marketKlineUpdatePanel.ts` 与 `tests/unit/marketKlineUpdatePanel.test.ts`。
- 技术约束：渲染进程只能经 preload 契约访问数据；本次不新增 IPC；无 Vue 组件测试设施，可测逻辑需抽为纯函数。
- 性能约束：单次候选查询 `pageSize = 20`，关键字去抖，避免逐键请求；候选查询是本地 SQLite `LIKE` 查询，耗时为毫秒级。
- 依赖系统：行情库 SQLite（只读查询）、preload 的 `marketDataAPI`、既有 IPC 校验层。

## 3. 总体架构

- 架构风格：渲染进程内「组件状态 + 纯函数规则 + 既有 IPC 通道」，主进程零改动。
- 模块划分：
  - `src/components/TradeEditor.vue`：输入状态、防抖调度、候选渲染与交互、名称回填编排。
  - `src/utils/tradeStockSearch.ts`（新增）：查询参数构造与候选挑选规则（纯函数）。
  - 既有链路（复用，不改）：`preload/index.ts` → `electron/index.ts`（`market:securities:list`）→ `marketRepository.searchSecurities` → `securities` 表。
  - `tests/unit/tradeStockSearch.test.ts`（新增）：纯函数单测。
- 与现有系统的边界：不改 `src/components/StockEditor.vue`、`electron/services/priceFetcher.ts`、`electron/ipcValidation.ts`、`electron/services/marketRepository.ts`、`shared/types/index.ts` 与任何 SQL。
- 关键数据流：键入 → 去抖 → `listSecurities({ keyword, status: 'all', page: 1, pageSize: 20 })` → `securities` 表 LIKE 查询 → 候选数组 → 渲染列表 → 选中/失焦回填 `stockCode` / `stockName`。
- 关键调用链：`handleStockCodeInput` → `scheduleSearch` → `runSearch` → `querySecurities` → `window.marketDataAPI.listSecurities`；`handleStockCodeBlur` / `handleStockCodeEnter` → `resolveStockName` → `pickSecurityCandidate`。

## 4. 模块设计

### 4.1 `src/utils/tradeStockSearch.ts`（新增）

- 职责：把「如何查」与「查到的候选怎么用」变成可测的纯规则。
- 输入：关键字字符串、`SecuritiesDirectoryItem[]`（来自 `shared/types`）。
- 输出：
  - `TRADE_SECURITY_CANDIDATE_LIMIT = 20`
  - `buildTradeSecuritySearchQuery(keyword: string): SecuritiesDirectoryQuery` → `{ keyword: keyword.trim(), status: 'all', page: 1, pageSize: 20 }`
  - `pickSecurityCandidate(items: readonly SecuritiesDirectoryItem[], keyword: string): SecuritiesDirectoryItem | null`：代码完全相等优先 → 唯一候选 → `null`；空关键字返回 `null`。
- 依赖：仅类型依赖 `../../shared/types`，无运行时依赖。
- 状态变化：无（纯函数）。
- 异常处理：不抛异常；非法/空输入返回 `null` 或空关键字查询参数（查询层由主进程校验兜底）。

### 4.2 `src/components/TradeEditor.vue`（改造）

- 职责：交互与编排。
- 输入：用户键入、聚焦/失焦、回车；`props.record`（编辑态）。
- 输出：`stockCode` / `stockName` 双向绑定值、候选列表状态、`save` 事件（结构不变）。
- 状态变化：
  - 新增 `candidates`（`SecuritiesDirectoryItem[]`）、`showCandidates`、`isSearching`；移除 `isLoadingStockName`。
  - 模块内 `debounceTimer`、`searchSeq`、`searchedKeyword`（复用同关键字的候选，避免失焦重复查询）。
- 异常处理：`listSecurities` rejected 时 `console.error` + 清空候选，不弹提示、不阻断保存；`marketDataAPI` 缺失时视同无可选名录，退回手填。
- 本地证券名录关键字检索（`querySecurities`）在组件内只做「调 API + 返回 items」，规则不落在组件里。

## 5. 数据设计

- 新增/修改表：无。
- 字段说明：只读使用 `securities.code`、`name`、`exchange`、`is_active`、`delist_date`。
- 索引设计：沿用既有 `securities(code)` 主键与 `idx_securities_exchange_active`；`LIKE '%kw%'` 为全表扫描但表规模约数千行，可接受。
- 数据生命周期：无写入、无缓存表；候选数组只存在于组件内存，随弹窗卸载释放。
- 迁移方案：无。

## 6. 接口设计

### 6.1 内部接口

- 接口名：`marketDataAPI.listSecurities(query?: SecuritiesDirectoryQuery): Promise<SecuritiesDirectoryPage>`
- 调用方：`TradeEditor.vue` 的 `querySecurities`
- 请求/响应：
  - 请求 `{ keyword: string, status: 'all', page: 1, pageSize: 20 }`
  - 响应 `{ items: SecuritiesDirectoryItem[], total, page, pageSize }`，组件只使用 `items`
- 错误码：主进程侧 `INVALID_INPUT`（本次入参固定合法）；行情库未初始化时 rejected promise，由组件捕获降级。

### 6.2 外部接口

- 本次不新增、不调用任何外部 HTTP 接口；交易录入路径原有的 provider 调用被移除。

## 7. 关键流程

- 正常流程（输入检索）：键入 → `scheduleSearch`（清旧定时器，250ms 后触发）→ `runSearch` → 结果序号匹配则更新 `candidates` 并展开 → 用户点击候选 → `selectCandidate` 回填代码+名称并收起。
- 正常流程（失焦/回车回填）：`handleStockCodeBlur`（清定时器、收起列表）→ `resolveStockName` → 同一关键字的候选直接复用，否则重新查询 → 精确命中只写 `stockName`；唯一候选写 `stockCode` + `stockName`；多候选不写 → 清空候选。
- 异常流程：查询 rejected → 记日志、清空候选；名录为空 → 候选为空，用户手填。
- 时序说明：每次检索自增 `searchSeq`，`resolveStockName` 也自增序号，确保失焦后到达的旧检索结果不会重新展开列表或覆盖回填值。
- 状态机说明：`候选展开` 仅在 `hasFocus` 语义下成立——聚焦且候选非空则展开；失焦、选中候选、回填结束时收起。

## 8. 非功能设计

- 性能目标：单次输出去抖后仅 1 次 IPC 查询；候选 ≤ 20 条；组件渲染无额外重排（绝对定位下拉）。
- 可靠性：查询失败与名录为空均不影响表单提交；编辑态不触发检索。
- 可观测性：查询失败仅 `console.error`，不新增日志文件通道与全局提示。
- 安全设计：关键字仅作为 IPC 参数，经既有 schema 校验（≤ 64 字符），不拼接 SQL（仓储使用参数绑定）。
- 兼容性：`stock:get-name` 保留，自选股录入路径不受影响；`shared/types` 无变化，无需迁移。

## 9. 风险与取舍

- 已确认决策：见 `design.md` D1–D8（复用既有通道、250ms 防抖+序号、规则抽纯函数、`status = 'all'`、精确优先不猜、不做远端兜底）。
- 待确认问题：自选股录入是否后续也改本地；候选是否加入「持仓中/最近使用」优先。
- 风险及缓解：
  - 名录未同步 → 手填 + helper 文案。
  - 关键字过泛导致候选过多 → 限 20 条、按代码升序，用户收紧关键字。
  - 下拉被 Modal `overflow` 裁剪 → 置于表单首项、限高滚动。
- 回滚方案：恢复 `TradeEditor.vue`，删除新增工具与测试文件。

## 10. 与 OpenSpec 工件的对应关系

- proposal 范围落地：proposal 的「What Changes」4 条分别落到 4.1（规则工具）、4.2（组件改造）、7（流程）、8（兼容性与保留项）。
- specs 场景覆盖：
  - 「输入代码片段/名称片段出现候选」「退市证券可选」「不触发远端名称查询」「检索无匹配」→ 3、7 与 4.2。
  - 「点击候选」「回车选中」→ 4.2 交互与 `pickSecurityCandidate`。
  - 「精确代码命中」「名称关键字唯一命中」「多候选不做猜测」→ 4.1 的 `pickSecurityCandidate` + 7 的 `resolveStockName`。
  - 「名录尚未同步」「检索通道失败」→ 4.2 异常处理。
  - 「编辑历史交易」→ 4.2 编辑态短路。
  - `quote-data-source` MODIFIED 场景「交易记录录入不经过 provider」→ 移除 `positionApi.getStockName` 调用。
- design 决策展开：D1/D2 → 3 与 6.1；D3/D8 → 4.2 与 7；D4 → 4.1；D5 → 5 与 4.2 渲染；D6 → 7；D7 → 4.2 异常处理。
- tasks 对应：任务 1.x → 4.1 与单测；2.x → 4.2；3.x → 校验与手测回归。
