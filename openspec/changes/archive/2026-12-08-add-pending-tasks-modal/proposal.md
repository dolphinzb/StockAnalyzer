## Why

行情库页面只展示“真实待补任务数”这一个数字，用户无法知道具体是哪些股票或基金落后、各自最后一次成功日期是什么时候。定位问题时只能靠猜，或直接点击“增量更新”等待全量结果，缺少可核对的明细。

## What Changes

- 新增只读查询通道 `market:sync:pending-tasks`，返回全部真实待补任务明细，口径与 `MarketSyncStatus.incrementalTaskCount` 完全一致（只含真实缺口、排除停牌覆盖任务）。
- 明细项至少包含：证券代码、证券名称、证券类型（股票/场内基金）、最后一次成功日期、缺失起始日。
- 行情库页面把“真实待补任务数”的数字改为可点击入口；点击后弹窗展示明细列表，包含加载中、空列表与查询失败状态。
- 弹窗数据在打开时按需查询，并支持手动刷新；不进入页面 1 秒状态轮询，不触发任何同步任务，也不改变任务生成、断点与停牌排除口径。
- 明细列表按“股票在上、基金在下”排列，组内按最后成功日期由旧到新；弹窗内分页展示，避免一次性渲染大量行；数字为零时不提供弹窗入口。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `market-data-sync`: 新增真实待补任务明细查询通道，并约束其统计口径必须与同步状态中的 `incrementalTaskCount` 一致。
- `market-data-management-ui`: “真实待补任务数”变为可点击入口，通过弹窗展示待补任务明细。

## Impact

- 修改：`shared/types/index.ts`（新增明细类型与 `MarketDataAPI.getPendingTasks`）。
- 修改：`electron/services/marketDataSyncService.ts`（基于现有增量汇总缓存生成明细）、`electron/index.ts`（新增无入参 IPC 通道）、`electron/ipcValidation.ts`（新增通道 schema）、`preload/index.ts`（暴露 `marketDataAPI.getPendingTasks`）。
- 修改：`src/composables/useMarketDataSync.ts`（明细查询与加载状态）、`src/views/MarketDataView.vue`（可点击数字与弹窗）。
- 修改：`tests/unit/ipcChannelContracts.test.ts`（新通道契约）、`tests/unit/marketDataSyncPolling.test.ts`（API mock 补齐）。
- 不修改：数据库表结构、任务生成与补跑逻辑、停牌覆盖分类算法、证券池与交易日历同步、行业同步。
- 不新增运行时依赖。
