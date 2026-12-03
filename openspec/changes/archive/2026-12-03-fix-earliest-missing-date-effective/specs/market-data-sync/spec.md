## MODIFIED Requirements

### Requirement: 系统支持手动触发的增量补跑

系统 SHALL 仅在用户调用 `market:sync:incremental` 时执行增量补跑。系统 MUST NOT 注册新库每日自动调度器，MUST NOT 自动执行增量。增量仅在全量回填完成后可用。对 `is_active = 1` 的每只证券的日线任务，起点 MUST 为 `last_success_date` 的下一个交易日，终点为最新交易日；如果任一必要任务的 `last_success_date` 为空，系统 MUST 拒绝启动并提示先执行全量回填。增量请求 SHALL 以 `last_success_date` 作为请求下界（锚点，包含在同一请求内），用于识别区间首日是否发生除权除息；请求下界 MUST NOT 由 `firstMissingDate` 前移推导，避免锚点落到停牌日。区间内发生除权除息时，系统 MUST 使用库内原始日线重算前复权因子，MUST NOT 为此补拉全历史数据。系统 MUST 按每只待补证券计算 `firstMissingDate`，并按已确认停牌区间把任务分类为真实缺口或 `suspension_covered`；对每个真实缺口任务，系统 MUST 计算 `effectiveFirstMissingDate`，即从 `firstMissingDate` 起沿交易日历跳过已确认停牌覆盖的交易日后的第一个交易日。全局最早缺失日期 MUST 取所有真实缺口任务 `effectiveFirstMissingDate` 的最小值，待补任务数 MUST 只统计真实缺口任务。被停牌覆盖的任务数、停牌覆盖最早断点与当日停复牌统计 SHALL 一并写入状态。

#### Scenario: 多日未更新后补跑

- **WHEN** 某证券最后成功日为 `2026-11-17`，最新交易日为 `2026-11-24`，用户点击“增量更新”
- **THEN** 系统从 `2026-11-18` 开始补到 `2026-11-24`（请求区间额外包含 `2026-11-17` 作为锚点用于因子合并）

#### Scenario: 不同股票从各自缺失日补

- **WHEN** 股票 A 最后成功日为 `2026-11-17`，股票 B 为 `2026-11-20`，最新交易日为 `2026-11-24`
- **THEN** 页面显示最早缺失日 `2026-11-18`，A 从 `2026-11-18` 补、B 从 `2026-11-21` 补

#### Scenario: 停牌导致的缺失不计入最早缺失日

- **WHEN** 股票 C 最后成功日为 `2026-11-09`，停牌起始日为 `2026-11-10`，此后持续停牌至最新交易日 `2026-11-24`
- **THEN** 系统把 C 标记为 `suspension_covered`，不把其 `2026-11-10` 计入 `earliestMissingDate` 和 `incrementalTaskCount`

#### Scenario: 复牌日等于最新交易日

- **WHEN** 股票 E 最后成功日为 `2026-12-01`，停牌区间为 `[2026-12-02, 2026-12-03)`，最新交易日为 `2026-12-03`
- **THEN** 系统把 E 计入真实缺口，`incrementalTaskCount` 加 1，但 `earliestMissingDate` 取 `2026-12-03`，不显示停牌日 `2026-12-02`

#### Scenario: 长期停牌后复牌

- **WHEN** 股票 F 最后成功日为 `2026-10-12`，停牌区间为 `[2026-10-13, 2026-12-04)`，最新交易日为 `2026-12-04`
- **THEN** 系统把 F 计入真实缺口，`earliestMissingDate` 取 `2026-12-04`，不显示停牌首日 `2026-10-13`

#### Scenario: 缺失早于停牌首日仍为真实缺口

- **WHEN** 股票 D 最后成功日为 `2026-11-05`，停牌起始日为 `2026-11-10`，最新交易日为 `2026-11-24`
- **THEN** D 的 `firstMissingDate` 为 `2026-11-06`，早于停牌首日，仍计入真实缺口，且 `effectiveFirstMissingDate` 与 `firstMissingDate` 相同

#### Scenario: 停牌期间夹带未覆盖交易日

- **WHEN** 某任务从 `firstMissingDate` 到最新交易日之间存在既不在停牌区间内、又没有原始日线的交易日
- **THEN** 系统不把该任务标记为 `suspension_covered`，仍计入真实缺口，并把 `effectiveFirstMissingDate` 取为该任务第一个未被停牌覆盖的交易日

#### Scenario: 锚点固定为最后成功日

- **WHEN** 某任务从停牌日开始的缺失被判定为真实缺口，执行增量补跑
- **THEN** 系统以该任务 `last_success_date` 作为请求下界，即使该日期不是 `firstMissingDate` 的前一交易日

#### Scenario: 复牌后重新纳入待补

- **WHEN** 某 `suspension_covered` 任务对应股票出现实际复牌日，缺失区间不再全部被停牌覆盖
- **THEN** 该任务恢复为真实缺口，按 `effectiveFirstMissingDate` 重新计入 `earliestMissingDate`，并计入 `incrementalTaskCount`

#### Scenario: 停复牌数据不可用时保守统计

- **WHEN** 停复牌数据未覆盖最新交易日或采集失败
- **THEN** 系统不把任何任务标记为 `suspension_covered`，`effectiveFirstMissingDate` 等于 `firstMissingDate`，按原有口径统计所有在市证券的缺失

#### Scenario: 没有缺失数据

- **WHEN** 所有在市证券的必要任务 `last_success_date` 都等于最新交易日
- **THEN** 系统不生成任务，页面显示“已是最新”

#### Scenario: 只有停牌覆盖任务

- **WHEN** 所有待补任务均被已确认停牌区间覆盖
- **THEN** `earliestMissingDate` 为 `null`，`incrementalTaskCount` 为 `0`，`suspensionCoveredTaskCount` 大于 `0`

#### Scenario: 未完成全量回填时拒绝增量

- **WHEN** 存在必要任务没有 `last_success_date`
- **THEN** 系统拒绝启动增量，提示用户先完成全量回填

#### Scenario: 退市证券跳过增量

- **WHEN** 增量任务扫描到 `is_active = 0` 的证券
- **THEN** 系统不为其生成日线任务

#### Scenario: 不自动执行增量

- **WHEN** 应用启动或日期到达收盘后
- **THEN** 系统不自动创建或执行增量任务，等待用户点击“增量更新”

#### Scenario: 增量除权重标定不额外拉全历史

- **WHEN** 增量区间内检测到除权除息事件
- **THEN** 系统基于库内已有原始日线重算全历史前复权因子，不再向数据源发起全历史请求

### Requirement: 同步状态可查询

系统 SHALL 通过 `market:sync:status` 向渲染进程返回 `MarketSyncStatus`，包含 `state / mode / total / pending / running / success / failed / earliestMissingDate / latestTradeDate / incrementalTaskCount / currentTaskKey / currentStockCode / currentStockName / lastError / updatedAt / suspendedCount / newlySuspendedCount / resumedCount / suspensionCoveredTaskCount / suspensionCoveredEarliestDate / suspensionDataState / suspensionDataUpdatedAt`。其中 `earliestMissingDate` MUST 取所有真实缺口任务 `effectiveFirstMissingDate` 的最小值，MUST NOT 取 `firstMissingDate` 的最小值，也 MUST NOT 包含停牌覆盖任务；`incrementalTaskCount` MUST 只统计真实缺口任务；`suspensionCoveredTaskCount` 与 `suspensionCoveredEarliestDate` MUST 描述被停牌覆盖而排除的任务；`suspensionDataState` MUST 取 `ok / stale / unavailable` 之一；`suspensionDataUpdatedAt` MUST 为最近一次成功采集时间或 `null`。

#### Scenario: 查询同步状态

- **WHEN** 渲染进程请求 `market:sync:status`
- **THEN** 系统返回基于 `sync_state`、`meta.sync_control_state` 与停牌事件聚合的状态

#### Scenario: 存在失败任务

- **WHEN** `sync_state` 中存在 `failed` 任务
- **THEN** 查询结果包含失败数量、最近一条失败错误信息和当前状态

#### Scenario: 最早缺失日期跳过停牌日

- **WHEN** 某真实缺口任务的停牌区间覆盖 `2026-12-02`，复牌日为最新交易日 `2026-12-03`
- **THEN** 返回的 `earliestMissingDate` 为 `2026-12-03`

#### Scenario: 只有停牌覆盖任务

- **WHEN** 所有待补任务都被已确认停牌区间覆盖
- **THEN** 返回的 `earliestMissingDate` 为 `null`、`incrementalTaskCount` 为 `0`，同时返回大于 `0` 的 `suspensionCoveredTaskCount` 和对应最早断点

#### Scenario: 停复牌数据不可用

- **WHEN** 停复牌数据状态为 `stale` 或 `unavailable`
- **THEN** 返回的缺失统计按原有口径包含停牌股，`earliestMissingDate` 等于真实缺口任务的最小 `firstMissingDate`，并返回对应的数据状态与最近成功采集时间
