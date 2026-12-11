## Why

「当日停复牌」入口目前嵌在行情库管理页的「增量更新」卡片里，和同步任务统计混在一起；股票列表页才是浏览全市场证券、核对停复牌事实的页面。用户要求把入口与弹窗整体迁到股票列表页，同时让停复牌刷新彻底脱离任务调度语义：刷新只维护停复牌数据本身，不再回写 `sync_state`。

## What Changes

- 将行情库管理页的「当日停复牌」文字链接与弹窗（统计卡片、停牌/复牌清单、刷新按钮）整体迁移到股票列表页 `SecuritiesDirectoryView.vue`。
- 删除行情库管理页的入口、弹窗及其专属状态与样式；同步状态中的停复牌数据状态展示保留。
- `market:suspension:refresh` 刷新成功后不再执行 `revertSuspensionCoveredPendingTasks`，不修改任何任务表记录；移除该仓库函数及相关单测。
- 迁移后的弹窗仍只通过 `market:suspension:status` 只读查询、`market:suspension:refresh` 直接抓取写库；不引入任务调度、轮询或自动刷新定时器。

## Capabilities

### New Capabilities

- 无

### Modified Capabilities

- `market-data-management-ui`：删除「当日停复牌」入口与弹窗要求。
- `securities-directory-ui`：新增「当日停复牌」入口与弹窗要求，明确直接刷新且无任务副作用。
- `market-data-sync`：删除「停牌数据刷新成功后回退误置 pending 任务」要求，新增「停复牌刷新不修改任务状态」要求。

## Impact

- `src/views/MarketDataView.vue`：删除入口、弹窗、相关状态与样式。
- `src/views/SecuritiesDirectoryView.vue`：新增入口、弹窗、状态查询与刷新逻辑及样式。
- `electron/services/marketDataSyncService.ts`：`refreshSuspensions()` 简化为直接返回 `suspension.refresh()`，移除相关 import。
- `electron/services/marketRepository.ts`：删除 `revertSuspensionCoveredPendingTasks`。
- `tests/unit/marketSync.test.ts`：改写停复牌刷新测试，断言不修改 `sync_state`。
