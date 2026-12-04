## ADDED Requirements

### Requirement: 所有调度启动前统一清理非真实缺口的 pending 任务

系统 SHALL 在启动行情库调度器之前，按停复牌覆盖分类重新确认 pending 日线任务：增量补跑、中断增量续跑、刷新证券池、重试失败以及任何后续新增入口 MUST 遵循该口径。只有 `realGapTaskKeys` 中的任务允许保持或置为 `pending`；被分类为 `suspension_covered` 的任务 MUST 被置为 `success`，MUST 保留 `last_success_date`，MUST NOT 被调度器领取，MUST NOT 发起任何行情请求。

`sync_mode = full` 的全量回填与全量续跑 MUST NOT 因停牌覆盖跳过任务（用户显式重下历史的语义不能被静默改变），其断点安全由「缺口续拉断点守卫」保证。

停复牌数据状态不是 `ok` 时，系统 MUST NOT 因停牌原因清理或排除任何任务。

#### Scenario: 刷新证券池启动前清理遗留 pending

- **WHEN** `sync_state` 中存在上次运行遗留的 pending 日线任务，该任务当前被判定为 `suspension_covered`，用户点击「刷新证券池」
- **THEN** 系统在启动调度前把该任务置为 `success` 并保留其 `last_success_date`，调度器不领取该任务，不发起行情请求

#### Scenario: 中断增量续跑启动前清理

- **WHEN** `sync_mode` 为 `incremental`，上一次运行中断后留下 pending 的停牌覆盖任务，用户点击「继续增量更新」
- **THEN** 系统在启动调度前清理该任务，断点保持不变

#### Scenario: 全量回填不跳过覆盖任务

- **WHEN** `sync_mode` 为 `full`，某 pending 日线任务被判定为 `suspension_covered`
- **THEN** 系统仍执行该任务（重下历史），但缺口续拉命中停牌守卫时不推进断点

#### Scenario: 停复牌数据不可用时保守保留

- **WHEN** 停复牌数据状态为 `stale` 或 `unavailable`
- **THEN** 系统不清理任何 pending 任务，按原有真实缺口口径继续调度

### Requirement: 被停牌覆盖误推进的断点可自动修复

系统 SHALL 在同步服务启动时识别 `last_success_date` 晚于该证券库内最后一根原始日线的在市日线任务。仅当 `(最后一根日线日期, last_success_date]` 之间的交易日全部被已确认停牌区间覆盖，且停复牌数据状态为 `ok` 时，系统 SHALL 把该任务的 `last_success_date` 修复为库内最后一根原始日线的日期。

修复 MUST 幂等：修复后 `last_success_date` 等于最后一根日线日期，不得再次进入候选。修复 MUST NOT 写入、修改或删除任何行情数据，MUST NOT 删除 `data_quality_issues` 中已写入的缺口记录。停复牌数据状态不是 `ok`，或缺失区间未被停牌区间完全覆盖时，系统 MUST NOT 修复，MUST 保持原断点。

#### Scenario: 长期停牌股断点被误推进后自动修复

- **WHEN** 某股票 `last_success_date = 2026-12-04`，库内最后一根日线为 `2026-10-12`，停牌区间为 `[2026-10-13, 未复牌)`，停复牌数据状态为 `ok`
- **THEN** 服务启动后该任务的 `last_success_date` 被修复为 `2026-10-12`，并记录修复日志

#### Scenario: 修复保留历史缺口记录

- **WHEN** 某任务被修复断点，且此前已写入停牌日的 `gap` 记录
- **THEN** `data_quality_issues` 中这些记录保持不变，不被删除或改写

#### Scenario: 非停牌原因不修复

- **WHEN** 某任务 `last_success_date = 2026-12-04`，库内最后一根日线为 `2026-11-01`，但该区间没有已确认停牌区间覆盖
- **THEN** 系统不修复该断点，保持原值并交由正常续拉处理

#### Scenario: 停复牌数据不可用时不修复

- **WHEN** 停复牌数据状态为 `stale` 或 `unavailable`
- **THEN** 系统不修复任何断点

#### Scenario: 修复幂等

- **WHEN** 某任务已修复完成，服务再次启动
- **THEN** 该任务不再进入候选，`last_success_date` 不再变化

## MODIFIED Requirements

### Requirement: 日线任务支持缺口导航续拉

系统 SHALL 在日线响应为空或早于请求终点时就地续拉，直到追平最新交易日或耗尽预算。续拉请求的起点 MUST 是「有数据的交易日」：日线响应为空时，系统 SHALL 使用日期探针得到 `cursor` 之后第一个有数据的交易日并以其为起点；若该日搜狐仍返回空，系统 SHALL 把探针指针推进到下一个候选日期。系统 MUST NOT 通过在起点之前回退若干天来规避空响应。追平判定 MUST 以「响应最后一根日线等于最新交易日」为准；对于历史交易日，续拉起点等于最新交易日时系统 SHALL 再请求一次，MUST NOT 因起点与终点重合而跳过该日。当最新交易日为本地当天、本地时间早于 17:00 且续拉游标已顶到该交易日时，系统 MUST 在发起单日请求之前结束续拉，MUST NOT 为该日发送请求，也 MUST NOT 因该请求失败而标记任务失败。单只证券的单次任务 SHALL 受续拉请求次数预算与逐日降级窗口预算约束；退市证券（`is_active = 0`）MUST NOT 进入续拉。

在把 `last_success_date` 推进到请求终点之前，系统 SHALL 先判定该任务缺失尾部 `[nextTradingDay(last_success_date), latestTradeDate]` 是否已被已确认停牌区间完全覆盖：命中且停复牌数据状态为 `ok` 时，系统 MUST 保留原 `last_success_date`，MUST NOT 记录该区间内的缺口，也 MUST NOT 把该证券的停牌日标记为数据源缺失。该判定 MUST 同时适用于「区间内没有任何 bar」与「探针确认没有更多可取得数据」两个推进出口，且 MUST 对全量回填与增量补跑保持同一口径。

#### Scenario: 跨缺口续拉
- **WHEN** 某证券请求 `[20180814, 最新交易日]` 返回空
- **THEN** 系统以探针给出的第一个有数据交易日（如 `2018-09-12`）为起点再次请求搜狐，并把响应写入

#### Scenario: 探针日搜狐仍为空
- **WHEN** 探针给出的日期东方财富有数据但搜狐返回空（如 `510090 / 2018-09-10`）
- **THEN** 系统把指针推进到探针轴上的下一个日期，不重复请求同一天，也不因该日为空而判定任务失败

#### Scenario: 追平后结束
- **WHEN** 某次续拉响应的最后一行等于最新交易日
- **THEN** 系统停止续拉，把 `last_success_date` 推进到该日

#### Scenario: 起点与历史最新交易日重合仍需请求
- **WHEN** 续拉起点恰好等于最新交易日，且该交易日不是本地当天（例如上一根日线就是前一交易日，而最新交易日为上一交易日）
- **THEN** 系统仍对该日发起一次请求，只有确认该日无数据后才结束续拉

#### Scenario: 17:00 前跳过当天单日请求
- **WHEN** 最新交易日为本地当天，本地时间早于 17:00，且续拉游标已顶到该交易日
- **THEN** 系统 MUST NOT 对该交易日发起单日请求，直接结束续拉，断点保留在最后一个有数据的交易日，任务不标记为失败

#### Scenario: 17:00 后当天仍按原语义请求
- **WHEN** 最新交易日为本地当天，本地时间为 17:00 或之后，且续拉游标已顶到该交易日
- **THEN** 系统仍对该交易日发起一次请求，按响应结果决定结束续拉或推进断点

#### Scenario: 当日行情尚未发布
- **WHEN** 最新交易日为本地当天，本地时间为 17:00 或之后，且搜狐与日期探针都还没有当天数据
- **THEN** 系统 MUST NOT 记录该日为缺口，MUST NOT 推进 `last_success_date`（保持前一交易日），等待用户下次运行

#### Scenario: 确认没有更多可取得数据
- **WHEN** 日期探针确认缺口之后已无任何有数据的交易日，且该缺失尾部未被已确认停牌区间完全覆盖（如已终止交易）
- **THEN** 系统为剩余区间记录缺口，并把断点推进到最新交易日，避免每次运行重复探测同一缺口

#### Scenario: 停牌覆盖时保留断点
- **WHEN** 探针或逐日探测确认缺口之后没有更多数据，但缺失尾部全部落在已确认停牌区间内
- **THEN** 系统保留原 `last_success_date`，不推进断点，也不为该区间写入数据缺口记录

#### Scenario: 预算耗尽
- **WHEN** 单只证券的续拉请求次数或逐日探测窗口超过预算仍未追平最新交易日
- **THEN** 系统停止续拉，为剩余区间记录缺口并保留断点，任务不标记为失败

### Requirement: 断点停滞的成功任务可自愈

同步服务启动时 SHALL 识别断点停滞的日线任务：`data_kind = 'raw_daily'`、`status = 'success'`、`last_success_date` 落后最新交易日超过阈值，且库内该证券最后一根日线日期等于 `last_success_date`。识别范围 MUST 仅包含在市证券（`is_active = 1`）；退市证券的最后一根日线本就停在退市日，MUST NOT 被重置。命中的任务 SHALL 被置为 `pending` 并保留原 `last_success_date`，由下一次「开始/继续」执行续拉补齐；系统 MUST NOT 清空断点，MUST NOT 删除已写入的日线、因子或派生周期。

在把命中的任务置为 `pending` 之前，系统 SHALL 先按停牌覆盖分类剔除缺失尾部已完全被已确认停牌区间覆盖的证券：这些证券 MUST NOT 被重置为 `pending`，MUST 保持原 `status` 与 `last_success_date`。停复牌数据状态不是 `ok` 时，系统 MUST NOT 剔除任何证券，保持原自愈行为。

#### Scenario: 启动时自愈卡死任务
- **WHEN** 某基金 `last_success_date = 2018-08-13`、库内最后一根日线也是 `2018-08-13`，而最新交易日为 `2026-12-02`
- **THEN** 服务启动后该任务变为 `pending`，用户点击「开始/继续」时从 `2018-08-13` 之后续拉补齐

#### Scenario: 已追平任务不被重置
- **WHEN** 某任务的 `last_success_date` 等于最新交易日
- **THEN** 系统保持其 `success` 状态，不重复置为 `pending`

#### Scenario: 自愈不删除数据
- **WHEN** 自愈把任务置为 `pending`
- **THEN** 该证券已有的 `kline_daily_raw`、`adjust_factors` 与派生周期保持不变

#### Scenario: 停牌覆盖任务不被自愈重置
- **WHEN** 某股票 `last_success_date = 2026-10-12`，停牌区间为 `[2026-10-13, 未复牌)`，最新交易日为 `2026-12-04`，停复牌数据状态为 `ok`
- **THEN** 服务启动后该任务保持 `success` 与 `last_success_date = 2026-10-12`，不被置为 `pending`

#### Scenario: 停复牌数据不可用时仍按原口径自愈
- **WHEN** 停复牌数据状态为 `stale` 或 `unavailable`，某任务命中断点停滞条件
- **THEN** 系统仍把该任务置为 `pending`，不做停牌覆盖剔除
