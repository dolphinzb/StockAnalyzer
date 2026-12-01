## 1. 恢复状态判定与纯函数

- [x] 1.1 新增纯函数 `resolveMarketSyncActions(status)`：输出 `isInterruptedIncremental`、`hasUnfinishedFullBackfill`、`canRunIncremental`、`canStartFullBackfill`、增量/全量按钮文案与提示文案
- [x] 1.2 判定规则：`isInterruptedIncremental = mode === 'incremental' && state !== 'running' && pending > 0`；`pending = 0` 后全量按钮恢复可用，即使 `mode` 仍为 `incremental`
- [x] 1.3 补纯函数单测，覆盖四种状态矩阵：增量中断、全量未完成、已追平、运行中，以及 `mode` 残留为 incremental 但 pending 为 0 的恢复场景

## 2. 后端恢复校验与 pending 清理

- [x] 2.1 修改 `incremental()` 校验：`missingLastSuccess > 0` 仍拒绝；`countUnfinishedDailyTasks() > 0` 只在 `readMode() !== 'incremental'` 时拒绝
- [x] 2.2 新增仓储层批量清理函数：把 `sync_mode = incremental` 下不再属于 `realGapTaskKeys` 的 pending 日线任务标记为 success，保留原 `last_success_date`，不删除任务行
- [x] 2.3 增量恢复启动前调用清理函数，再执行真实缺口分类、批量预取与 `setTasksPending()`；停牌覆盖任务只清 pending，不推进断点
- [x] 2.4 补后端单测：增量模式 pending 可恢复并走批量预取；全量模式 pending 仍拒绝；`missingLastSuccess > 0` 拒绝；僵死 pending 被清理；停牌覆盖 pending 清理后断点不变；运行中互斥不回归

## 3. 前端按钮与提示

- [x] 3.1 `MarketDataView.vue` 改用 `resolveMarketSyncActions(status)`，移除原有 `hasUnfinishedTasks` 单一判定
- [x] 3.2 增量中断时全量按钮置灰，增量按钮显示「继续增量更新」并保持可点击；点击调用 `runIncremental()`，不调用 `startFullBackfill()`
- [x] 3.3 `mode = full` 且 pending 时全量按钮显示「继续全量回填」，增量按钮置灰并提示全量未完成；`pending = 0` 后恢复「开始全量回填」
- [x] 3.4 调整提示文案与确认弹框文案：增量中断显示“上次增量未完成，可继续增量更新”，运行中保持双按钮禁用
- [x] 3.5 补前端逻辑测试：按钮启用状态、文案与提示在四种状态下的组合，确保增量中断时不会误调全量入口

## 4. 验证与回归

- [x] 4.1 运行 `npm test` 与 `npm run typecheck`，确认新增与既有测试全部通过
- [x] 4.2 用当前含 5493 个 pending 任务的行情库手工回归：全量按钮置灰、增量按钮显示「继续增量更新」且可点击，点击后恢复批量预取，完成后 pending 归零、全量按钮恢复可用
- [x] 4.3 回归全量模式中断场景：`sync_mode = full` 且存在 pending 时，增量按钮仍置灰并提示先完成全量回填
