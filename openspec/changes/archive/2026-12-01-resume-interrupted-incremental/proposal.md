## Why

增量更新被中断后，未执行的任务会停留在 `pending`。当前前端把所有 `pending/running` 都判定为“全量回填尚未完成”，于是禁用「增量更新」并显示错误提示；后端 `incremental()` 也会因 `countUnfinishedDailyTasks() > 0` 拒绝启动。用户只能点击「继续全量回填」，但实际上 `sync_mode` 仍是 `incremental`，语义和文案都不正确。

需要区分“中断的增量”和“未完成的全量回填”，允许用户通过「增量更新」直接恢复，并使用正确提示。

## What Changes

- 新增恢复状态判定：当 `sync_mode = incremental`、`missingLastSuccess = 0` 且存在 pending 日线任务时，视为“中断的增量”，不是“未完成的全量回填”。
- 后端 `incremental()` 允许恢复中断的增量：`sync_mode = incremental` 时，不再因为存在 pending 日线任务而拒绝；只有 `missingLastSuccess > 0`、全量任务未完成或 `sync_mode` 不是 `incremental` 时才拒绝。
- 前端拆分未完成状态：
  - `hasUnfinishedFullBackfill`：`mode !== 'incremental'` 且存在 `pending/running`，继续显示“全量回填尚未完成”并禁用增量；
  - `hasPendingIncremental`：`mode === 'incremental'` 且存在 pending，启用增量按钮并提示“上次增量未完成，可继续增量更新”。
- `mode === 'incremental'` 且存在 pending 任务（增量中断）时，全量与增量入口必须分开：
  - 「开始/继续全量回填」置灰，不允许在增量中断状态下启动全量；
  - 「增量更新」按钮文案改为「继续增量更新」，且保持可点击；
  - 点击后走 `incremental()` 恢复 pending 任务，不调用 `start()`。
- 增量任务完成后（pending 归零），即使 `sync_mode` 仍保留为 `incremental`，全量回填按钮 MUST 恢复可用，不能因历史 mode 永久置灰。
- 保留 `start()` 在增量模式下的兼容续跑能力，但不再作为用户恢复中断增量的主入口。
- **BREAKING**：无。
- 不新增数据库表、IPC 通道、任务类型或 npm 依赖；不改变批量预取、停牌分类、断点与因子语义。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `market-data-sync`: 增量启动校验区分“中断的增量”和“未完成的全量回填”，允许恢复 `sync_mode = incremental` 的 pending 任务。
- `market-data-management-ui`: 全量与增量按钮的启用条件、文案和未完成状态提示按 `sync_mode` 区分；增量中断时全量按钮置灰，增量按钮显示为「继续增量更新」并保持可用。

## Impact

- 修改：`electron/services/marketDataSyncService.ts` 的 `incremental()` 校验条件。
- 修改：`src/views/MarketDataView.vue` 的状态判定、按钮禁用条件、按钮文案与提示。
- 可能修改：`src/composables/useMarketDataSync.ts`，如果按钮动作需要区分续跑入口。
- 测试：`tests/unit/marketSync.test.ts` 增加“增量模式 pending 可恢复”“全量模式 pending 仍拒绝”用例；补充前端状态判定测试（如现有测试结构支持）。
- 不修改：行情表、`sync_state` 表结构、批量预取逻辑、停牌分类、因子与周/月派生链路。
