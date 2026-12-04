## 1. 调度入口统一清理（D1）

- [x] 1.1 在 `electron/services/marketDataSyncService.ts` 新增 `clearCoveredPendingTasks(): number`：取 `getLatestTradeDate()`，为空或停复牌数据状态不是 `ok` 时返回 0；否则用 `getIncrementalSummary(latest)` 的 `realGapTaskKeys` 调用 `markPendingDailyTasksSuccessExcept(db, realGapTaskKeys, nowSec())`，返回清理数量
- [x] 1.2 在 `start()`（`sync_mode = incremental` 续跑分支）、`incremental()`、`refreshUniverse()`、`retryFailed()` 的 `startScheduler()` 之前调用该函数，命中时记录「调度前清理非真实缺口 pending：N 个（含停牌覆盖）（停牌覆盖 M 个）」日志
- [x] 1.3 确认 `incremental()` 原有清理逻辑合并后行为不变（不再重复调用两次）
- [x] 1.4 单测：遗留 pending 的 `suspension_covered` 任务在「中断增量续跑」入口被置为 `success`、`last_success_date` 不变、不产生任何行情请求
- [x] 1.5 单测：`suspensionDataState` 为 `stale` 时不清理任何 pending 任务

## 2. 断点停滞自愈过滤（D2）

- [x] 2.1 `healStalledDailyTasks()` 在得到 `stalled` 列表后，按停牌覆盖分类剔除 `suspensionCoveredTaskKeys` 对应的证券；`suspensionDataState !== 'ok'` 时不过滤（分类结果天然为空）
- [x] 2.2 日志区分「自愈重置 N 只」与「停牌覆盖跳过 M 只」
- [x] 2.3 单测：002717 式场景（`last_success_date = 2017-01-03`、停牌 `[2017-01-04, open)`、落后 > 30 个交易日）在服务创建后仍为 `success`
- [x] 2.4 单测：停复牌数据不可用时同一场景仍被重置为 `pending`

## 3. 缺口续拉断点守卫（D3）

- [x] 3.1 在 `marketDataSyncService.ts` 新增 `suspensionCoversGap(stockCode, lastSuccessDate, endDate): boolean`：`dataState !== 'ok'` 或 `lastSuccessDate` 为空时返回 false；用 `nextTradingDay` 求缺失首日，再用 `buildSuspensionIntervals` + `isTailCovered` 判定，区间按证券在单次 run 内缓存（`getSuspensionIntervals`）
- [x] 3.2 `runDailyTask` 的 `bars.length === 0` 出口：命中守卫时返回 `task.lastSuccessDate` 并记录「区间内无 bar 且被停牌覆盖，保留断点」日志，未命中保持返回 `endDate`
- [x] 3.3 `runDailyTask` 的 `resumed.noMoreData` 出口：命中守卫时返回 `task.lastSuccessDate`，日志与「探针确认无更多数据」区分
- [x] 3.4 单测：停牌覆盖 + `noMoreData` 保留断点；非停牌覆盖仍推进到 `endDate`；`stale` 状态仍推进
- [x] 3.5 单测：全量模式（`startDate = 19900101`）下停牌覆盖任务同样保留断点，不因起点早于停牌首日而误判

## 4. 缺口记录豁免（D4）

- [x] 4.1 `recordResumeGaps()` 增加停牌区间入参：`dataState === 'ok'` 时跳过被已确认停牌区间覆盖的交易日，不写入 `gap`；`collectRawIssues()` 的 `detectGap` 同样剔除停牌日
- [x] 4.2 保持 `GAP_ISSUE_LIMIT` 语义不变，非停牌日的缺口仍按原顺序截断
- [x] 4.3 单测：停牌区间内的交易日不产生 `gap` 记录；非停牌缺口仍正常记录

## 5. 误推进断点自动修复（D5）

- [x] 5.1 `marketRepository.ts` 新增 `listAdvancedBreakpointTasks(db)`：查询在市 `raw_daily` 任务中 `last_success_date` 晚于该证券 `MAX(kline_daily_raw.trade_date)` 的记录，返回 `taskKey / stockCode / lastSuccessDate / lastBarDate`
- [x] 5.2 `marketRepository.ts` 新增 `repairTaskBreakpoint(db, taskKey, lastSuccessDate, now)`：只更新 `sync_state.last_success_date` 与 `updated_at`，SQL 限定 `last_success_date > ?` 保证只往回修
- [x] 5.3 `marketDataSyncService.ts` 新增 `repairSuspensionAdvancedBreakpoints(): number`：停复牌数据状态不是 `ok` 时返回 0；对每个候选按 `isTailCovered(intervals, nextTradingDay(lastBarDate), lastSuccessDate)` 二次确认后修复；记录修复条数与 `002717 2026-12-04 → 2026-10-12` 形式的明细日志
- [x] 5.4 在服务创建时于 `healStalledDailyTasks()` **之前**调用该修复
- [x] 5.5 单测：002717 式数据（`last_success_date = 2026-11-24`、最后一根日线 `2017-01-03`、停牌 `[2017-01-04, open)`）被修复为 `2017-01-03`
- [x] 5.6 单测：无停牌覆盖时不修复；`stale` 状态不修复；重复执行不产生二次修改；修复不改动 `data_quality_issues`

## 6. 回归与验证

- [x] 6.1 运行 `tests/unit/marketSuspensionPolicy.test.ts`、`tests/unit/marketSync.test.ts`、`tests/unit/marketSuspensionSync.test.ts`、`tests/unit/marketGapResume.test.ts`、全量 `vitest run`（552 通过）与 `npm run typecheck`（无输出即通过），确认无回归
- [x] 6.2 只读核对真实库：002717 修复为 `2026-10-12`、688496 修复为 `2026-09-10`，两者重新出现在停牌覆盖任务统计中；启动后不被重置为 `pending`；「刷新证券池」不产生这两只的任务尝试（应用启动日志出现两条修复记录；只读核对确认 4 只股票均被判为 `suspension_covered`、pending 日线任务为 0、历史 gap 记录未删）
- [x] 6.3 运行 `openspec validate unify-suspension-cover-on-all-sync-paths --strict` 通过
