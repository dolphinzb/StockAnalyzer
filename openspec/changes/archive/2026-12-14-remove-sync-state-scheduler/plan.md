# 计划：彻底下线 sync_state 任务调度体系

## 1. 背景与目标

- 关联 proposal：`remove-sync-state-scheduler/proposal.md`
- 问题：行情库管理页与 K 线区间更新两条链路并存；任务体系带来重复实现、隐式副作用与约 1000 行无人复用的调度代码。
- 成功标准：`sync_state` 表、任务型 IPC、调度内核、行情库页面全部消失；K 线区间更新、名录/行业/日历/停复牌直连能力零回退。
- 不在范围内：给区间更新增加取消能力、改动行业同步体系、改动行情存储结构。

## 2. 现状与约束

- 任务表：`sql/market-migrations/001_init.sql` 的 `sync_state`（PK `task_key`，CHECK `data_kind`），两个索引。
- 调度内核：`electron/services/marketDataSyncService.ts` 中的任务生成、`runScheduler`、`collectBarsWithResume`、`handleFailure`、`getStatus` 等。
- 任务仓储：`electron/services/marketRepository.ts` 1430-2060 区段。
- 任务 API：`electron/index.ts` 1066-1135 六条通道、`preload/index.ts` 310-316、`shared/types/index.ts` 1049-1170。
- 唯一消费页面：`src/views/MarketDataView.vue` + `src/composables/useMarketDataSync.ts` + `src/utils/marketSyncActions.ts`。
- 约束：迁移文件禁止自带事务；`001_init.sql` 不可修改；行业同步的 `security_industry_sync_state` 与 `sync_state` 无关。

## 3. 模块设计

### 3.1 数据层

新增 `sql/market-migrations/004_drop_sync_state.sql`，删除两个索引、`sync_state` 表与 `meta` 同步键。`marketDatabase.ts` 删除 `exportMarketSnapshot` 与 `syncState` 查询。

### 3.2 仓储层

`marketRepository.ts` 删除 24 个任务函数与 8 个任务类型（`MarketTaskStatus`、`MarketTaskRow`、`MarketTaskCounts`、`MarketIncrementalSummary`、`SummarizeIncrementalOptions`、`MarketFailedTaskRow`、`AdvancedBreakpointTask`、`toTaskRow`）。保留日线、因子、派生、质量异常、名录、日历、停牌事件全部函数。

### 3.3 调度层

`marketDataSyncService.ts` 按 D3 顺序删除调度内核与构造期副作用，`MarketSyncService` 接口收敛为 5 个直连方法 + 停复牌查询。`marketSyncPolicy.ts` 删除任务键/种类/退避常量，保留限速、并发池与日期原语。`marketSuspensionPolicy.ts` 删除缺口分类类型与函数。

### 3.4 IPC 与桥接

`electron/index.ts` 删除六条 `market:sync:*` 注册、`emptyMarketSyncStatus`、`syncIndustryAfterUniverseRefresh`、启动 `recoverInterruptedMarketSync()` 与退出 `stopMarketDataSync()`；`market:kline:update` 删除 `isRunning()` 守卫。`ipcValidation.ts` 删除六个 schema。`preload/index.ts` 删除六个方法。`shared/types/index.ts` 按 D8 收敛。

### 3.5 渲染层

删除 `MarketDataView.vue`、`useMarketDataSync.ts`、`useMarketIndustrySync.ts`、`marketSyncActions.ts`；`App.vue`、`SideNav.vue`、`useNavigation.ts` 移除 `market-data`；`MarketKlineUpdatePanel.vue` 保持现有日期输入（不增加全历史快捷预设与说明文案，用户决定取消）；`SecuritiesDirectoryView.vue` 改写空状态引导。

## 4. 数据设计

- `sync_state`：删除。
- `meta`：删除 `sync_control_state`、`sync_mode`、`sync_started_at`、`last_full_backfill_at`、`last_incremental_at`、`last_universe_refresh_at`、`backfill_start_date`、`sync_concurrency`、`sync_rps`。
- 保留：`securities`、`trading_calendar`、`kline_daily_raw`、`kline_weekly_raw`、`kline_monthly_raw`、`adjust_factors`、`data_quality_issues`、`suspension_events`、`security_industry_sync_state`。

## 5. 关键流程

1. 首次建库：股票列表页「更新交易日历」→「更新股票列表」→ K 线「行情更新」选全市场，手工把起始日设为 `1990-01-01`、截止日设为当天 → 执行到结束。
2. 日常补齐：K 线「行情更新」选全市场 + 最近区间 → 执行；失败证券见结果列表，重跑覆盖。
3. 单只补录：K 线页搜索证券 → 单只更新指定区间。
4. 退市补录：全市场 + 退市范围 + 指定区间。
5. 名录/日历/停牌：各自页面按钮直连，互不影响，也不写任何任务表。

## 6. 风险与取舍

- 全市场全历史更新不可中断，中断后需重跑；已写入数据保留。
- 无失败重试队列，失败证券需人工重跑。
- 无缺口可观测性，请求量随所选区间线性增长。
- 004 迁移不可逆；旧版本回退不再支持。

## 7. 与 OpenSpec 工件的对应关系

- proposal 的「移除/保留/补偿」对应 3.1-3.5 与 5。
- design D1-D9 对应 3.1-3.5 与 6。
- `market-kline-update` delta（新增唯一入口 + 互斥改写）对应 3.3、3.4、3.5。
- `market-data-sync`、`market-data-management-ui` 的全量 REMOVED 对应 3.2、3.3、3.5。
- 其余 delta（storage、calendar、directory-ui、industry）对应 3.1-3.4 的文案同步。
