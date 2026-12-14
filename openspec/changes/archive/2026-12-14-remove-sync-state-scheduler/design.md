## Context

`marketDataSyncService` 是一个约 3000 行的单例，同时承载两类职责：

- **调度类**：`sync_state` 任务生成（证券 × 原始日线）、工作池调度、退避重试、断点续跑、停牌断点修复、停滞自愈、状态聚合、待补明细。
- **直连类**：`updateKlineRange`（区间更新）、`refreshSecuritiesDirect`（名录直连）、`refreshCalendar`（日历直连）、`refreshSuspensions`（停复牌直连）。

两类职责共享同一份限速器、HTTP 客户端、日历缓存、因子推导与写入实现。任务体系通过 `sync_state` 与 `meta.sync_control_state` 持久化，并在服务构造期执行断点修复与自愈，导致直连路径也被动依赖任务表。

渲染层只有行情库管理页使用调度类接口；其余页面（K 线查看、股票列表）只使用直连类接口。

## Goals / Non-Goals

**Goals:**

- 彻底移除 `sync_state` 任务调度体系：任务表、调度器、任务型 IPC、状态类型、后台生命周期钩子与相关 UI。
- K 线区间更新成为日线补录的唯一入口，覆盖首次全历史建库、日常补齐、退市证券补录。
- 直连能力（区间更新、名录、行业、日历、停复牌）零行为回退，且不再触碰任务表。
- 删除后不留死代码：无调用方的仓储函数、策略原语、类型、测试一并清理。

**Non-Goals:**

- 不改变 K 线区间更新的数据源（搜狐 `hisHq`）、批量预取、因子推导与质量异常口径。
- 不给区间更新增加取消/暂停能力（现行 spec 已明确不提供）。
- 不改动行业同步体系（`security_industry_sync_state`、`market:industry:sync`）。
- 不改动 `data_quality_issues`、`adjust_factors`、日线/周月线存储结构。
- 不在应用启动时自动补数据。

## Decisions

### D1：下线边界以「任务表」为判据

删除判据只有一个：该代码是否读写 `sync_state` 或 `meta` 中的同步控制键。

- 读写的：任务仓储函数、调度内核、状态聚合、待补明细、任务型 IPC、`MarketSyncStatus` 等类型、行情库页面、`useMarketDataSync`、`marketSyncActions`。
- 不读写的：`updateKlineRange` 及其内部实现（`updateSingleRange`、`buildRangePrefetchPlans`、`fetchRangeBatch`、`refreshRangeFactors`、`recordIssues`）、名录/日历/停复牌直连、存储层函数，全部保留。

例外处理：`getIncrementalSummary` 与 `summaryCache` 只为缺口汇总存在，随任务体系删除；`suspensionCoversGap`、`classifyIncrementalTasks`（`marketSuspensionPolicy` 的 `IncrementalTaskLike` / `ClassifiedIncrementalTask`）只为缺口分类存在，一并删除。

### D2：`sync_state` 表用版本化迁移删除

新增 `sql/market-migrations/004_drop_sync_state.sql`：

```sql
DROP INDEX IF EXISTS idx_sync_state_due;
DROP INDEX IF EXISTS idx_sync_state_stock;
DROP TABLE IF EXISTS sync_state;
DELETE FROM meta WHERE key IN (
  'sync_control_state', 'sync_mode', 'sync_started_at',
  'last_full_backfill_at', 'last_incremental_at', 'last_universe_refresh_at',
  'backfill_start_date', 'sync_concurrency', 'sync_rps'
);
```

- 迁移文件内不写 `BEGIN/COMMIT`，由执行器统一包事务（与 002 一致）。
- `001_init.sql` 保持历史原样（已发布版本的基线不可改），删除只通过 004 表达。
- 存量库升级后 `sync_state` 消失；未升级的库仍可用旧版本应用打开（向后兼容不承诺）。

### D3：调度内核按依赖倒序剥离

`marketDataSyncService` 内部按以下顺序删除，避免中途出现悬空引用：

1. 状态与汇总：`getStatus`、`getPendingTasks`、`getIncrementalSummary`、`summaryCache`、`MarketSyncStatus` 组装。
2. 控制入口：`start`、`incremental`、`refreshUniverse`、`retryFailed`、`recover`、`stop`、`isRunning`。
3. 调度循环：`runScheduler`、`startScheduler`、`executeTask`、`finish`、`handleFailure`、`claimNextTask` 调用链。
4. 任务执行体：`runMarketTask`、`runDailyTask`、`collectBarsWithResume`、`prefetchIncrementalBars`、`recordResumeGaps`。
5. 构造期副作用：`repairSuspensionAdvancedBreakpoints`、`healStalledDailyTasks`、`clearCoveredPendingTasks`、`suspensionCoversGap`。
6. 策略常量与类型：`MARKET_LEVEL_KINDS`、`DAILY_KINDS`、`buildTaskKey`、`computeBackoffDelay`、`computeNextRetryAt`、`MAX_AUTO_RETRIES`、`parseRetryAfter`、`BACKFILL_START_DATE`（改由前端常量或面板预设承担）。

保留的 `singleton` 继续暴露直连方法：`updateKlineRange`、`refreshSecuritiesDirect`、`refreshCalendar`、`getSuspensionStatus`、`refreshSuspensions`。服务实例不再有调度状态，`isRunning()` 一并删除。

### D4：互斥条件收敛为进程内单飞

`market:kline:update` 现有两道守卫：`klineUpdating` 与 `getMarketSyncService().isRunning()`。调度器删除后只保留 `klineUpdating`：

- 重复点击 → 「K 线更新正在进行中」。
- 与停复牌刷新/名录刷新/日历刷新之间不需要互斥：它们只写不同表，且各自有单飞保护。

`market:kline-update` spec 的「更新与行情库任务机制互斥」改写为「更新请求的并发互斥」。

### D5：唯一补录入口的 UX 补偿

删除行情库页后，首次建库没有显式入口。处理方式：

- 不增加「全部历史（1990-01-01 起）」快捷按钮与面板说明文案（用户决定取消）；`MarketKlineUpdatePanel` 保持现有日期输入框，首次全历史由用户手工填写起始日 `1990-01-01`。
- 默认区间保持不变（当天）。
- 股票列表页「行情库尚未同步」空状态文案改为引导到「更新股票列表」与「K线查看 → 行情更新」，不再指向已删除页面。

### D6：快照导出随调度一起删除

`exportMarketSnapshot` 的唯一生产调用方是调度结束回调（`finish`）。调度删除后该函数没有入口，整体删除：

- 删除 `marketDatabase.ts` 中的 `exportMarketSnapshot`、`syncState` 查询与相关注释。
- 删除 `tests/unit/marketDatabase.test.ts` 中的快照断言；`market-snapshots/` 目录不再生成新文件，存量文件不做清理。

### D7：行业同步独立保留

`security_industry_sync_state`、`market:industry:sync`、`marketIndustrySync` 等与 `sync_state` 无关，全部保留。`marketSyncPolicy` 中 `runWorkerPool`、`clampConcurrency`、`MAX_AUTO_RETRIES`、`computeBackoffDelay`、`createJitteredRateLimiter`、`createPacedRateLimiter`、`intervalMsForRps` 仍被行业同步复用，必须保留；只删除任务键、数据种类、批量计划之外的任务专用常量。

`marketSuspensionPolicy.ts` 删除 `IncrementalTaskLike`、`ClassifiedIncrementalTask` 与 `classifyIncrementalTasks`，保留 `buildSuspensionIntervals`、`isTailCovered` 等纯区间函数，并移除对 `MarketDataKind` 的 import。

### D8：类型与 API 的收敛

`shared/types/index.ts`：

- 删除 `MarketSyncState`、`MarketSyncMode`、`MarketFailedTask`、`MarketSyncStatus`、`MarketPendingTaskItem`。
- `MarketDataKind` 仅在任务体系中使用，删除；`marketSuspensionPolicy` 与 `marketSyncPolicy` 的引用随之删除。
- `MarketSyncControlResult` 被 `refreshSuspensions` 与行业同步使用，保留（改名会扩散到行业通道，收益不足）。
- `MarketDataAPI` 删除 `getStatus`、`getPendingTasks`、`startFullBackfill`、`refreshUniverse`、`runIncremental`、`retryFailed`。

`preload/index.ts` 同步删除 6 个方法与对应 `ipcRenderer.invoke` 调用。

### D9：测试策略

- 删除：`marketSync.test.ts` 中任务调度、增量补跑、待补明细、刷新证券池 describe 块；`marketGapResume.test.ts`；`marketSyncActions.test.ts`；`marketDataSyncPolling.test.ts`。
- 迁移保留：`marketSync.test.ts` 中直连名录、手动日历、日线转换、日历读取用例迁到 `securitiesRefresh.test.ts` / `marketUniverse.test.ts` / `tradingCalendarCache.test.ts` 的既有文件中，不新建重复 fixture。
- 改写：`marketSuspensionSync.test.ts` 删除「不修改任务状态」断言；`marketSuspensionService.test.ts` 改用停牌事件造数据；`marketDatabase.test.ts` 删除 `sync_state` 表与快照断言；`ipcChannelContracts.test.ts` / `ipcValidation.test.ts` 删除 `market:sync:*` 通道条目。
- 新增：迁移测试验证 004 执行后 `sync_state` 不存在、`meta` 同步键被清理；`market:kline:update` 在无调度器时仍能正常执行且不写任何任务表（表已不存在）。

### D10：失败清单全量返回，不设条数上限

下线任务体系后，区间更新的 `failed` 数组是唯一的失败线索，20 条样例无法支撑「挑出失败证券单独补录」的操作。因此：

- 删除 `marketDataSyncService.updateKlineRange` 中的 `if (failures.length < 20)` 截断，所有失败证券无条件写入 `failed`。
- `MarketKlineUpdateResult.failed` 的语义由「失败样例」改为「本次全部失败证券」；`failedCount` MUST 等于 `failed.length`。
- 体积评估：全市场约 5000-6000 只，单条记录约 80-150 字节，最坏 < 1MB，IPC 结构化克隆可接受；不需要分页或落库。
- 前端 `MarketKlineUpdatePanel` 的失败列表改为固定最大高度 + 滚动，保证全部条目可查看，不额外截断；列表上方显示失败总数。
- 不恢复持久化：失败仍只存在于本次结果，关闭页面即丢失。日志继续逐条 `log.warn`，便于事后从日志文件检索。

## Risks / Trade-offs

- **失去断点续跑**：全市场 1990 起更新是单次长任务，中断后需重跑同一区间。已写入数据保留且 UPSERT 幂等，代价是重复请求数据源。接受（用户已明确选择）。
- **失去失败重试队列**：单只失败只记入结果列表（全量返回，不自动重试）。用户需重跑区间；失败证券可完整查看并逐只补录。接受。
- **失败清单体积**：极端情况（数据源整体不可用）会返回 5000+ 条失败记录，界面渲染与 IPC 传输压力上升；用滚动列表与一次性渲染控制，不做分批。
- **失去缺口可观测性**：不再有「待补任务数 / 最早缺失日期 / 停牌覆盖任务数」。用户需自行选择区间补齐。接受。
- **请求量上升**：按缺口补数据只请求缺口，区间更新会重拉整个区间。用户可通过选择较窄区间降低成本。
- **迁移不可逆**：004 执行后 `sync_state` 无法恢复。行情数据本身不受影响，任务表只是调度状态。
- **旧版本回退**：升级后回退到旧版本，旧版本会因缺少 `sync_state` 表而报错。分发前需确认不要求跨版本回退。
