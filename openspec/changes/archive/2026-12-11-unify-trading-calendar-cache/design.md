## Context

`marketDataSyncService.getCalendar()` 与 `tradingDay.ts` 各自缓存 `trading_calendar`，分别服务行情更新/任务链路与价格回退链路。旧的唯一更新入口是全量回填的 `calendar` 任务，它只清理前者；后者按本地日缓存，跨日才失效，并有「日历最后一条早于今天则回退周末规则」的保护，因此旧实现没有暴露明显错误。

新增手动更新入口后，两者可能在同一天被访问：若不统一下发失效，行情更新会按旧截止日补数，价格回退会按旧交易日取价。

## Goals / Non-Goals

**Goals:**

- 交易日历只有一份缓存、一个失效入口；任何更新后所有读取路径立即看到新数据。
- 股票列表页可手动直接更新交易日历，不依赖任务机制。
- 移除任务链路中的日历同步，日历维护与任务调度解耦。

**Non-Goals:**

- 不改变交易日历数据源（`stock-sdk` 的 `getTradingCalendar`）与整表替换语义。
- 不删除行情库页面本身；本轮只移除其任务链路里的日历更新。
- 不在应用启动时自动更新日历；按年度手动维护。

## Decisions

### D1：共享缓存模块

新增 `electron/services/tradingCalendarCache.ts`：

- `getTradingCalendarCached(db: MarketDatabase): string[]`：按本地日缓存；空结果不缓存（便于首次同步后立即生效）。
- `invalidateTradingCalendarCache(): void`：清空缓存与缓存日期。

`marketDataSyncService.getCalendar()` 与 `tradingDay.ts` 的内部缓存全部删除，改为调用该模块。`tradingDay.resetTradingCalendarCache()` 保留为共享失效函数的别名，兼容既有调用点。

### D2：手动更新服务方法

`MarketSyncService.refreshCalendar(): Promise<MarketCalendarRefreshResult>`：

- 直接调用 `syncTradingCalendar(db, { fetchText: limitedFetch, sdk: limitedSdk(), now })`，请求仍走服务内限速器；
- 成功后调用 `invalidateTradingCalendarCache()`；
- 返回 `{ success, written?, error? }`；
- 不调用 `insertPendingTasks` / `setTasksPending` / `setControl`，不进入 `runScheduler`，不写 `sync_state` 或控制状态。

### D3：IPC 与渲染层

- 通道 `market:calendar:refresh`（无入参），加入 `SCHEMAS`；
- `MarketDataAPI.refreshCalendar()` 经 preload 暴露；
- 股票列表页头部新增「更新交易日历」按钮，点击一次调用一次，期间禁用，结束后用与「更新股票列表」一致的 toast 展示写入条数或错误；不刷新名录表格。

### D4：移除任务链路中的日历更新

- `MARKET_LEVEL_KINDS` 与 `marketLevelTasks()` 移除 `calendar`；
- `bootstrapFullBackfill` 不再执行日历任务，也不再因日历为空而判定「同步失败」；若日历为空，返回可读错误提示用户先手动更新；
- `recover()` 不再清理共享日历缓存（由更新入口统一失效）。

### D5：测试策略

- 共享缓存：同一天内重复读取只查库一次；失效后重新查库；空结果不缓存。
- 手动更新：返回写入条数；命中共享缓存失效；不创建任务、不改控制状态。
- 任务链路：全量回填不再创建 `calendar` 任务，日历表保持不变。
- UI：按钮调用一次 IPC，期间禁用，结果提示。

## Risks / Trade-offs

- [按本地日缓存 + 显式失效] → 跨进程只有主进程读写该缓存，失效入口单一；若将来 added 第三个读取方，必须接入共享模块。
- [移除日历任务] → 新库必须先手动更新日历才能全量回填/行情更新；在界面错误文案中明确提示。
- [空结果不缓存] → 空库时每次读取都会查库，但查询很轻，换来同步后立即生效。

## Migration Plan

无需数据库结构变更。实现顺序：共享缓存模块 → 服务方法 → IPC/preload → UI → 移除日历任务 → 测试。回滚只需恢复原缓存与任务入口。

## Open Questions

无。
