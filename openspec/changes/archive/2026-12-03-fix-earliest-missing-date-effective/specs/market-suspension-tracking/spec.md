## ADDED Requirements

### Requirement: 系统计算停牌覆盖下的有效缺失首日

系统 SHALL 对每个真实缺口任务计算 `effectiveFirstMissingDate`：从 `firstMissingDate` 起沿交易日历前进，跳过被已确认停牌区间覆盖的交易日，取第一个未被覆盖且不晚于最新交易日的交易日。`effectiveFirstMissingDate` MUST 只用于缺失统计与页面展示，MUST NOT 替代 `firstMissingDate` 作为下载起点、写入范围或断点推进口径。

当停复牌数据状态不是 `ok` 时，`effectiveFirstMissingDate` MUST 等于 `firstMissingDate`，不得跳过任何交易日。当任务被标记为 `suspension_covered` 时，该任务 MUST NOT 产生 `effectiveFirstMissingDate`，MUST NOT 参与最早缺失日期统计。真实缺口任务若从 `firstMissingDate` 到最新交易日的每个交易日都被停牌区间覆盖，系统 MUST 将其视为分类错误并按 `suspension_covered` 处理。

#### Scenario: 复牌日等于最新交易日

- **WHEN** 某股票最后成功日为 `2026-12-01`，停牌区间为 `[2026-12-02, 2026-12-03)`，最新交易日为 `2026-12-03`
- **THEN** 该任务的 `firstMissingDate` 为 `2026-12-02`，`effectiveFirstMissingDate` 为 `2026-12-03`

#### Scenario: 长期停牌后复牌

- **WHEN** 某股票最后成功日为 `2026-10-12`，停牌区间为 `[2026-10-13, 2026-12-04)`，最新交易日为 `2026-12-04`
- **THEN** 该任务的 `firstMissingDate` 为 `2026-10-13`，`effectiveFirstMissingDate` 为 `2026-12-04`

#### Scenario: 缺失早于停牌首日

- **WHEN** 某股票最后成功日为 `2026-11-05`，停牌区间为 `[2026-11-10, 2026-11-24)`，最新交易日为 `2026-11-24`
- **THEN** `firstMissingDate` 与 `effectiveFirstMissingDate` 均为 `2026-11-06`

#### Scenario: 缺失区间夹带未覆盖交易日

- **WHEN** 某股票从 `2026-11-02` 起有两段停牌，分别为 `[2026-11-02, 2026-11-05)` 和 `[2026-11-10, 2026-11-24)`，最新交易日为 `2026-11-24`
- **THEN** `effectiveFirstMissingDate` 为 `2026-11-06`，即两段停牌之间第一个未被覆盖的交易日

#### Scenario: 停牌覆盖任务不产生有效缺失首日

- **WHEN** 某任务的缺失尾部从 `firstMissingDate` 到最新交易日全部被已确认停牌区间覆盖
- **THEN** 该任务标记为 `suspension_covered`，`effectiveFirstMissingDate` 为 `null`，不参与最早缺失日期统计

#### Scenario: 停复牌数据不可用时退化为原始缺失首日

- **WHEN** 停复牌数据状态为 `stale` 或 `unavailable`
- **THEN** 所有真实缺口任务的 `effectiveFirstMissingDate` 等于各自的 `firstMissingDate`
