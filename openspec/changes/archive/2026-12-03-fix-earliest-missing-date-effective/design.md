## Context

“最早缺失日期”当前由两段逻辑拼成：

1. `summarizeIncrementalTasks()` 遍历分类结果，维护 `earliestLastSuccess = MIN(last_success_date)`，只统计真实缺口任务；
2. `MarketSyncService.getStatus()` 再执行 `nextTradingDay(earliestLastSuccess)`，得到 `earliestMissingDate`。

这两步等价于“真实缺口任务 `firstMissingDate` 的最小值”。问题在于 `firstMissingDate` 是**断点后的第一个交易日**，可能落在已确认停牌区间内：

- 000698：`last_success_date = 2026-12-01`，停牌 `[2026-12-02, 2026-12-03)`，最新交易日 `2026-12-03`。任务因复牌日缺数据被判为真实缺口，`firstMissingDate = 2026-12-02`，页面显示 12-02，而 12-02 本就不该有行情。
- 长期停牌股复牌：`firstMissingDate` 可能是数月前的停牌首日，展示上完全失真。

分类逻辑本身正确：只要缺口尾部没有全部被停牌覆盖，就必须算真实缺口，否则会隐藏复牌后的漏数据。缺的是“展示用的有效缺失首日”。

另一个相关约束：增量请求的**请求下界**必须是 `last_success_date`（有真实 bar 的一天），因为因子推导要拿它和区间首日比较来判断除权除息。现在这个下界由 `previousTradingDay(firstMissingDate)` 间接得到，依赖 `firstMissingDate = nextTradingDay(last_success_date)` 这一恒等关系。一旦把起点改成有效缺失首日，`previousTradingDay` 可能落到停牌日，锚点失效。

## Goals / Non-Goals

**Goals:**

- `earliestMissingDate` 显示“真实缺口任务中第一个真正需要补数据的交易日”，跳过已确认停牌覆盖的交易日。
- 保持任务分类、待补任务数、停牌覆盖统计、断点推进与下载写入范围完全不变。
- 把请求锚点从“隐式前移一个交易日”改为显式 `last_success_date`，消除对“前一日有 bar”的假设。
- 停复牌数据非 `ok` 时行为与现状一致（保守口径，不跳过任何日期）。

**Non-Goals:**

- 不改变 `firstMissingDate` 的定义与用途（断点起点、`newBars` 过滤下界、任务重置）。
- 不把批量预取/写库起点改为有效缺失首日（停牌日无 bar，写入结果本就等价；改为有效日期只会扩大分桶跨度）。
- 不修改停复牌采集、复权因子算法、K 线表结构或 IPC 契约字段名。
- 不新增页面字段或文案；“真实最早缺失日期”标签保持不变。

## Decisions

### D1. 在分类层新增 `effectiveFirstMissingDate`，而不是在展示层临时计算

**选择**：在 `marketSuspensionPolicy.ts` 中新增纯函数：

```ts
export function firstUncoveredTradingDay(
  calendar: readonly string[],
  intervals: readonly SuspensionInterval[],
  from: string,
  to: string
): string | null
```

算法：

1. 用二分查找定位 `from` 在 `calendar` 中的下标（`from` 一定来自日历）。
2. 维护停牌区间游标（区间已按起点升序、无重叠合并）。
3. 从 `from` 开始逐交易日前进，最多到 `to`；每个日期推进区间游标直到区间可能覆盖它。
4. 返回第一个不被任何区间覆盖的交易日；全部被覆盖则返回 `null`。

**理由**：`ClassifiedIncrementalTask` 已经有区间上下文，在此处计算可以复用同一份合并区间，避免在汇总层重复构建；同时便于单测覆盖“跨多段停牌”“复牌日边界”等场景。

**替代方案**：

- 在 `summarizeIncrementalTasks` 里用 SQL 展开日历：查询复杂，且无法处理多段区间，拒绝。
- 在 `getStatus` 里对最终 `earliestMissingDate` 单独修正：只能修正全局最小值，无法处理“最小值任务被覆盖、次小值任务才是真实最早”的情况，拒绝。

### D2. 分类结果的字段语义

**选择**：`ClassifiedIncrementalTask` 增加 `effectiveFirstMissingDate: string | null`：

| 情况 | `firstMissingDate` | `effectiveFirstMissingDate` |
|---|---|---|
| 无 `last_success_date` | null | null |
| 已追平（`firstMissingDate > latest`） | null | null |
| `suspension_covered` | 停牌首日 | null（不参与统计） |
| 真实缺口 | 断点下一交易日 | 跳过停牌覆盖后的首个交易日 |
| 停复牌数据非 `ok` | 断点下一交易日 | 等于 `firstMissingDate`（区间为空，函数直接返回 `from`） |

真实缺口下若函数返回 `null`（理论上不可能，因为尾部未被全覆盖），兜底使用 `firstMissingDate`，保证不产生新的空值分支。

### D3. 汇总字段替换而非并存

**选择**：`MarketIncrementalSummary` 用 `earliestGapStart: string | null` 替换 `earliestLastSuccess`；同时新增 `anchorByTaskKey: Record<string, string>`，只记录真实缺口任务的 `last_success_date`。

- 汇总循环里：`earliestGapStart = MIN(effectiveFirstMissingDate)`。
- `gapStartByTaskKey` 保持 `firstMissingDate`，用于 `newBars` 过滤与批量起点。
- `anchorByTaskKey` 供批量预取显式传锚点。

**理由**：避免 `earliestLastSuccess` 与 `earliestGapStart` 两个相似字段并存导致误用；已确认该字段仅在 `getStatus` 与一处单测中使用，替换成本低。

**替代方案**：保留 `earliestLastSuccess` 并新增 `earliestGapStart`。多一个语义相近字段，后续维护容易取错，拒绝。

### D4. 状态层直接使用汇总值，不再二次推导

**选择**：`getStatus` 中：

```ts
earliestMissingDate = latest ? summary.earliestGapStart : null;
```

删除 `nextTradingDay(earliestLastSuccess)` 及其 `<= latest` 判断。`effectiveFirstMissingDate` 本身已保证 `<= latest`。

### D5. 锚点显式化：`anchorDate = last_success_date`

**选择**：

- `SohuBatchTaskInput` 增加 `anchorDate: string`；`buildSohuBatchPlans` 以 `anchorDate` 作为 `requestStartDate` 分桶。若 `anchorDate` 缺失或晚于 `firstMissingDate`，回退 `previousTradingDay(firstMissingDate) ?? firstMissingDate`。
- `prefetchIncrementalBars` 从 `summary.anchorByTaskKey` 取锚点组装任务。
- 单股 `runTask`：`requestStartDate = task.lastSuccessDate`；若该日期不在日历（异常数据），回退 `previousTradingDay(startDate) ?? startDate`。

**理由**：`last_success_date` 是“确实有 bar 的最后一天”，是因子比较唯一可靠的基准；显式传递后不再依赖两个函数的互逆关系。

**替代方案**：继续用 `previousTradingDay(新起点)`。当前起点是 `firstMissingDate` 时恰好等价，但一旦后续把起点改为有效日期就会落到停牌日，属于定时炸弹，拒绝。

### D6. 写库起点与断点推进保持不变

**选择**：`startDate` 仍为 `firstMissingDate`，`newBars` 仍过滤 `>= startDate`。

**理由**：被停牌覆盖的日期没有 bar，写入集合与使用 `effectiveFirstMissingDate` 完全一致；不改动可以减少对批量预取、断点推进、周/月派生重建的回归面。`effectiveFirstMissingDate` 明确定义为**展示统计专用**。

### D7. 性能与缓存

**选择**：有效缺失首日计算只发生在 `summarizeIncrementalTasks()` 内，沿用现有 `(latestTradeDate, sync_state 修订号, suspension_events 修订号, 停牌数据状态)` 缓存。计算量为“真实缺口任务数 × 被跳过的停牌交易日数”，正常情况每任务跳过 0~1 天，长停牌最多数十天；不新增 SQL，不读 K 线。

## Risks / Trade-offs

- **两个日期概念被误用** → 字段命名区分 `firstMissingDate`（断点起点）与 `effectiveFirstMissingDate`（展示），两者都加注释；`gapStartByTaskKey` 保持原名，新增 `anchorByTaskKey` 明确用途；单测断言两者在停牌场景下不同。
- **汇总缓存未失效导致显示滞后** → 现有缓存键已包含 `suspension_events` 修订号与停牌数据状态，停牌事件关闭（复牌）会触发重算；无需新增失效条件。
- **`earliestLastSuccess` 删除破坏既有断言** → `tests/unit/marketSuspensionService.test.ts` 改为断言 `earliestGapStart`；`tests/unit/marketSync.test.ts` 增加 effective 字段断言。
- **停复牌数据 `stale` 时口径跳变** → 数据非 `ok` 时区间为空，函数返回 `firstMissingDate`，与现状完全一致；页面已有过期提示。
- **长期停牌复牌当天仍显示复牌日** → 这是预期行为：复牌日应当有数据，属于真实缺口；收盘后跑增量即消失。
- **锚点改为 `last_success_date` 后请求区间变长**（长停牌股）→ 停牌期间无 bar，返回数据量很小；批量分桶会退化为单票一桶，但正确性优先，且此类股票数量极少。
- **全量回填路径未使用锚点参数** → 全量回填本就从固定起始日拉取，不涉及增量锚点；`buildSohuBatchPlans` 只在增量预取调用。

## Migration Plan

1. 纯代码变更，无数据库迁移。
2. 发布后首次状态轮询即按新口径计算；无需用户操作。
3. 回滚：还原代码即可恢复旧展示值；`sync_state`、`suspension_events` 与 K 线数据不受影响。
4. 回归验证顺序：先跑 `marketSuspensionPolicy` 单测（纯函数），再跑 `marketSync` 汇总测试，最后手工核对 000698 的页面值从 12-02 变为 12-03。

## Open Questions

- 页面是否需要同时展示“停牌覆盖最早断点”以解释差异：现状已展示 `suspensionCoveredEarliestDate`，本轮不改；若用户仍困惑可后续单独评估。
- 是否需要在日志中输出 `firstMissingDate → effectiveFirstMissingDate` 的跳过记录：默认只记录汇总数量，避免 1 秒轮询刷日志；调试时可用单测覆盖。
