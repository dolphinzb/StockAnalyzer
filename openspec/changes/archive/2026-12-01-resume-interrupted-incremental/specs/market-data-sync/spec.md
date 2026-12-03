## ADDED Requirements

### Requirement: 中断的增量任务可恢复

当 `sync_mode = incremental`、`missingLastSuccess = 0` 且存在 pending 日线任务时，系统 SHALL 将其视为可恢复的增量断点，`incremental()` MUST 允许启动，不得因 `countUnfinishedDailyTasks() > 0` 拒绝。系统 MUST 继续按真实缺口分类与批量预取执行，并在启动前清理不再属于真实缺口、但仍为 pending 的日线任务。清理 MUST 只改任务状态，MUST NOT 改变 `last_success_date` 或删除任务行。

当 `sync_mode` 为 `full`、`universe` 或 `null` 时，系统 MUST 保持现有校验：存在未完成日线任务或 `missingLastSuccess > 0` 时拒绝增量。运行中的互斥校验 MUST 保持现状。

#### Scenario: 增量 pending 任务恢复
- **WHEN** `sync_mode` 为 `incremental`，`missingLastSuccess` 为 0，且存在上次未完成的 pending 日线任务，用户点击「继续增量更新」
- **THEN** 系统允许启动 `incremental()`，按真实缺口重新置 pending 并执行批量预取，而不是拒绝或改走全量回填

#### Scenario: 全量模式 pending 仍拒绝增量
- **WHEN** `sync_mode` 为 `full`，且存在 pending 日线任务
- **THEN** 系统拒绝增量启动，提示先完成全量回填

#### Scenario: 全量任务缺少断点时拒绝增量
- **WHEN** 存在 `last_success_date` 为空的日线任务，`missingLastSuccess > 0`
- **THEN** 系统拒绝增量启动，即使 `sync_mode` 为 `incremental`

#### Scenario: 僵死 pending 任务被清理
- **WHEN** `sync_mode` 为 `incremental`，存在 pending 日线任务，但该任务已不在 `realGapTaskKeys` 中
- **THEN** 系统把该任务标记为 success，保留原 `last_success_date`，不写入行情数据

#### Scenario: 停牌覆盖任务清理不推进断点
- **WHEN** `sync_mode` 为 `incremental`，某 pending 任务属于 `suspension_covered`
- **THEN** 系统清除其 pending 状态，但保留原 `last_success_date`；复牌后仍按停牌分类重新进入真实缺口

#### Scenario: 运行中保持互斥
- **WHEN** 调度器正在运行
- **THEN** 系统 MUST 拒绝另一次增量启动，保持现有互斥提示
