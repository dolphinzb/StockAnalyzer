## ADDED Requirements

### Requirement: 真实待补任务明细可查询

系统 SHALL 提供无入参只读查询 `market:sync:pending-tasks`，返回全部真实缺口任务明细。明细口径 MUST 与 `market:sync:status` 的 `incrementalTaskCount` 保持一致：只包含在市证券的日线真实缺口任务，MUST 排除被已确认停牌区间覆盖的任务，MUST 排除没有 `last_success_date` 的任务。每条明细 MUST 包含 `taskKey`、`stockCode`、`stockName`、`securityType`、`lastSuccessDate` 与 `firstMissingDate`，其中 `securityType` MUST 取 `STOCK / FUND` 之一或 `null`。明细 MUST 按证券类型分组排序：股票（`STOCK`）在前、基金（`FUND`）在后；组内按 `lastSuccessDate` 升序，相同日期按 `stockCode` 升序。该查询 MUST NOT 发起网络请求、生成任务或启动同步调度；查询异常时 MUST 返回空数组并记录日志，MUST NOT 抛出未处理异常。

#### Scenario: 查询待补任务明细

- **WHEN** 渲染进程调用 `market:sync:pending-tasks`
- **THEN** 系统返回明细数组，元素包含证券代码、名称、类型、最后一次成功日期与缺失起始日

#### Scenario: 股票在前基金在后

- **WHEN** 查询结果同时包含股票和基金的待补任务
- **THEN** 所有股票明细排在基金明细之前，组内按 `lastSuccessDate` 升序、相同日期按 `stockCode` 升序

#### Scenario: 明细数量与状态一致

- **WHEN** `market:sync:status` 返回 `incrementalTaskCount = K`
- **THEN** `market:sync:pending-tasks` 返回的明细条数为 `K`

#### Scenario: 停牌覆盖任务不出现

- **WHEN** 某任务的缺失尾部被已确认停牌区间覆盖
- **THEN** 该任务不出现在明细结果中

#### Scenario: 无待补任务

- **WHEN** 所有在市证券都已追平最新交易日
- **THEN** 查询返回空数组

#### Scenario: 明细查询只读

- **WHEN** 渲染进程多次调用 `market:sync:pending-tasks`
- **THEN** 任务状态、断点与同步控制状态不发生变化，且不产生网络请求

#### Scenario: 查询异常兜底

- **WHEN** 同步服务或行情库在查询期间不可用
- **THEN** 通道返回空数组并记录错误日志，渲染进程收到可处理的返回值而不是未处理异常
