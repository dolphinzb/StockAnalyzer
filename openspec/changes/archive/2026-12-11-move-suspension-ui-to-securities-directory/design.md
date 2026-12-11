## Context

停复牌数据链路已经完整：`market:suspension:refresh` → `MarketSuspensionService.refresh()`（single-flight、无定时器）→ 东财 provider → `suspension_events` 表；`market:suspension:status` 只读返回最新交易日的停牌/复牌清单。当前 UI 把「当日停复牌」入口放在行情库管理页「增量更新」卡片标题后，弹窗内的刷新按钮复用 `useMarketDataSync.refreshSuspensions()`。

`marketDataSyncService.refreshSuspensions()` 在 `suspension.refresh()` 成功后还会调用 `revertSuspensionCoveredPendingTasks()`，把被停牌覆盖误置的 `pending` 任务改回 `success`。该补偿由 `2026-12-09-fix-suspension-stalled-pending` 引入，用于修正启动期 `stale` 数据下的停滞自愈误判。用户明确要求停复牌刷新不再更新任务表。

## Goals / Non-Goals

**Goals:**

- 把入口链接、弹窗、刷新按钮整体迁到股票列表页，行情库管理页不再出现该入口。
- 停复牌刷新只写停复牌数据，不写 `sync_state`。
- 迁移后仍不注册任何定时器、不进入 `sync_state` 任务队列、不复用 `useMarketDataSync` 的挂载副作用。

**Non-Goals:**

- 不重构 `MarketSuspensionService` 的抓取与对账逻辑。
- 不新增 IPC 通道；继续用既有 `getSuspensionStatus` / `refreshSuspensions`。
- 不改变行情库管理页同步状态的统计口径，也不改变增量前检查里的 `suspension.refresh(latest)` 调用。
- 不修改停牌覆盖分类、有效缺失首日或陈旧数据的保守回退规则。

## Decisions

1. **UI 整体迁移，不复制。** 在 `SecuritiesDirectoryView.vue` 头部按钮区增加「当日停复牌」文字链接，弹窗原样迁入；从 `MarketDataView.vue` 删除链接、弹窗、`openSuspensionModal` / `reloadSuspensions` 及专属计算属性与 SCSS。保留 `MarketDataView.vue` 中由同步状态提供的 `suspensionDataState` 展示（统计卡片与警告），它不依赖弹窗。
2. **股票列表页不引入 `useMarketDataSync`。** 该 composable 的 `onMounted` 会调用 `refreshSuspensions()` 并 `startPolling()`，会把定时任务带进股票列表页。改为在页面内直接调用 `window.marketDataAPI.getSuspensionStatus()` 与 `refreshSuspensions()`，状态仅由打开弹窗/点击刷新触发，不随页面挂载自动抓取。
3. **在主进程 wrapper 删除补偿，而不是新增纯刷新 IPC。** `refreshSuspensions()` 直接 `return suspension.refresh()`，并删除 `revertSuspensionCoveredPendingTasks` 及其 import、相关单测。所有调用该 IPC 的路径（页面挂载自动检查、弹窗刷新）行为一致，避免「有的刷新写任务表、有的不写」的歧义，也不扩大 IPC 契约面。
4. **保留 `MarketSuspensionService` 的 single-flight。** 重复点击刷新按钮由前端 `suspensionRefreshing` 与后端 `refreshPromise` 双重防重，不引入额外队列。

## Risks / Trade-offs

- **风险**：移除任务表回退后，`2026-12-09-fix-suspension-stalled-pending` 所修复的场景会重现——启动期停牌数据 `stale` 导致自愈误置的 `pending` 任务，在刷新成功后不会自动恢复为 `success`。
  - **取舍**：这是用户明确要求的边界（刷新不写任务表）。这些任务仍可通过增量更新正常补跑；页面统计会按 `pending` 展示，直到任务被增量执行。
  - **缓解**：保留 `suspensionCoveredTaskCount` / 有效缺失首日的只读统计，用户可据此判断是否需要继续增量。
- **风险**：行情库页打开时 composable 仍会调用 `refreshSuspensions()`，但已不再修正任务状态。
  - **缓解**：该调用仍维护停复牌数据新鲜度，供停牌覆盖分类使用；不再产生任务表副作用。
- **风险**：把 `text-link` / `suspension-*` 样式迁到股票列表页时遗漏响应式断点。
  - **缓解**：迁移对应 SCSS 与 `@media` 中的 `suspension-summary` 规则，并在页面中保留样式作用域。
