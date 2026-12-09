## Context

行情库服务单例构造时执行 `healStalledDailyTasks()`，把断点停滞的日线任务置为 `pending`。启动阶段停复牌快照通常还停留在上一交易日，`dataState = stale`；按现有规格此时不剔除停牌覆盖任务，长期停牌股因此被误置为 `pending`。页面打开或点击「刷新状态」会调用 `market:suspension:refresh`，成功后快照变 `ok`，但当前没有机制把这些误置的任务恢复，导致统计卡片持续显示错误的待处理数。

## Goals / Non-Goals

**Goals:**

- 在停牌数据刷新成功后，只把确实被停牌覆盖且仍为 `pending` 的日线任务恢复为 `success`。
- 保持断点不变，不启动同步，不影响其它 pending 任务。
- 复用现有 IPC 与页面刷新路径，不新增前端通道。

**Non-Goals:**

- 不修改启动时的停滞自愈规则（`stale` 时仍按原口径自愈）。
- 不改变 `getStatus()` 的只读语义。
- 不在渲染进程直接操作任务状态。
- 不处理全量回填中 `last_success_date = null` 的任务。

## Decisions

1. **补偿放在主进程 `refreshSuspensions()` 内，`await suspension.refresh()` 成功后执行。**
   - 理由：这是唯一同时拿到「刷新成功」结果和新鲜停牌快照的入口；页面挂载和顶部刷新按钮都会走这里，无需新增 IPC。
   - 备选：前端按钮中新增专用 IPC。被否：增加契约面，且挂载路径会遗漏。
   - 备选：在 `getStatus()` 中检查并补偿。被否：状态查询是只读且每 1/5 秒轮询，副作用不适合放在这里。

2. **使用 `suspensionCoveredTaskKeys` 做定向回退，不复用 `clearCoveredPendingTasks()` 的全量口径。**
   - 理由：全量口径会把所有「非真实缺口且有断点」的 pending 清为 success，并清空 `retry_count / next_retry_at / last_error`。本变更只允许修正停牌覆盖导致的误置 pending。
   - 新增仓库函数：只筛选 `status = 'pending'` 且任务键在停牌覆盖集合中的日线任务，仅更新 `status` 与 `updated_at`。

3. **执行守卫：刷新成功 + 数据状态 `ok` + 同步 idle + 无调度器。**
   - 理由：避免刷新失败、数据仍过期、或同步正在运行时修改任务状态。
   - 不满足守卫时静默跳过并记录诊断日志。

4. **幂等与可观测性。**
   - 只有 `status = 'pending'` 的任务会被更新，重复刷新不再产生副作用。
   - 记录回退数量，便于确认补偿是否生效。

## Risks / Trade-offs

- **风险**：页面顶部的 `refresh()` 与 `refreshSuspensions()` 当前是并发的，补偿完成后状态查询可能已经返回，页面会短暂保留旧数字。
  - **缓解**：现有 1/5 秒轮询会在下一周期反映修正；本次不调整前端时序，避免扩大改动面。
- **风险**：停牌刷新成功但最新快照不包含某只长期停牌股。
  - **缓解**：增量模式不会因快照缺席而关闭未确认事件；只有 `suspensionCoveredTaskKeys` 命中的任务才会被回退。
- **风险**：同步在刷新期间启动。
  - **缓解**：主进程侧检查控制状态与调度器，运行时直接跳过补偿。
