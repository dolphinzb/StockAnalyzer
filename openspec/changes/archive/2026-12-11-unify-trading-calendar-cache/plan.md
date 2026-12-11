# 计划：统一交易日历缓存与手动更新入口

## 1. 背景与目标

- 关联 proposal：`unify-trading-calendar-cache/proposal.md`
- 问题：两份独立缓存导致同日数据不一致；日历只能通过全量回填任务更新。
- 成功标准：一份缓存、一个失效入口；股票列表页可直接更新日历；任务链路不再碰日历。
- 不在范围内：删除行情库页面、改数据源、自动更新日历。

## 2. 现状与约束

- 缓存：同步服务闭包缓存 + `tradingDay.ts` 按日缓存。
- 更新入口：仅 `market:sync:start` 的 `calendar` 任务调用 `syncTradingCalendar`。
- 数据源：`stock-sdk.getTradingCalendar()`，12 小时 SDK 内缓存，源地址 `assets.linkdiary.cn/shares/trade-data-list.txt`（不受东财 IP 封禁影响）。
- 约束：不新增表；不改日历整表替换语义；不自动归档。

## 3. 模块设计

### 3.1 共享缓存
新增 `electron/services/tradingCalendarCache.ts`：`getTradingCalendarCached(db)` 与 `invalidateTradingCalendarCache()`；按本地日缓存，空结果不缓存。

### 3.2 手动更新
`MarketSyncService.refreshCalendar()`：直接调用 `syncTradingCalendar`，成功后失效共享缓存，不写 `sync_state`、不启动调度器。

### 3.3 IPC 与 UI
`market:calendar:refresh` 无参通道；`MarketDataAPI.refreshCalendar()`；股票列表页头部按钮与结果提示。

### 3.4 移除任务链路日历
`MARKET_LEVEL_KINDS` / `marketLevelTasks()` 移除 `calendar`；`bootstrapFullBackfill` 不再执行/检查日历同步，空日历时提示手动更新。

## 4. 数据设计

无表结构变更；仍由 `syncTradingCalendar` 整表替换 `trading_calendar` 并写 meta。

## 5. 关键流程

1. 用户点「更新交易日历」→ IPC → `refreshCalendar()` → 下载并整表替换 → 失效共享缓存 → 返回结果。
2. 行情更新 / 价格回退读取时统一走共享缓存；同日更新后立即看到新日历。
3. 全量回填：先校验日历非空，只跑证券池与日线任务，不碰日历。

## 6. 风险与取舍

- 新库必须先手动更新日历；由错误文案提示。
- 空结果不缓存带来的额外查库开销可接受。
- 保留 `tradingDay.resetTradingCalendarCache()` 别名，避免牵动既有调用点。

## 7. 与 OpenSpec 工件的对应关系

- proposal 范围落到 3、5 节。
- design D1~D5 对应 3、5、6 节。
- 三个 delta 规格分别由 3.2/3.3、3.1、3.4 实现。
- tasks 各组任务对应上述模块。
