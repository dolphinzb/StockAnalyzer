## Why

搜狐批量预取把增量更新从“每股票等待网络”变成了“连续同步写库 + 因子推导”。缓存命中后，工作池的 Promise 微任务链持续占用 Electron 主进程，且每只股票的增量因子刷新都会读取全历史因子 Map，导致 `market:sync:status` IPC 与页面轮询得不到调度。用户看到的现象是：点击「增量更新」后任务在日志里逐只成功，但页面长时间没有响应。

## What Changes

- 工作池在处理任务之间主动让出事件循环，使状态查询、窗口消息与渲染进程通信可以在增量执行期间继续处理。
- 增量因子刷新改为按区间工作：无除权除息事件时只读取库内最近的 qfq/hfq 因子值与本次增量区间数据；检测到事件时仍按现有逻辑从库内原始日线全量重算因子。
- 保持因子结果、断点推进、周/月派生、停牌覆盖分类与批量预取行为不变；本次只改变执行方式与读取范围。
- **BREAKING**：无。
- 不新增数据库表、IPC 通道、UI 入口、任务类型或 npm 依赖。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `market-data-sync`: 同步执行期间 MUST 保持主进程可响应状态查询与窗口消息；增量因子刷新 MUST NOT 在每次增量任务中读取单只证券的全历史因子。

## Impact

- 修改：`electron/services/marketSyncPolicy.ts` 的工作池执行循环。
- 修改：`electron/services/marketDataSyncService.ts` 的增量因子刷新流程。
- 修改：`electron/services/marketRepository.ts` / `electron/services/sohuAdjustment.ts`，提供“最近因子值”与区间因子判定所需的最小读取能力。
- 测试：`tests/unit/marketSync.test.ts` 增补事件循环让出与因子读取范围用例；既有因子、断点、停牌与批量测试不得回归。
- 不修改：`shared/types/index.ts`、`electron/index.ts`、`preload/index.ts`、`src/views/MarketDataView.vue`、数据库迁移、批量预取与停牌分类逻辑。
