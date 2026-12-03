## Why

页面上的“真实最早缺失日期”当前取所有真实缺口任务 `firstMissingDate` 的全局最小值，而 `firstMissingDate = nextTradingDay(last_success_date)` 可能正好落在停牌日上。实测数据：ST沈化（000698）最后成功日 `2026-12-01`，`2026-12-02` 停牌、`2026-12-03` 复牌，任务因复牌日缺数据被正确判为真实缺口，但页面显示的最早缺失日期是 `2026-12-02`——停牌日本来就没有、也不该有行情，这个日期对用户是误导。

同类问题在长期停牌股复牌时更严重：若某股断点为 `2026-10-12`、从 `2026-10-13` 起停牌、数月后才复牌，补齐前页面会显示 `2026-10-13`，而真正缺失的只有复牌日之后的数据。

## What Changes

- 新增“有效缺失首日”（`effectiveFirstMissingDate`）：对每个真实缺口任务，从 `firstMissingDate` 沿交易日历前进，跳过被已确认停牌区间覆盖的交易日，取第一个未被覆盖的交易日。
- `earliestMissingDate` 改为所有真实缺口任务 `effectiveFirstMissingDate` 的最小值，不再由 `earliestLastSuccess` 再推一次 `nextTradingDay`。
- **BREAKING（展示口径）**：`earliestMissingDate` 的含义由“真实缺口任务起点的最小值”调整为“真实缺口任务有效缺失首日的最小值”；字段名与接口不变，停牌覆盖的交易日不再计入。
- 任务分类、`incrementalTaskCount`、`suspensionCoveredTaskCount`、`suspensionCoveredEarliestDate` 的口径保持不变；停牌覆盖任务仍被排除，真实缺口任务仍会被重置和补跑。
- 请求锚点显式化：批量预取任务输入新增 `anchorDate = last_success_date` 用作请求下界，单股增量请求下界改为直接取 `last_success_date`，不再依赖 `previousTradingDay(firstMissingDate)` 恰好等于断点这一隐含假设。行为与现状等价，但避免未来调整起点时把锚点落到停牌日。
- 停复牌数据状态不是 `ok` 时，`effectiveFirstMissingDate` 退化为 `firstMissingDate`，保持现有保守口径。
- 不改变下载起点写入范围：`newBars` 仍只写入 `firstMissingDate` 之后的数据，停牌日本来没有 bar。

## Capabilities

### New Capabilities

无。本变更只调整既有能力的统计与展示口径。

### Modified Capabilities

- `market-suspension-tracking`: 新增“有效缺失首日”的定义与计算规则，明确停牌覆盖的交易日不得计入最早缺失日期，并保留 `firstMissingDate` 作为断点起点语义。
- `market-data-sync`: 增量补跑与同步状态中的 `earliestMissingDate` 改为取有效缺失首日最小值；增量请求下界显式使用 `last_success_date` 作为锚点。
- `market-data-management-ui`: 页面“真实最早缺失日期”展示有效缺失首日，新增复牌日等于最新交易日、长期停牌股复牌两类场景。

## Impact

- 修改：`electron/services/marketSuspensionPolicy.ts`（新增有效缺失首日纯函数与分类字段）
- 修改：`electron/services/marketRepository.ts`（`MarketIncrementalSummary` 新增 `earliestGapStart`，汇总循环按有效缺失首日取最小值；`gapStartByTaskKey` 保持 `firstMissingDate`）
- 修改：`electron/services/marketDataSyncService.ts`（`getStatus` 直接使用 `earliestGapStart`；批量预取与单股请求显式传锚点）
- 修改：`electron/services/marketSyncPolicy.ts`（`SohuBatchTaskInput` 增加 `anchorDate`，批量分桶改用它）
- 修改：`shared/types/index.ts`（`MarketSyncStatus.earliestMissingDate` 注释）
- 修改：`tests/unit/marketSuspensionPolicy.test.ts`、`tests/unit/marketSync.test.ts`、`tests/unit/marketDataSyncPolling.test.ts`，补充复牌日与长期停牌复牌场景
- 不修改：日线数据源、K 线存储与复权因子算法、任务重置与批量预取的分批策略、停复牌采集链路、业务库 `stockanalyzer.db`
