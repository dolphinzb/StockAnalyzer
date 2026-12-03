## 1. 有效缺失首日纯函数

- [x] 1.1 在 `electron/services/marketSuspensionPolicy.ts` 新增 `firstUncoveredTradingDay(calendar, intervals, from, to)`：二分定位起始交易日，用区间游标跳过已确认停牌覆盖的交易日，返回首个未覆盖交易日；全部覆盖返回 `null`
- [x] 1.2 为 `ClassifiedIncrementalTask` 增加 `effectiveFirstMissingDate: string | null`，并补充字段注释区分「断点起点」与「展示用有效缺失首日」
- [x] 1.3 在 `classifyIncrementalTasks` 中填充该字段：无断点/已追平/停牌覆盖返回 `null`；真实缺口取函数结果，异常兜底为 `firstMissingDate`；停复牌数据非 `ok` 时直接等于 `firstMissingDate`
- [x] 1.4 在 `tests/unit/marketSuspensionPolicy.test.ts` 覆盖：复牌日等于最新交易日、长期停牌后复牌、两段停牌之间的未覆盖日、全部覆盖、停复牌数据非 `ok` 退化

## 2. 汇总与状态口径

- [x] 2.1 `MarketIncrementalSummary` 用 `earliestGapStart: string | null` 替换 `earliestLastSuccess`，新增 `anchorByTaskKey: Record<string, string>`（仅真实缺口任务）
- [x] 2.2 修改 `summarizeIncrementalTasks`：按 `effectiveFirstMissingDate` 取最小值写入 `earliestGapStart`；`gapStartByTaskKey` 仍存 `firstMissingDate`；同步填充 `anchorByTaskKey`
- [x] 2.3 修改 `MarketSyncService.getStatus`：`earliestMissingDate` 直接取 `summary.earliestGapStart`，删除 `nextTradingDay(earliestLastSuccess)` 分支
- [x] 2.4 更新 `shared/types/index.ts` 中 `MarketSyncStatus.earliestMissingDate` 注释，说明跳过停牌覆盖交易日

## 3. 请求锚点显式化

- [x] 3.1 `SohuBatchTaskInput` 增加 `anchorDate: string`；`buildSohuBatchPlans` 以 `anchorDate` 作为 `requestStartDate` 分桶，缺失或晚于 `firstMissingDate` 时回退 `previousTradingDay(firstMissingDate)`
- [x] 3.2 `prefetchIncrementalBars` 从 `summary.anchorByTaskKey` 取锚点组装批量任务
- [x] 3.3 `runTask` 的增量请求下界改为 `task.lastSuccessDate`，该日期不在日历时回退 `previousTradingDay(startDate)`
- [x] 3.4 在批量预取相关单测中覆盖：锚点分桶、锚点缺失回退、停牌导致的锚点与 `firstMissingDate` 不同

## 4. 回归验证

- [x] 4.1 更新 `tests/unit/marketSuspensionService.test.ts` 对 `earliestGapStart` 的断言
- [x] 4.2 在 `tests/unit/marketSync.test.ts` 增加 000698 式场景断言：`earliestGapStart = 2026-12-03`、`firstMissingDate` 仍为 `2026-12-02`
- [x] 4.3 运行 `npm run typecheck` 与相关单测，确认无类型错误与回归
- [x] 4.4 用真实库只读查询核对页面值：000698 的 `earliestMissingDate` 从 `2026-12-02` 变为 `2026-12-03`，待补任务数不变
- [x] 4.5 运行 `openspec validate fix-earliest-missing-date-effective --strict` 并通过
