## Why

停牌覆盖分类目前只在「增量更新」入口生效，其它会领取或重置日线任务的路径（刷新证券池、全量回填、断点停滞自愈、恢复执行）都会绕过它。2026-12-04 的 002717 与 688496 就是这样被处理掉的：12-03 17:40 断点停滞自愈把两者重置为 `pending`，12-04 09:19:57「刷新证券池」运行直接领取执行，缺口续拉因数据源空响应与探针失败判定「没有更多可取得数据」，把 `last_success_date` 从 `2026-10-12` / `2026-09-10` 推到 `2026-12-04`。

这与既有要求直接冲突：「停牌覆盖不永久移除任务」要求保留原断点、复牌后重新纳入真实缺口统计；「停牌覆盖任务清理不推进断点」要求清理 pending 时不改 `last_success_date`。同时，停牌日还被写成了「数据源缺失」缺口，污染 `data_quality_issues`（002717 一次写入 200 条，因上限截断到 `2026-10-20`）。

## What Changes

- **调度入口统一口径**：任何会重置或领取日线任务的路径（增量、全量、刷新证券池、重试失败、断点停滞自愈、中断恢复）在执行前 MUST 先按已确认停牌区间分类；`suspension_covered` 任务 MUST NOT 被置为 `pending`、MUST NOT 被执行，并 MUST 保留原 `last_success_date`。
- **断点停滞自愈增加停牌过滤**：自愈识别到断点停滞的证券后，若其缺口尾部被已确认停牌区间完全覆盖（且停复牌数据状态为 `ok`），MUST NOT 重置为 `pending`。
- **缺口续拉的断点推进增加停牌守卫**：`runDailyTask` 在「确认没有更多可取得数据」与「区间内无新增 bar」两个把断点推到最新交易日的出口前，若剩余区间 `[startDate, latestTradeDate]` 被已确认停牌区间完全覆盖且数据状态为 `ok`，MUST 保留原 `last_success_date`、MUST NOT 推进断点。
- **缺口记录区分停牌**：被已确认停牌区间覆盖的交易日 MUST NOT 记为「数据源缺失」缺口；停牌事实由停牌事件表承载，不写 K 线缺口。
- **自动修复已被误推进的断点**：服务启动时识别 `last_success_date` 晚于该证券库内最后一根原始日线的任务，若两者之间的交易日全部被已确认停牌区间覆盖且停复牌数据状态为 `ok`，把 `last_success_date` 修回最后一根日线日期（002717 → `2026-10-12`，688496 → `2026-09-10`）。修复 MUST 幂等，MUST NOT 删除 `data_quality_issues` 中已写入的历史缺口记录。
- 停复牌数据状态不是 `ok` 时，以上守卫与修复 MUST NOT 生效，保持现有保守口径（按真实缺口执行、断点按原语义推进）。

## Capabilities

### New Capabilities

（无）

### Modified Capabilities

- `market-suspension-tracking`: 新增「停牌覆盖分类适用于所有调度入口」要求，明确自愈重置、非增量调度与断点推进出口都必须排除 `suspension_covered` 任务；并把「缺口记录不得把停牌日记为数据源缺失」写入该能力。
- `market-data-sync`: 新增「所有调度启动前统一清理非真实缺口的 pending 任务」与「被停牌覆盖误推进的断点可自动修复」；修改「断点停滞的成功任务可自愈」（重置前排除停牌覆盖任务）与「日线任务支持缺口导航续拉」（`noMoreData` 与空 bar 出口在停牌覆盖时保留断点）。

## Impact

- 代码：`electron/services/marketDataSyncService.ts`（自愈、调度前清理、`runDailyTask` 断点守卫、`recordResumeGaps`、断点修复）、`electron/services/marketRepository.ts`（自愈查询、pending 清理与断点修复查询的复用）、`electron/services/marketSuspensionPolicy.ts`（暴露区间覆盖判定的复用入口）、`shared/types/index.ts`（如新增状态字段）。
- 数据：`sync_state.last_success_date` 不再被停牌覆盖任务推进，且已被误推进的断点会在启动时修回最后一根日线日期；`data_quality_issues` 不再产生停牌日的 `gap` 记录，历史记录保留不删。
- 页面：`MarketSyncStatus` 字段与「待补任务数 / 停牌覆盖任务数 / 停牌覆盖最早断点」口径不变，无需新增 UI。
- 测试：`tests/unit/marketSuspensionPolicy.test.ts`、`tests/unit/marketSync.test.ts`、`tests/unit/marketSuspensionSync.test.ts` 需要新增「自愈不重置覆盖任务」「刷新证券池不执行覆盖任务」「`noMoreData` 时停牌覆盖保留断点」「停牌日不记 gap」「误推进断点自动修复」用例。
