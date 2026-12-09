## Why

行情库同步服务在启动时执行「断点停滞自愈」，但此时停复牌快照通常还停留在上一交易日，`dataState = stale`。按现有保守规则，stale 时不剔除任何停牌覆盖任务，导致长期停牌股（如 002717、688496）被误置为 `pending`。用户进入行情库点击「刷新状态」后，停牌数据恢复 `ok`，但这些误置的 `pending` 不会被清理，页面仍显示错误的待处理数。

## What Changes

- 主进程 `refreshSuspensions()` 在 `await suspension.refresh()` 成功后执行一次定向补偿。
- 补偿只把「当前为 `pending` 且刷新后确认属于停牌覆盖」的日线任务恢复为 `success`。
- 补偿保持 `last_success_date` 不变，不清理其它 pending 任务，不启动任何同步调度。
- 补偿仅在同步控制状态为 `idle` 且没有调度器在运行时执行，失败时静默跳过并记录日志。

## Capabilities

### New Capabilities

- 无

### Modified Capabilities

- `market-data-sync`: 新增「停牌数据刷新成功后回退误置 pending」的要求与场景，明确补偿范围与保守守卫。

## Impact

- `electron/services/marketDataSyncService.ts`：`refreshSuspensions()` 成功后调用补偿。
- `electron/services/marketRepository.ts`：新增定向回退函数。
- `tests/unit/marketSync.test.ts`：补充补偿行为与边界测试。
- `openspec/specs/market-data-sync/spec.md`：同步主规格。
