## Context

`batch-sohu-daily-incremental` 让增量更新命中批量预取缓存后，任务执行不再被每股票网络等待拉开。`runWorkerPool` 的工作线程以 `await` 连续领取并执行任务；缓存命中时这些 `await` 几乎立即完成，形成持续的 Promise 微任务链。Electron 主进程因此长时间无法进入定时器/IPC 处理阶段，`market:sync:status` 轮询和渲染进程窗口消息得不到响应。

同时，`refreshIncrementFactors()` 对每个任务都会通过 `readAdjustFactors()` 读取该股票全部 qfq/hfq 历史因子，再构造整张 Map 用于事件判定。无除权事件时，这个全历史读取与复制并没有产生新信息，只是让批量后的 CPU 峰值进一步放大。

本 change 只修复执行过程中的响应性与因子读取范围，不改变批量预取、停牌分类、断点推进、周/月派生和因子结果。

## Goals / Non-Goals

**Goals:**

- 增量更新执行期间，主进程 MUST 周期性让出事件循环，使状态查询与窗口消息可被处理。
- 增量因子刷新 MUST NOT 在每次任务中读取单只证券的全历史因子。
- 无事件时只沿用库内最近因子值；检测到除权除息时仍走库内原始日线全量重算。
- 保持现有因子结果、质量异常、断点与派生数据语义不变。

**Non-Goals:**

- 不改变批量预取大小、限速值或批量失败回退策略。
- 不修改停牌分类、`suspension_covered` 排除与复牌恢复逻辑。
- 不修改 IPC 协议、UI 组件、数据库表结构或 npm 依赖。
- 不把同步任务搬到 Worker Thread；本 change 先解决主线程让出与 O(历史) 读取。

## Decisions

### D1. 工作池每完成一个任务就让出事件循环

**选择**：给 `runWorkerPool()` 增加可注入的 `yieldToEventLoop()`，默认实现为：

```ts
() => new Promise<void>(resolve => setImmediate(resolve))
```

每个 worker 在 `await options.run(task)` 后调用一次，然后再领取下一个任务。

**理由**：`setImmediate` 在 Node/Electron check 阶段执行，能让 I/O 回调、IPC 消息与定时器得到处理；每次任务后让出，保证即使所有任务都命中缓存，页面仍能持续刷新状态。可注入参数便于单测断言让出次数，不依赖真实计时。

**替代方案**：

- `await sleep(0)`：依赖注入的假时钟可能同步 resolve，不能保证真正让出 I/O；拒绝。
- 每 N 个任务让出一次：吞吐略高，但状态刷新间隔不可控；拒绝。
- 把同步工作搬进 Worker Thread：改动大，且 SQLite/因子逻辑耦合主进程；超出本 change 范围。

### D2. 增量因子刷新只读“最近值 + 增量区间”

**选择**：

- 在仓储层新增 `readLatestAdjustFactor(db, stockCode, adjust)`，用 `ORDER BY trade_date DESC LIMIT 1` 只取最近因子值；
- `refreshIncrementFactors()` 用最近 qfq/hfq 值判断“库内因子是否可用”，不再构造全历史 Map；
- 事件判定改为对 `bars`（已包含增量前一交易日）调用 `deriveSohuFactors()`，若 `eventFactors` 非空则按现有逻辑 `rebuildFactorsFromRaw()`；
- 无事件时沿用最近 qfq/hfq 值，仅为 `newDates` 生成因子行；
- `mergeSohuFactors()` 不再用于增量路径；`lastStoredFactor()` 可移除。

**理由**：事件判定只需要增量区间及前一交易日；历史因子在无事件时只需要最大值作为沿用基准。当前实现读取全历史因子 Map 再复制，是 O(历史长度) 的无用工作，也是批量后 CPU 峰值的主要来源。

**替代方案**：

- 只缓存全历史因子到内存：解决读取但不解决复制与内存增长，且需要复杂失效；拒绝。
- 用“无新 K 线则跳过因子”启发式：会破坏因子完整性与质量异常记录；拒绝。

### D3. 事件语义保持不变

**选择**：事件检测仍以“当期 bar 的 `close - change` 反推除权后前收，与前一交易日原始收盘价比较”为准。`bars` 已由 `runDailyTask()` 前移一个交易日，因此区间首日除权仍能被识别。检测到事件后，仍调用 `rebuildFactorsFromRaw(stockCode)` 全量重算，并按 `replace` 写回因子表。

**理由**：现有因子结果已经过多轮回归；本 change 只减少无事件路径的读取，不应改变事件判定口径。

**替代方案**：在增量路径直接局部修正历史因子——拒绝，容易与库内历史因子口径分叉。

### D4. 质量异常与写入策略不变

**选择**：无事件路径继续使用 `buildFactorRows()` + `upsertAdjustFactors()`；非法因子继续通过 `recordIssues()` 写入 `data_quality_issues`。事件路径继续使用 `replaceAdjustFactors()` 全量替换。

**理由**：保持与全量回填、历史因子缺失补算路径一致。

## Risks / Trade-offs

- [每任务 `setImmediate` 带来轻微吞吐损失] → 让出点很轻；相比页面完全不可用，代价可接受。
- [最近因子值与全历史 Map 的最大值口径不一致] → 两者都按 `trade_date` 最大值取值；新版直接 SQL `ORDER BY trade_date DESC LIMIT 1`，语义一致。
- [增量事件判定遗漏] → `bars` 仍包含前一交易日；现有除权除息用例必须继续通过。
- [事件路径仍会全历史重算，偶发长任务] → 事件是少数场景；让出事件循环仍可保证 UI 响应。
- [单测注入的 yield 与生产默认实现不一致] → 默认实现只在未提供注入时使用；测试显式注入并断言调用次数。

## Migration Plan

1. 无数据库迁移、无 IPC/UI 变更；发布为代码替换。
2. 升级后运行一次真实增量更新，确认状态卡片与当前证券持续刷新，不再出现“页面无响应但日志在跑”的现象。
3. 回滚：回退本 change 的代码即可；`sync_state`、行情表与因子表无需清理。

## Open Questions

- 是否需要在日志中记录因子“沿用最近值”与“检测到事件重算”的次数，方便线上观察；当前默认只记录事件重算。
- 若未来任务量继续增长，是否把让出频率改为每 N 个任务一次；当前优先保证响应性。
