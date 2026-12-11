## Why

交易日历目前有两份互相独立的缓存：行情库同步服务内的 `calendarCache`，以及 `tradingDay.ts` 按本地日缓存的 `calendarCache`。任何一条路径更新日历后，另一条可能继续使用旧数据，造成「行情更新按旧截止日补数、价格回退按旧交易日取价」的不一致。同时，日历只能通过行情库的全量回填 `calendar` 任务更新；按年度维护一次的场景下，这个入口既笨重又耦合任务机制。

## What Changes

- 新增共享交易日历缓存模块，提供统一读取与失效函数；行情库同步服务与 `tradingDay.ts` 都改为使用该模块，删除各自的本地缓存。
- 新增 `market:calendar:refresh` IPC 与 `MarketDataAPI.refreshCalendar()`：直接调用 `syncTradingCalendar`，不创建 `calendar` 任务、不写 `sync_state`、不改同步控制状态、不启动调度器。
- 股票列表页头部新增「更新交易日历」按钮；点击后直接下载并整表替换日历，成功后显示写入条数。
- 更新成功后统一失效共享缓存，所有读取路径当天立即生效。
- 移除行情库任务链路中的 `calendar` 任务：全量回填不再创建或执行它，刷新证券池与增量补跑也不涉及日历；日历为空时提示用户先手动更新。
- 本变更不删除行情库页面本身，只移除其任务链路里的日历更新能力。

## Capabilities

### New Capabilities

- `trading-calendar-maintenance`: 交易日历的直接更新通道、单一缓存与失效语义、任务链路不维护日历的边界。

### Modified Capabilities

- `securities-directory-ui`: 股票列表页新增「更新交易日历」按钮及其行为。
- `market-data-sync`: 全量回填不再创建/执行 `calendar` 任务，日历为空时的前置要求。

## Impact

- `electron/services/tradingCalendarCache.ts`（新增）、`marketDataSyncService.ts`、`tradingDay.ts`：缓存合并与失效。
- `electron/services/marketUniverseService.ts`：复用现有 `syncTradingCalendar`，不改其数据源。
- `electron/ipcValidation.ts`、`electron/index.ts`、`preload/index.ts`、`shared/types/index.ts`：新通道与 API。
- `src/views/SecuritiesDirectoryView.vue`：新按钮与结果提示。
- 测试：共享缓存失效、手动更新不产生任务、全量回填不执行日历任务。
