## Why

行情库现在同时存在两套日线维护链路：

1. 旧链路：行情库管理页（`src/views/MarketDataView.vue`）经 `market:sync:*` 驱动 `sync_state` 任务表，由 `marketDataSyncService` 的调度器执行全量回填、增量补跑、刷新证券池与失败重试。
2. 新链路：K 线查看页的「行情更新」tab 通过 `market:kline:update` 直接按区间更新，名录/行业/日历/停复牌也各有直连通道（`market:securities:refresh`、`market:calendar:refresh`、`market:suspension:refresh`）。

两套链路并存带来实际问题：

- 职责重叠：名录、行业、日历、停牌的直连通道已经覆盖旧链路里的同名能力，旧链路里的任务版本成为重复实现。
- 维护成本高：`sync_state` 的任务生成、调度池、退避重试、断点续跑、停牌断点修复、自愈、状态聚合与待补明细合计约 1000 行仓储与调度代码，只服务旧页面。
- 隐式副作用：`createMarketSyncService()` 的构造期会无条件执行断点修复与停滞自愈，任何调用（包括 K 线区间更新）都会写 `sync_state` 并读取 `sync_control_state`，使直连路径被动依赖任务体系。
- 产品已明确选择：彻底下线任务调度体系，K 线区间更新成为唯一的日线补录入口。

## What Changes

### 移除

- 删除行情库管理页 `src/views/MarketDataView.vue`、侧边栏「行情库」入口、`ViewId = 'market-data'` 路由。
- 删除 6 条 IPC 通道：`market:sync:status`、`market:sync:pending-tasks`、`market:sync:start`、`market:sync:refresh-universe`、`market:sync:incremental`、`market:sync:retry-failed`，含 `SCHEMAS` 条目、preload 暴露与 `MarketDataAPI` 方法。
- 删除 `marketDataSyncService` 的调度内核：任务生成（`bootstrapFullBackfill`、`ensureDailyTasksForAllSecurities`）、调度主循环与工作池领取（`runScheduler`、`claimNextTask`）、失败退避（`handleFailure`、`markTaskRetry`）、断点续跑（`collectBarsWithResume`、`prefetchIncrementalBars`、`recordResumeGaps`）、停牌断点修复（`repairSuspensionAdvancedBreakpoints`）、停滞自愈（`healStalledDailyTasks`）、待补汇总（`getIncrementalSummary`、`summarizeIncrementalTasks`）、状态查询（`getStatus`、`getPendingTasks`）、控制方法（`start`、`incremental`、`refreshUniverse`、`retryFailed`）、进程恢复（`recover`）。
- 删除 `marketRepository` 中全部 `sync_state` 读写函数及其类型。
- 新增迁移 `sql/market-migrations/004_drop_sync_state.sql`：删除 `sync_state` 表与索引，并清理 `meta` 中 `sync_control_state`、`sync_mode`、`sync_started_at`、`last_full_backfill_at`、`last_incremental_at`、`last_universe_refresh_at`、`backfill_start_date`、`sync_concurrency`、`sync_rps` 键。
- 删除启动时 `recoverInterruptedMarketSync()` 与退出时 `stopMarketDataSync()` 钩子。
- 删除 `exportMarketSnapshot`（唯一调用方是调度结束回调）及其中 `syncState` 字段。
- 删除前端 `useMarketDataSync`、`useMarketIndustrySync`（行业进度轮询面板随页面消失；行业补齐仍由名录直连完成）、`marketSyncActions` 及其单测。
- 删除 `marketDataSyncService` 的构造期副作用：`repairSuspensionAdvancedBreakpoints()` 与 `healStalledDailyTasks()`。

### 保留（不变）

- `market:kline:update` 全市场/单只、在市/退市的指定区间直接更新，及其批量预取、限速、因子推导、周/月重建、质量异常记录。
- `market:securities:refresh` 名录直连刷新与无状态行业补齐。
- `market:calendar:refresh` 交易日历直接更新。
- `market:suspension:status` / `market:suspension:refresh` 停复牌查询与刷新。
- `security_industry_sync_state`（行业同步的独立状态表，与 `sync_state` 无关）。
- `market:industry:sync` 行业同步通道及其进度事件。

### 补偿

- 已取消（用户决定不需要）：K 线「行情更新」tab 的全历史快捷预设与全市场历史更新说明文案；首次全历史由用户手工填写起始日，默认区间仍为当天。
- 失败清单取消条数上限：`MarketKlineUpdateResult.failed` 返回本次全部失败证券，不再只保留 20 条样例；前端失败列表改为可滚动的完整清单。

## Capabilities

### Removed Capabilities

- `market-data-sync`：`sync_state` 任务生成、调度、重试、断点续跑、状态聚合与待补明细整体移除。
- `market-data-management-ui`：行情库管理页面整体移除。

### Modified Capabilities

- `market-kline-update`：成为全市场日线补录（含首次全历史建库与日常补齐）的唯一入口；互斥条件改为仅进程内单飞。
- `market-data-storage`：复权因子整只替换的触发点由「全量回填/增量区间」改为「区间更新」。
- `trading-calendar-maintenance`：移除对任务表与调度器的引用，日历只由手动通道维护。
- `securities-directory-ui`：导航位置、更新按钮与停复牌弹窗文案去掉已下线的同步通道与任务表引用。
- `security-industry-data`：移除「刷新证券池后自动补齐行业」的旧入口，由「更新股票列表」统一承担。

## Impact

- 后端：`electron/services/marketDataSyncService.ts`（约减 1000 行）、`electron/services/marketRepository.ts`（任务区段）、`electron/services/marketSyncPolicy.ts`（任务专用原语）、`electron/marketDatabase.ts`（快照）、`electron/index.ts`（IPC 与生命周期钩子）、`electron/ipcValidation.ts`。
- 类型与桥接：`shared/types/index.ts`（`MarketSyncStatus`、`MarketSyncState`、`MarketSyncMode`、`MarketFailedTask`、`MarketPendingTaskItem`、`MarketDataKind`）、`preload/index.ts`。
- 渲染层：`src/views/MarketDataView.vue`（删除）、`src/components/SideNav.vue`、`src/composables/useNavigation.ts`、`src/App.vue`、`src/composables/useMarketDataSync.ts`（删除）、`src/composables/useMarketIndustrySync.ts`（删除）、`src/utils/marketSyncActions.ts`（删除）、`src/components/MarketKlineUpdatePanel.vue`（全历史预设与文案）、`src/views/SecuritiesDirectoryView.vue`（空状态引导）。
- 数据库：`sync_state` 表与两个索引删除；`meta` 同步控制键清理。
- 测试：删除 `marketSync.test.ts` 的任务调度部分、`marketGapResume.test.ts`、`marketSyncActions.test.ts`、`marketDataSyncPolling.test.ts`；改写 `marketSuspensionSync.test.ts`、`marketSuspensionService.test.ts`、`marketDatabase.test.ts`、`ipcChannelContracts.test.ts`、`ipcValidation.test.ts`。
- 行为取舍：失去断点续跑、失败重试队列与缺口可观测性；全市场历史更新中断后需重跑同一区间（已写入数据不会丢失，重复写入幂等）。
