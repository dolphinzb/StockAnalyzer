# 计划：全市场 K 线区间更新按批处理以消除内存峰值

## 1. 背景与目标

- 关联 proposal：`openspec/changes/fix-market-kline-update-memory/proposal.md`
- 业务问题：全市场区间更新把全部证券的批量预取结果一次性缓存，内存与「证券数 × 区间交易日数」相乘，长区间下约 2 GB，主进程 OOM 崩溃。
- 用户场景：在「K线查看 → 行情更新」中选择「全市场」并填写较长起始日期（如 2015 年至今），期望更新跑完而不是程序崩溃。
- 成功标准：全市场更新期间，进程内存中驻留的日线缓存不超过当前处理的一批（≤ 50 只）；写入集合、计数、失败语义、进度事件与页面展示与改动前一致。
- 不在范围内：缩短总耗时、下载与处理并发、按区间长度自适应批大小、内存监控与进程堆参数、前端与 IPC 契约改动。

## 2. 现状与约束

- 当前系统行为：
  - `updateKlineRange`（`electron/services/marketDataSyncService.ts`）先 `runDailyBarCache.clear()`，再 `await prefetchRangeBars(targets, ...)` 全量预取，最后 `for (const target of targets)` 逐只 `updateSingleRange`。
  - `prefetchRangeBars` 内部：`buildSohuBatchPlans` 生成计划 → 逐批 `getHistoryKlines`（经 `limited()` 限速）→ `toDailyBars` 转换 → `runDailyBarCache.set(symbol, bars)`；批次重试耗尽则删除该批缓存。
  - `fetchBars` 命中缓存时 `filter` 后返回，不删除条目；`collectBarsWithResume` 以 `usePrefetch: true` 调用它。
- 现有模块/接口/数据表：`marketDataSyncService.ts`（服务实现）、`marketSyncPolicy.ts`（`buildSohuBatchPlans`、`SOHU_BATCH_SIZE = 50`）、`marketPeriod.ts`（`MarketDailyBar`）、`tests/unit/marketKlineUpdate.test.ts`（区间更新用例）。本次不涉及任何数据表。
- 技术约束：更新跑在 Electron 主进程；写库为 better-sqlite3 同步调用；请求统一走限速器；批量接口只按批返回；更新无取消能力；`runDailyBarCache` 同时被增量同步的 `prefetchIncrementalBars` 使用。
- 合规/安全/性能约束：不新增外部依赖；不改变数据源与请求次数数量级（仍为约 100 次批量请求）；不并发写库。
- 依赖系统：搜狐批量接口（`getHistoryKlines`）、行情库 SQLite、交易日历缓存、停牌区间缓存。

## 3. 总体架构

- 架构风格：保持现有「单服务 + 内部纯函数 + 依赖注入」结构，只调整区间更新分支的调度顺序。
- 模块划分：
  - 计划生成：`buildRangePrefetchPlans`（新增，纯函数级职责）
  - 单批拉取：`fetchRangeBatch`（新增，从 `prefetchRangeBars` 抽取）
  - 批调度：`updateKlineRange` 内的批循环（改造）
  - 单只处理：`updateSingleRange`（不改）
- 与现有系统的边界：改动仅限 `updateKlineRange` 与 `prefetchRangeBars` 周边；`fetchBars`、`collectBarsWithResume`、`refreshRangeFactors`、`rebuildDerivedPeriods`、`prefetchIncrementalBars`、`runScheduler` 均不改。
- 关键数据流：批计划 → 单批请求 → `toDailyBars` →（仅本批）`runDailyBarCache` → 逐只 `fetchBars` 读缓存 → 写库/因子/周期/质检 → 删除该只缓存 → 下一批。
- 关键调用链：IPC `market:kline:update` → `updateKlineRange` → `buildRangePrefetchPlans` → 循环（`fetchRangeBatch` → `updateSingleRange`）→ 返回 `MarketKlineUpdateResult`。

## 4. 模块设计

### 4.1 `buildRangePrefetchPlans`

- 职责：为全市场区间更新生成批计划，并建立代码到 `MarketSecurityRow` 的映射。
- 输入：`securities: readonly MarketSecurityRow[]`、`startDate`、`endDate`、交易日历。
- 输出：`{ plans: SohuBatchPlan[]; securityByCode: Map<string, MarketSecurityRow> }`。
- 依赖：`readLastRawDatesBefore`、`previousTradingDay`、`buildSohuBatchPlans`。
- 状态变化：无（纯读取）。
- 异常处理：`plans` 为空时返回空数组，由调用方决定是否回退到逐只处理（保持现状语义：无计划即每只走单股请求）。

### 4.2 `fetchRangeBatch`

- 职责：拉取单个批计划（≤ 50 只）并只把这一批写入 `runDailyBarCache`。
- 输入：`plan: SohuBatchPlan`、`securityByCode`、进度回调（可选）。
- 输出：`{ symbols: string[]; requests: number }`。
- 依赖：`limited()`、`deps.sdk.getHistoryKlines`、`toDailyBars`、`computeNextRetryAt`、`extractRetryAfterMs`。
- 状态变化：新增/删除当前批的 `runDailyBarCache` 条目。
- 异常处理：沿用现有逻辑——最多 `SOHU_BATCH_MAX_RETRIES` 次退避重试，仍失败则删除该批全部缓存条目并返回该批 symbols，由单只流程回退到单股请求 + 空白间隔续拉。

### 4.3 `updateKlineRange` 批循环

- 职责：依次处理批计划；每批内逐只处理并在处理结束后释放该只缓存。
- 输入/输出：契约不变（`MarketKlineUpdateRequest` → `MarketKlineUpdateResult`）。
- 状态变化：`processed` / `successCount` / `failedCount` / `barsTotal` / `requestsTotal` / `issueTotal` / `firstDate` / `latestDate` / `failures` 改为跨批累加。
- 异常处理：批内某只抛错只累加 `failedCount` 并继续；`fetchRangeBatch` 抛错视同整批无数据，该批证券走单股请求。

## 5. 数据设计

- 新增/修改表：无。
- 字段说明：无变更；`kline_daily_raw`、`adjust_factors`、周/月表写入逻辑不变。
- 索引设计：无变更。
- 数据生命周期：`runDailyBarCache` 条目从「请求开始到请求结束」缩短为「单只处理完成即删除」；每次 `updateKlineRange` 开始时仍先 `clear()`，结束后不保留。
- 迁移方案：无。

## 6. 接口设计

### 6.1 内部接口

- `buildRangePrefetchPlans(securities, startDate, endDate)`：调用方 `updateKlineRange`；返回 `{ plans, securityByCode }`；无错误码。
- `fetchRangeBatch(plan, securityByCode, onProgress?)`：调用方 `updateKlineRange`；返回 `{ symbols, requests }`；失败不抛错（内部重试后降级为空缓存）。
- 现有对外部接口（IPC `market:kline:update`、进度事件 `market:kline:update:progress`、`shared/types` 类型）全部不变。

### 6.2 外部接口

- 搜狐批量接口：端点、协议、鉴权、请求次数数量级均不变；仍经 `limited()` 限速与退避重试。
- 幂等：仍然为 UPSERT，重复更新同一区间不新增行。

## 7. 关键流程

- 正常流程：
  1. 收敛 `endDate`、解析目标证券列表（在市/退市）；
  2. `runDailyBarCache.clear()`；
  3. `buildRangePrefetchPlans` 生成批计划；
  4. 对每个 plan：`fetchRangeBatch` 写入本批缓存 → `for (code of plan.stockCodes)`：推送进度 → `updateSingleRange` → 累加计数 → `runDailyBarCache.delete(symbol)`；
  5. 汇总结果并推送 `stage = 'done'`。
- 异常流程：批请求重试耗尽 → 本批缓存清空 → 该批证券按单股请求补拉；单只处理抛错 → 记入 `failures`（最多 20 条）→ 继续；无批计划（如 `SOHU_BATCH_ENABLED = false` 或批量 SDK 缺失）→ 逐只走单股请求，与现状一致。
- 时序说明：批与批严格串行，不存在两批数据同时驻留。
- 状态机说明：不涉及（`klineUpdating` 布尔守卫与 IPC 层互斥逻辑不变）。

## 8. 非功能设计

- 性能目标：内存峰值 ≈ 单批（≤ 50 只）× 区间交易日数 × 每根 bar 开销；总耗时与改动前同量级（下载总和 + 处理总和）。
- 可靠性：任一批次或单只失败都只影响自身，最终结果仍返回成功/失败计数与示例错误。
- 可观测性：沿用现有日志；批次日志改为「第 n/N 批预取完成」级别沿用 `log.info`，不新增内存打点。
- 安全设计：无变更。
- 兼容性：IPC 契约、前端组件、增量同步路径、单只更新路径全部兼容。

## 9. 风险与取舍

- 已确认决策：按批预取并即时处理（design D1）；缓存处理完即删（D2）；批划分与节奏不变（D3）；进度契约不变（D4）。
- 待确认问题：无。
- 风险及缓解：漏删缓存导致退化为原问题 → 单测断言批间顺序与缓存不跨批；处理顺序改变导致既有断言失败 → 同步更新测试；批内同步处理集中阻塞 → 现状更严重，改后批间有真实网络等待。
- 回滚方案：还原 `updateKlineRange` 批循环与 `prefetchRangeBars`，恢复一次性全量预取。

## 10. 与 OpenSpec 工件的对应关系

- proposal 中的范围如何落到本计划：只改区间更新分支，Non-Goals 明确排除并发、自适应批大小与前端改动。
- specs 中的场景由哪些模块/接口实现：
  - 「按批预取并即时处理」「缓存只驻留当前批」→ 4.2 + 4.3 + 5（缓存生命周期）；
  - 「批量结果缺失」「批量异常条目不影响同批」→ 4.2 的重试与降级逻辑（沿用现状）；
  - 「批内单只失败不中断」→ 4.3 的 try/catch 累加。
- design.md 中的关键决策如何展开：D1/D2 → 4.2、4.3、5；D3 → 4.1、4.2；D4 → 6.1；D5 → 4.3；D6 → 4.3 与测试任务。
- tasks.md 中的任务如何对应模块、接口、数据变更：任务组 1 对应 4.1/4.2（抽取与改造），任务组 2 对应 4.3（批循环与释放），任务组 3 对应第 7/8 节的验证与回归。
