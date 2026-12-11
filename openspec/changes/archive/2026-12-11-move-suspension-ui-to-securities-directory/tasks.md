## 1. 后端：停复牌刷新不再写任务表

- [x] 1.1 从 `marketDataSyncService.ts` 移除 `revertSuspensionCoveredPendingTasks` import，并把 `refreshSuspensions()` 简化为直接返回 `suspension.refresh()`。
- [x] 1.2 从 `marketRepository.ts` 删除已无调用方的 `revertSuspensionCoveredPendingTasks` 函数。
- [x] 1.3 改写 `tests/unit/marketSync.test.ts` 中停复牌刷新用例：断言刷新成功/失败/数据非 ok/同步运行中都不修改 `sync_state` 任务状态与断点。

## 2. 股票列表页：迁入入口与弹窗

- [x] 2.1 在 `SecuritiesDirectoryView.vue` 头部按钮区加入始终可见的「当日停复牌」文字链接，非 ok 状态下显示告警色与提示。
- [x] 2.2 迁入弹窗：统计卡片（停牌数、新增停牌数、复牌数、数据状态、最近采集时间）、停牌清单、复牌清单、空状态与错误提示；复用 `Modal.vue`。
- [x] 2.3 实现只读查询与手动刷新：直接调用 `marketDataAPI.getSuspensionStatus()` / `refreshSuspensions()`，用 `suspensionRefreshing` 防重；不引入 `useMarketDataSync`、不注册定时器。
- [x] 2.4 迁入 `text-link` / `suspension-*` 相关 SCSS 及响应式断点规则。

## 3. 行情库页：删除旧入口

- [x] 3.1 从 `MarketDataView.vue` 删除「当日停复牌」链接、弹窗、`openSuspensionModal` / `reloadSuspensions` 及其专属状态与计算属性。
- [x] 3.2 清理 `MarketDataView.vue` 中不再使用的 import 与 SCSS（保留同步状态中的停复牌数据状态展示及 `pending-tasks-modal` 共用的 `suspension-meta` 样式）。

## 4. 校验

- [x] 4.1 运行 `openspec validate move-suspension-ui-to-securities-directory --strict`，修复规格制品问题。
- [x] 4.2 运行停复牌相关单测与前端类型检查，确认无回归。
