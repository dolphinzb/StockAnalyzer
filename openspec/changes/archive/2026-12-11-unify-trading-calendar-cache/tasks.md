## 1. 共享缓存模块

- [x] 1.1 新增 `electron/services/tradingCalendarCache.ts`：按本地日缓存 `getTradingCalendarCached(db)`、统一失效 `invalidateTradingCalendarCache()`，空结果不缓存
- [x] 1.2 `marketDataSyncService.getCalendar()` 改用共享缓存，删除闭包内 `calendarCache`
- [x] 1.3 `tradingDay.ts` 改用共享缓存，删除模块级缓存；`resetTradingCalendarCache()` 保留为共享失效入口的别名

## 2. 手动更新服务与 IPC

- [x] 2.1 `MarketSyncService` 增加 `refreshCalendar()`：直接调用 `syncTradingCalendar`，成功后失效共享缓存，不写任务/控制状态、不启动调度器
- [x] 2.2 `shared/types/index.ts` 增加 `MarketCalendarRefreshResult`、`MarketDataAPI.refreshCalendar()`
- [x] 2.3 `electron/ipcValidation.ts` 增加无参 schema `marketCalendarRefresh`
- [x] 2.4 `electron/index.ts` 注册 `market:calendar:refresh` 并调用 `refreshCalendar()`
- [x] 2.5 `preload/index.ts` 暴露 `refreshCalendar`

## 3. 股票列表页

- [x] 3.1 `SecuritiesDirectoryView.vue` 头部增加「更新交易日历」按钮，调用一次 IPC，期间禁用，结束后展示写入条数或错误，不重新查询名录

## 4. 移除任务链路中的日历更新

- [x] 4.1 `MARKET_LEVEL_KINDS` 与 `marketLevelTasks()` 移除 `calendar`
- [x] 4.2 `bootstrapFullBackfill` 不再执行日历任务；空日历时返回「请先更新交易日历」提示
- [x] 4.3 `recover()` 不再清理共享日历缓存（统一由失效入口负责）

## 5. 测试与校验

- [x] 5.1 共享缓存测试：同日只查库一次、失效后重新查库、空结果不缓存
- [x] 5.2 手动更新测试：写入条数、缓存失效、不创建任务、不改控制状态
- [x] 5.3 任务链路测试：全量回填不执行 `calendar` 任务、日历表不变
- [x] 5.4 IPC 契约测试覆盖新通道
- [x] 5.5 运行 `npm test`、`npm run typecheck`
- [x] 5.6 运行 `openspec validate unify-trading-calendar-cache --json`，汇报状态，不执行归档
