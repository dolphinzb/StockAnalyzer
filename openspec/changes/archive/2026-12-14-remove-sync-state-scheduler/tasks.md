## 1. 数据层

- [x] 1.1 新增 `sql/market-migrations/004_drop_sync_state.sql`：`DROP INDEX IF EXISTS idx_sync_state_due / idx_sync_state_stock`、`DROP TABLE IF EXISTS sync_state`、`DELETE FROM meta` 清理 9 个同步控制键；文件内不写 `BEGIN/COMMIT`
- [x] 1.2 `electron/marketDatabase.ts` 删除 `exportMarketSnapshot`、`syncState` 查询与相关注释
- [x] 1.3 确认 `001_init.sql`、`002_suspension_events.sql`、`003_add_security_industry.sql` 保持原样（不得修改已发布基线）

## 2. 调度内核剥离

- [x] 2.1 `marketDataSyncService.ts` 删除状态与汇总：`getStatus`、`getPendingTasks`、`getIncrementalSummary`、`summaryCache`、`emptyMarketSyncStatus`（若在 index.ts 则同步删）
- [x] 2.2 删除控制入口：`start`、`incremental`、`refreshUniverse`、`retryFailed`、`recover`、`stop`、`isRunning`
- [x] 2.3 删除调度循环：`runScheduler`、`startScheduler`、`executeTask`、`finish`、`handleFailure`、`scheduleRetry` 与 `runWorkerPool` 领取调用
- [x] 2.4 删除任务执行体：`runMarketTask`、`runDailyTask`、`collectBarsWithResume`、`prefetchIncrementalBars`、`recordResumeGaps`、`computeIncrementalTaskKeys`
- [x] 2.5 删除构造期副作用：`repairSuspensionAdvancedBreakpoints`、`healStalledDailyTasks`、`clearCoveredPendingTasks`、`suspensionCoversGap`、`getSuspensionIntervals` 的任务分类用法
- [x] 2.6 删除任务生成：`bootstrapFullBackfill`、`ensureDailyTasksForAllSecurities`、`MARKET_LEVEL_KINDS` / `UNIVERSE_TASK_KINDS` 相关逻辑
- [x] 2.7 删除 `MarketSyncService` 接口中的调度方法与 `META_CONTROL_STATE` / `META_SYNC_MODE` / `META_SYNC_STARTED_AT` / `META_LAST_*` / `META_BACKFILL_START` / `META_CONCURRENCY` / `META_RPS` 常量
- [x] 2.8 保留并确认直连方法编译通过：`updateKlineRange`、`refreshSecuritiesDirect`、`refreshCalendar`、`getSuspensionStatus`、`refreshSuspensions`
- [x] 2.9 确认 `createMarketSyncService()` 不再读写 `sync_state` 或 `meta.sync_*`（用 grep 校验）

## 3. 仓储与策略清理

- [x] 3.1 `marketRepository.ts` 删除 24 个 `sync_state` 函数：`getSyncStateRevision`、`insertPendingTasks`、`getTask`、`claimNextTask`、`markTaskSuccess`、`markTaskRetry`、`resetInterruptedTasks`、`resetFailedTasks`、`resetTasksForStocks`、`setTasksPending`、`markPendingDailyTasksSuccessExcept`、`summarizeIncrementalTasks`、`countTasks`、`countDailyTasks`、`countUnfinishedDailyTasks`、`nextScheduledRetryAt`、`listFailedTasks`、`lastFailedError`、`listStalledRawDailyTasks`、`listAdvancedBreakpointTasks`、`repairTaskBreakpoint`、`listDailyTasks`、`marketLevelTasks`
- [x] 3.2 `marketRepository.ts` 删除任务类型：`MarketTaskStatus`、`MarketTaskRow`、`MarketTaskCounts`、`MarketIncrementalSummary`、`SummarizeIncrementalOptions`、`MarketFailedTaskRow`、`AdvancedBreakpointTask`、`toTaskRow`
- [x] 3.3 `marketSyncPolicy.ts` 删除任务专用符号：`MARKET_TASK_CODE`、`MARKET_LEVEL_KINDS`、`DAILY_KINDS`、`DATA_KIND_LABELS`、`buildTaskKey`、`computeBackoffDelay`、`computeNextRetryAt`、`parseRetryAfter`、`BACKFILL_START_DATE`（如需保留预设常量则移到前端）
- [x] 3.4 `marketSyncPolicy.ts` 保留行业同步与区间更新复用符号：`runWorkerPool`、`clampConcurrency`、`MAX_AUTO_RETRIES`、`createPacedRateLimiter`、`createJitteredRateLimiter`、`clampRequestsPerSecond`、`intervalMsForRps`、`latestTradingDay`、`localTodayIso`、`nextTradingDay`、`previousTradingDay`、`isoToYmd`、`ymdToIso`、`buildSohuBatchPlans`
- [x] 3.5 `marketSuspensionPolicy.ts` 删除 `IncrementalTaskLike`、`ClassifiedIncrementalTask`、`classifyIncrementalTasks` 及 `MarketDataKind` import，保留区间合并与 `isTailCovered`

## 4. IPC、preload 与类型

- [x] 4.1 `electron/index.ts` 删除六条通道注册：`market:sync:status`、`market:sync:pending-tasks`、`market:sync:start`、`market:sync:refresh-universe`、`market:sync:incremental`、`market:sync:retry-failed`
- [x] 4.2 `electron/index.ts` 删除 `syncIndustryAfterUniverseRefresh` 与 `market:sync:refresh-universe` 内的行业补齐调用
- [x] 4.3 `electron/index.ts` 删除启动钩子 `recoverInterruptedMarketSync()` 与 `before-quit` 中的 `stopMarketDataSync()`
- [x] 4.4 `electron/index.ts` 的 `market:kline:update` 删除 `getMarketSyncService().isRunning()` 守卫，只保留 `klineUpdating` 单飞
- [x] 4.5 `electron/ipcValidation.ts` 删除 `marketSyncStatus`、`marketSyncPendingTasks`、`marketSyncStart`、`marketSyncRefreshUniverse`、`marketSyncIncremental`、`marketSyncRetryFailed` 六个 schema
- [x] 4.6 `preload/index.ts` 删除六个 `marketDataAPI` 方法与对应 `ipcRenderer.invoke`
- [x] 4.7 `shared/types/index.ts` 删除 `MarketSyncState`、`MarketSyncMode`、`MarketDataKind`、`MarketFailedTask`、`MarketSyncStatus`、`MarketPendingTaskItem`；保留 `MarketSyncControlResult` 并确认 `refreshSuspensions` 与行业同步仍引用
- [x] 4.8 `shared/types/index.ts` 的 `MarketDataAPI` 删除 `getStatus`、`getPendingTasks`、`startFullBackfill`、`refreshUniverse`、`runIncremental`、`retryFailed`

## 5. 渲染层删除

- [x] 5.1 删除 `src/views/MarketDataView.vue`
- [x] 5.2 删除 `src/composables/useMarketDataSync.ts`、`src/composables/useMarketIndustrySync.ts`、`src/utils/marketSyncActions.ts`
- [x] 5.3 `src/App.vue` 删除 `MarketDataView` 导入与 `'market-data'` 路由
- [x] 5.4 `src/components/SideNav.vue` 删除「行情库」导航项；`src/composables/useNavigation.ts` 从 `ViewId` 删除 `'market-data'`
- [x] 5.5 `src/views/PatternScanView.vue`、`src/components/KlineChartDialog.vue` 等文案中的「行情数据页」改为「K线查看 → 行情更新」

## 6. 补偿入口

- [x] 6.1 已取消：不新增「全部历史（1990-01-01 起）」快捷按钮（用户决定不需要；首次全历史由用户手工填写起始日）
- [x] 6.2 已取消：不新增全市场历史更新的说明文案（用户决定不需要）
- [x] 6.3 `src/views/SecuritiesDirectoryView.vue` 空状态文案改为引导「更新股票列表」与「K线查看 → 行情更新」，删除 `goToMarketData` 与「前往行情库」按钮
- [x] 6.4 `electron/services/marketDataSyncService.ts` 删除 `if (failures.length < 20)` 截断，所有失败证券无条件写入 `failed`
- [x] 6.5 `shared/types/index.ts` 的 `MarketKlineUpdateResult.failed` 注释改为「本次全部失败证券，不截断」，并确认 `failedCount === failed.length`
- [x] 6.6 `src/components/MarketKlineUpdatePanel.vue` 失败列表改为固定最大高度 + 滚动，标题显示失败总数，全部条目可查看

## 7. 测试

- [x] 7.1 删除 `tests/unit/marketGapResume.test.ts`、`tests/unit/marketSyncActions.test.ts`、`tests/unit/marketDataSyncPolling.test.ts`
- [x] 7.2 `tests/unit/marketSync.test.ts` 删除任务调度、增量补跑、待补明细、刷新证券池 describe；保留用例迁入 `securitiesRefresh.test.ts` / `marketUniverse.test.ts` / `tradingCalendarCache.test.ts`
- [x] 7.3 `tests/unit/marketSuspensionSync.test.ts` 删除「不修改任务状态」断言与 `sync_state` 造数
- [x] 7.4 `tests/unit/marketSuspensionService.test.ts` 改用停牌事件造数，不依赖 `sync_state`
- [x] 7.5 `tests/unit/marketDatabase.test.ts` 删除 `sync_state` 表断言与 `exportMarketSnapshot` 快照断言
- [x] 7.6 `tests/unit/ipcChannelContracts.test.ts`、`tests/unit/ipcValidation.test.ts` 删除 `market:sync:*` 与 `marketSync*` 条目
- [x] 7.7 新增迁移测试：执行 004 后 `sync_state` 不存在、`meta` 同步键被清理、其它表与数据不受影响
- [x] 7.8 新增/保留 `marketKlineUpdate.test.ts`：区间更新在无调度器环境下正常执行，失败只记结果不排队
- [x] 7.9 新增用例：全市场 100 只失败时 `failed.length === 100` 且 `failedCount === 100`；单只失败时 `failed.length === 1`

## 8. 校验

- [x] 8.1 全仓 grep `sync_state`、`market:sync`、`MarketSyncStatus`、`isRunning()`、`useMarketDataSync` 确认无残留（除迁移文件与历史归档）
- [x] 8.2 运行 `npm test`
- [x] 8.3 运行 `npm run typecheck`
- [x] 8.4 运行 `npx openspec validate remove-sync-state-scheduler --json`，汇报状态，不执行归档
