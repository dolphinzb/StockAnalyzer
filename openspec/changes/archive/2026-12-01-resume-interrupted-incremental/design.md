## Context

增量更新启动时，`incremental()` 会先通过 `setTasksPending()` 把真实缺口任务置为 `pending`，再启动调度器。若进程在任务跑完前退出，未执行的任务会保持 `pending`；下次启动的 `recover()` 只把 `running` 回退为 `pending`，不会自动继续。

当前实现把这种情况误判为全量回填未完成：

- 前端 `hasUnfinishedTasks` 只看 `pending/running`，使「增量更新」按钮被禁用，并显示“全量回填尚未完成”；
- `canStart` 只看 `!busy`，所以「开始/继续全量回填」反而可用；
- 后端 `incremental()` 在 `countUnfinishedDailyTasks(db) > 0` 时拒绝启动。

另外，`sync_mode` 在增量完成后不会自动清空，仍可能为 `incremental`。因此不能简单用 `mode === 'incremental'` 永久禁用全量按钮，否则增量完成后用户无法再执行全量回填。

`batch-sohu-daily-incremental` 已让 `incremental()` 和增量模式下的 `start()` 都走批量预取；本 change 只处理恢复判定、按钮状态与启动校验，不改变数据获取逻辑。

## Goals / Non-Goals

**Goals:**

- 区分“中断的增量”和“未完成的全量回填”。
- `mode = incremental` 且存在 pending 时，全量按钮置灰，增量按钮显示「继续增量更新」并可用。
- 增量任务完成后（pending 归零），即使 `sync_mode` 仍为 `incremental`，全量按钮恢复可用。
- 后端允许在 `sync_mode = incremental` 且无 `missingLastSuccess` 时恢复 pending 任务。
- 清理“已无真实缺口但仍 pending”的僵死任务，避免按钮永久卡住。

**Non-Goals:**

- 不改变批量预取、限流、停牌分类、断点推进、因子与周/月派生。
- 不新增自动恢复调度器；恢复仍由用户点击触发。
- 不新增数据库表、IPC 通道或任务类型。
- 不改变全量回填的下载算法与 `start()` 的兼容续跑能力。

## Decisions

### D1. “中断的增量”使用 `mode + pending + state` 判定

**选择**：前端定义：

```text
isInterruptedIncremental =
  mode === 'incremental' &&
  state !== 'running' &&
  pending > 0
```

`running` 时两个按钮都已被 `busy` 禁用，因此恢复判定只针对非运行态。

**理由**：`sync_mode` 完成后仍保留，不能单独作为条件；`pending > 0` 才表示上次增量还有未执行任务。`state` 排除正在运行的场景，避免与互斥逻辑冲突。

**替代方案**：使用 `incrementalTaskCount > 0` 判定——拒绝，因为存在 pending 但真实缺口为 0 的僵死状态，也需要让用户能清理。

### D2. 后端按 `sync_mode` 决定 pending 是否阻塞增量

**选择**：`incremental()` 的校验改为：

- `summary.missingLastSuccess > 0`：拒绝，提示先完成全量回填；
- `countUnfinishedDailyTasks(db) > 0 && readMode() !== 'incremental'`：拒绝，保持全量/刷新运行中的互斥；
- `readMode() === 'incremental'`：允许 pending 任务恢复，继续走 `computeIncrementalTaskKeys()` 与批量预取。

**理由**：pending 只有在全量模式下才代表“全量未完成”；增量模式下它是可恢复的执行断点。仍保留 `missingLastSuccess` 校验，防止在全量尚未建立任务时误启动增量。

**替代方案**：前端先调用 `start()` 恢复——拒绝，语义错误且会把全量按钮作为增量入口；后端放宽所有 pending 校验——拒绝，会让未完成的全量回填被增量覆盖。

### D3. 恢复前清理不再属于真实缺口的 pending 任务

**选择**：增量恢复开始时，对 `readMode() === 'incremental'` 的日线任务做一次对账：

- 已在 `realGapTaskKeys` 中的任务保持/置为 pending；
- 不在 `realGapTaskKeys`、但状态为 pending 的日线任务标记为 success，保留原 `last_success_date`；
- 停牌覆盖任务同样清理 pending 状态，但不推进断点；复牌后仍会重新分类为真实缺口。

**理由**：避免“pending 存在但没有真实缺口”时，点击「继续增量更新」只返回成功却不清理状态，导致按钮永久停留在“继续增量更新”。

**替代方案**：让 `incremental()` 在 `behindCount === 0` 时直接返回——拒绝，pending 不清零，页面仍显示未完成；删除 pending 任务行——拒绝，会丢失断点与历史。

### D4. 前端按钮矩阵按恢复状态拆分

**选择**：

| 状态 | 全量按钮 | 增量按钮 |
|---|---|---|
| `isInterruptedIncremental` | 置灰，文案「开始全量回填」 | 「继续增量更新」，可用 |
| `mode = full` 且 pending/running | 「继续全量回填」，可用 | 置灰，提示全量未完成 |
| `pending = 0` | 「开始全量回填」，可用 | 「增量更新」；无缺口时显示已是最新 |
| `busy` | 置灰 | 置灰 |

计算关系：

```text
hasUnfinishedFullBackfill =
  (pending > 0 || running > 0) && !isInterruptedIncremental

canRunIncremental =
  !busy &&
  latestTradeDate !== null &&
  (incrementalTaskCount > 0 || isInterruptedIncremental) &&
  !hasUnfinishedFullBackfill

canStartFullBackfill = !busy && !isInterruptedIncremental
```

**理由**：全量与增量是两条独立入口，增量中断时不应让用户通过全量按钮恢复；同时 `pending = 0` 后必须恢复全量按钮，避免被历史 `mode` 永久锁死。

**替代方案**：仅在 `canRunIncremental` 中放行增量，保留全量按钮可用——拒绝，用户会继续误点全量；根据 `last_full_backfill_at` 判断——拒绝，无法区分中断增量与全量。

### D5. 提示文案与按钮标签由同一状态派生

**选择**：

- `isUpToDate`：已是最新，无需增量更新；
- `isInterruptedIncremental`：上次增量未完成，可继续增量更新；
- `hasUnfinishedFullBackfill`：全量回填尚未完成，完成前不可执行增量更新；
- 增量按钮标签：`isInterruptedIncremental ? '继续增量更新' : '增量更新'`；
- 全量按钮标签：`mode === 'full' && pending > 0 ? '继续全量回填' : '开始全量回填'`。

**理由**：避免文案与按钮状态分叉；所有判断复用同一组 computed，便于测试。

### D6. 抽出纯函数以便单测

**选择**：把 `isInterruptedIncremental`、`hasUnfinishedFullBackfill`、`canRunIncremental`、`canStartFullBackfill`、按钮标签与提示的派生逻辑抽成纯函数（例如 `resolveMarketSyncActions(status)`），`MarketDataView.vue` 只消费结果。

**理由**：当前页面逻辑没有独立测试入口；抽成纯函数后可用现有单测直接覆盖四种状态矩阵，避免依赖组件挂载。

**替代方案**：在组件内保留 computed 并用 Vue Test Utils 挂载——拒绝，测试成本高且与现有测试结构不一致。

## Risks / Trade-offs

- [增量模式下存在 pending 但 `missingLastSuccess > 0`] → 仍拒绝并提示先完成全量回填，避免在任务不完整时启动增量。
- [清理 pending 时误把真实缺口标记为 success] → 清理范围严格限定为不在 `realGapTaskKeys` 且不在 `suspensionCoveredTaskKeys` 的 pending 任务；真实缺口仍置 pending。
- [`sync_mode` 残留导致全量按钮永久置灰] → 恢复判定必须同时要求 `pending > 0`；pending 归零后 `canStartFullBackfill` 恢复。
- [后端与前端判定不一致] → 后端以 `readMode() + summary.missingLastSuccess` 为准；前端以 `mode + pending` 为准，二者通过状态字段对齐。
- [用户在全量运行中点击增量] → `schedulerPromise` 与 `hasUnfinishedFullBackfill` 双重拦截，保持现有互斥。
- [清理操作影响停牌断点] → 清理只改 `status`，不改 `last_success_date`；复牌后仍按停牌分类重新进入待补。

## Migration Plan

1. 无数据库迁移、无 IPC 变更；发布为纯代码替换。
2. 上线后先用当前包含 5493 个 pending 任务的行情库验证：
   - 页面全量按钮置灰；
   - 增量按钮显示「继续增量更新」且可点击；
   - 点击后批量预取并恢复任务；
   - 完成后 pending 归零，全量按钮恢复可用。
3. 回滚：回退前端与 `incremental()` 校验代码即可；`sync_state` 与行情数据无需清理。

## Open Questions

- 清理僵死 pending 是否需要单独的“已无缺口任务数”提示，还是只在日志中记录。
- 若 `sync_mode = incremental` 但 `missingLastSuccess > 0`，页面提示是否应引导用户先继续全量回填，而不是仅显示错误。
