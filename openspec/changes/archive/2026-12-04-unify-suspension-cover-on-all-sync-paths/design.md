## Context

停牌覆盖分类（`suspension_covered`）目前只在 `incremental()` 入口使用：该入口把 `realGapTaskKeys` 置为 pending，并在启动前用 `markPendingDailyTasksSuccessExcept(realGapTaskKeys)` 清理无缺口的 pending。

其它会把任务变成可执行状态的路径都没有做分类：

- `healStalledDailyTasks()`（服务创建时执行）：把断点落后超过 30 个交易日的 success 任务重置为 pending；
- `refreshUniverse()`：只补建 `active_codes / delisted_codes` 任务，然后直接 `startScheduler()`，调度器用 `claimNextTask()` 领取**所有** pending 日线任务；
- `start()`（全量/续跑）：`resetInterruptedTasks()` 后直接 `startScheduler()`；
- `retryFailed()`：`resetFailedTasks()` 后直接 `startScheduler()`。

`runDailyTask()` / `collectBarsWithResume()` 内部完全不读停牌事件（该文件里 `suspension` 只用于状态汇总与复牌关事件），因此这些任务一旦被执行，就会走到两个把断点推到最新交易日的出口：

```ts
if (bars.length === 0) return endDate;          // 区间内没有 bar
if (resumed.noMoreData) return endDate;         // 探针确认没有更多数据
```

2026-12-04 的 002717（停牌 `[2026-10-13, open)`）与 688496（`[2026-09-11, open)`）就是这样：12-03 17:40 被自愈重置为 pending，12-04 09:19:57「刷新证券池」运行的调度器直接领取执行，搜狐空响应 + 东财探针失败降级逐日探测后判定 `noMoreData`，断点被推到 `2026-12-04`。期间还把 `2026-10-13` 起的停牌日写成「数据源缺失」缺口（002717 单次 200 条，被上限截断到 `2026-10-20`）。

## Goals / Non-Goals

**Goals:**

- 让「停牌覆盖任务不执行、不推进断点」成为所有调度路径的统一不变量，而不是增量入口的局部行为。
- 让 `runDailyTask` 推进断点前具备停牌事实，覆盖 `noMoreData` 与「区间内无 bar」两个出口。
- 让停牌日不再污染 `data_quality_issues`。
- 启动时自动把已被停牌误推进的断点修回最后一根日线日期（本次目标：002717、688496），不删除已写入的历史 gap 记录。
- 停复牌数据状态不是 `ok` 时行为与现状完全一致（保守口径）。

**Non-Goals:**

- 不删除或回填 `data_quality_issues` 中已写入的停牌 gap 记录。
- 不为断点修复新增页面入口或 IPC 维护接口。
- 不改变「探针不可用时逐日探测」的降级逻辑本身，也不新增每日自动调度。
- 不改 `MarketSyncStatus` / 页面字段与文案，不新增 UI 交互。
- 不改停牌事件采集、复权因子推导、批量预取分桶口径。

## Decisions

### D1. 以 `startScheduler()` 为唯一 choke point 清理非真实缺口的 pending

**选择**：在每个 `startScheduler()` 调用前执行统一清理 `clearCoveredPendingTasks()`：

1. 取 `latest = getLatestTradeDate()`，为空则跳过；
2. 取 `summary = getIncrementalSummary(latest)`（已有 revision 缓存，1 秒轮询与该清理共用，成本可忽略）；
3. 若 `suspensionDataState !== 'ok'`，跳过（保守口径，不排除任何任务）；
4. 否则调用现有 `markPendingDailyTasksSuccessExcept(db, summary.realGapTaskKeys, nowSec())`，把不属于真实缺口的 pending（含全部 `suspension_covered`）置为 `success`，**保留 `last_success_date`**。

调用点：`incremental()`、`refreshUniverse()`、`retryFailed()`，以及 `start()` 中 `sync_mode = incremental` 的中断续跑分支（与 `startScheduler()` 成对出现）。

**全量回填（`sync_mode = full`）刻意不清理**：全量回填的语义是「用户显式重下历史」，静默跳过任务会让用户以为没回填完；其断点安全由 D3 保证（停牌覆盖时保留断点）。

**理由**：清理语义已经存在且经过验证（「僵死 pending 任务被清理」），只是作用域过窄。把它提升到调度启动前，任何当前或未来的启动入口都自动继承，避免再出现「新增一个按钮就多一条绕过路径」。

**替代方案**：

- 在各入口分别判断——重复代码，且 `claimNextTask()` 仍可能领取到历史遗留 pending，拒绝；
- 在 `claimNextTask()` 领取时逐任务分类——调度热路径上按任务查停牌，且与 `summaryCache` 的批次口径重复，拒绝。

### D2. 断点停滞自愈在重置前剔除停牌覆盖证券

**选择**：`healStalledDailyTasks()` 在拿到 `stalled` 列表后，先按 D1 的 summary 计算 `suspensionCoveredTaskKeys` 对应的证券集合，从待重置列表剔除；`suspensionDataState !== 'ok'` 时不过滤。

**理由**：自愈的目的是「让断点停在历史日期的任务有机会续拉」，而停牌覆盖任务的停滞原因已知（停牌），重置只会产生一次注定推不动（或推错）的执行。剔除后不改变任何数据，复牌时自然回到真实缺口。

**替代方案**：仍然重置、靠 `runDailyTask` 的守卫拦下——任务被无意义地执行一次（含网络请求），且本次 002717 的探针失败说明执行本身有副作用，拒绝。

### D3. `runDailyTask` 断点守卫按 `last_success_date` 计算缺失尾部

**选择**：新增判定 `suspensionCoversGap(task, endDate)`：

- `suspensionDataState !== 'ok'` → false；
- `firstMissingDate = nextTradingDay(calendar, task.lastSuccessDate)`；为空或晚于 `endDate` → false（本来就不推进）；
- 该股票合并区间（`buildSuspensionIntervals`，单次 run 内按证券缓存）`isTailCovered(intervals, firstMissingDate, endDate)`。

命中时：

- `bars.length === 0` 出口与 `resumed.noMoreData` 出口都返回 `task.lastSuccessDate`（而非 `endDate`），并记录一条区分于「探针无数据」的日志。

**理由**：用 `lastSuccessDate` 而非 `startDate` 计算，才能同时覆盖全量模式（`startDate = 19900101`）与增量模式（`startDate = firstMissingDate`）。缺失尾部的定义与 `classifyIncrementalTasks` 完全一致，避免两处口径漂移。

**替代方案**：

- 只在增量模式生效——全量模式下停牌股仍会把断点推到最新交易日，问题只解决一半，拒绝；
- 把守卫放在 `collectBarsWithResume` 里——该函数不认识 `lastSuccessDate` 与停牌区间，职责膨胀，拒绝。

### D4. 缺口记录跳过被停牌覆盖的交易日

**选择**：`recordResumeGaps()` 增加停牌区间入参（state 为 `ok` 时传入），逐日判定时跳过被覆盖的日期；不新增 `issue_type`，不新增原因枚举。

**理由**：停牌事实由 `suspension_events` 承载，`data_quality_issues` 的语义是「数据缺失」。跳过后既消除噪音，也不引入 UI/统计口径改动。

**替代方案**：新增原因「停牌无数据」——需要改详情文案与潜在统计，收益不足，拒绝。

### D5. 自动修复被停牌误推进的断点，但不删历史 gap 记录

**选择**：同步服务创建时执行一次幂等修复 `repairSuspensionAdvancedBreakpoints()`：

1. 查询候选：`data_kind = 'raw_daily'`、`status = 'success'`、`is_active = 1`、`last_success_date` 非空，且该证券 `MAX(kline_daily_raw.trade_date) < last_success_date`；查法复用 `listStalledRawDailyTasks` 的相关子查询形式（按 `(stock_code, trade_date)` 索引取值）。
2. 停复牌数据状态不是 `ok` 时直接返回 0，不修复。
3. 对每个候选做二次确认：`isTailCovered(intervals, nextTradingDay(maxBarDate), last_success_date)` 必须为真，即 `(maxBarDate, last_success_date]` 的交易日全部被已确认停牌区间覆盖。
4. 命中则把 `last_success_date` 改为 `maxBarDate`；`002717 → 2026-10-12`、`688496 → 2026-09-10`。记录修复条数与明细日志，0 条时不写库。
5. 不触碰 `data_quality_issues`：历史「数据源缺失」gap 记录保留，作为本次问题的证据；删除会改变已有质量统计口径。

**理由**：`last_success_date > 最后一根原始日线` 只可能由「无 bar 即推进到终点」产生；再用停牌区间二次确认，避免把探针误判导致的真实数据缺失也一并"修掉"。修复后 `last_success_date == maxBarDate`，不会再次进入候选，天然幂等。

**替代方案**：

- 只修不判（不加停牌确认）——会把探针失效导致的真实缺口一起回退，可能引发反复探测同一缺口，拒绝；
- 提供手工 IPC / 页面维护按钮——需要新增 UI 与契约，且修复条件是确定的，拒绝。

## Risks / Trade-offs

- **停复牌数据长期 stale 时守卫失效** → 行为退回现状，页面已有 stale 提示与保守口径说明；不额外增加自动修复，避免把停牌判断建立在不新鲜的数据上。
- **停牌事件误标（把正常交易标为停牌）导致断点不再推进** → 复牌或事件修正后自动恢复；必要时用户可执行全量回填重建断点。为降低误标风险，只在 `suspensionDataState === 'ok'` 时生效。
- **自愈豁免可能掩盖其他停滞原因** → 豁免仅针对被确认停牌区间完全覆盖的任务；复牌后若确实停滞，自愈与增量都会重新识别。
- **全量/续跑时被跳过的任务让用户以为「没回填完」** → `clearCoveredPendingTasks()` 记录跳过数量与任务键摘要；任务保持 `success` 状态，`missingLastSuccess` 不受影响。
- **探针不可用时的 `noMoreData` 结论仍可能错误** → 本次不扩大范围（Open Question 保留），但停牌守卫已覆盖最主要的一类误判。
- **断点修复把真实缺口吞掉** → 修复前必须同时满足：停复牌数据状态为 `ok`、`(maxBarDate, last_success_date]` 全部被已确认停牌区间覆盖；不满足则保持原样，交由正常续拉处理。
- **修复与自愈互相干扰** → 修复先于 `healStalledDailyTasks()` 执行；修复后断点回退到最后一根日线，若仍未复牌，随后被 D2 的停牌过滤跳过，不会再次被重置。

## Migration Plan

1. 纯代码改动，无数据库迁移；`sync_state` / `suspension_events` / `kline_daily_raw` 结构不变。
2. 发布后第一次启动即执行 D5 修复（本次目标：002717 → `2026-10-12`、688496 → `2026-09-10`）；随后任意运行启动时 D1 会清理遗留 pending（覆盖任务保留断点转为 success）。
3. 回滚：还原代码即可。修复后的断点与库内最后一根日线一致，属于正确状态，回滚后不会被再次推进（除非重跑旧版本的刷新证券池入口）。

## Open Questions

- 是否把「探针不可用 + 逐日探测全空」视为 `noMoreData` 的判定收紧（例如要求至少一次探针可用）？本次不做，留待单独评估，避免与现有「缺口续拉预算」语义冲突。
