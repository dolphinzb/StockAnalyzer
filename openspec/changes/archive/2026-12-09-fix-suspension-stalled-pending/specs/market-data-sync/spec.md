## ADDED Requirements

### Requirement: 停牌数据刷新成功后回退误置的 pending 任务

系统 SHALL 在停复牌数据刷新成功且数据状态为 `ok` 后，将当前为 `pending`、且缺失尾部已被已确认停牌区间完全覆盖的日线任务恢复为 `success`。系统 MUST 保持 `last_success_date` 不变，MUST NOT 修改其它 pending 任务，MUST NOT 启动同步调度。若同步控制状态不是 `idle` 或调度器正在运行，系统 MUST NOT 执行该回退。

#### Scenario: 停牌数据刷新后回退误置 pending

- **WHEN** 启动时因停牌数据为 `stale`，某停牌覆盖任务被自愈置为 `pending`，随后停牌刷新成功且数据状态为 `ok`
- **THEN** 该任务恢复为 `success` 且 `last_success_date` 不变，其它 pending 任务保持不变

#### Scenario: 刷新失败不回退

- **WHEN** 停复牌数据刷新失败或刷新后数据状态不是 `ok`
- **THEN** 系统不执行任何任务状态回退

#### Scenario: 同步运行中跳过回退

- **WHEN** 停复牌数据刷新成功，但同步控制状态不是 `idle` 或调度器正在运行
- **THEN** 系统跳过回退，不修改任何任务状态
