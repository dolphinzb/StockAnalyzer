## REMOVED Requirements

### Requirement: 停牌数据刷新成功后回退误置的 pending 任务

**Reason**: 用户要求停复牌刷新彻底脱离任务调度语义，刷新只维护停复牌数据本身，不再更新任务表；保留该补偿会造成「刷新停复牌数据」隐式修改同步任务的歧义。  
**Migration**: 不再自动回退 `pending` 任务。启动时因停牌数据 `stale` 被误置的任务，由用户通过增量更新继续补跑；页面只读统计仍展示停牌覆盖任务数与有效缺失首日，供判断是否继续增量。

## ADDED Requirements

### Requirement: 停复牌刷新不修改任务状态

系统 SHALL 保证 `market:suspension:refresh` 只维护停复牌数据与刷新元数据。无论刷新成功或失败，系统 MUST NOT 修改 `sync_state` 表中的任何任务记录，MUST NOT 启动调度器、排队任务或触发行情下载。已有由其它路径产生的 `pending / success / failed` 任务状态 MUST 保持不变。

#### Scenario: 刷新成功不改任务状态

- **WHEN** `sync_state` 中存在 `pending` 任务，且停复牌数据刷新成功、数据状态为 `ok`
- **THEN** 所有任务状态与断点保持不变，系统只更新停复牌事件与刷新元数据

#### Scenario: 刷新失败不改任务状态

- **WHEN** 停复牌数据刷新失败或数据状态不是 `ok`
- **THEN** 系统只记录刷新错误元数据，不修改任何任务状态

#### Scenario: 同步运行中刷新不改任务状态

- **WHEN** 同步控制状态为 `running` 或调度器正在运行时调用停复牌刷新
- **THEN** 系统按既有 single-flight 语义完成数据刷新，不修改任务状态、不干扰正在运行的同步
