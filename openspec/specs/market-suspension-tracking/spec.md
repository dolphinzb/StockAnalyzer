# Spec: 停复牌事件跟踪

**Capability**: market-suspension-tracking  
**Status**: Active  
**Last Updated**: 2026-12-04

## Purpose

本规格定义停复牌事件的采集与持久化、停牌区间的判定、当日停复牌状态计算、缺失覆盖分类、数据源不可用时的保守回退以及当日停复牌状态查询。停牌事实 MUST 来自明确提供停牌起止日期的数据源，MUST NOT 由 K 线缺失或零成交推断。
## Requirements
### Requirement: 系统采集并持久化已确认停复牌事件

系统 SHALL 从提供明确停牌起止日期的停复牌数据源获取事件，MUST NOT 仅根据 K 线缺失、成交量为零或现价为空推断停牌。系统 MUST 使用东方财富数据中心的停复牌信息作为内置数据源，按交易日获取代码、名称、停牌时间、停牌截止时间、预计复牌时间、停牌原因与所属市场，并写入 `market_data.db` 的停牌事件表。事件 MUST 以 `(stock_code, suspend_date)` 保证幂等；重复采集 MUST 更新预计复牌时间、停牌原因与更新时间，MUST NOT 产生重复事件。

#### Scenario: 采集指定交易日的停复牌事件
- **WHEN** 系统刷新最新交易日的停复牌数据
- **THEN** 系统从数据源获取该日期的停复牌记录，并把每条记录写入停牌事件表

#### Scenario: 重复采集幂等
- **WHEN** 同一股票同一停牌起始日被重复采集
- **THEN** 停牌事件表中仍只有一条记录，预计复牌时间、原因和更新时间被更新

#### Scenario: 不以缺失或零成交推断停牌
- **WHEN** 某股票没有日线数据或实时成交量为零，但停复牌数据源没有该股票的停牌记录
- **THEN** 系统不把该股票标记为已确认停牌

### Requirement: 系统按已确认停牌区间计算当日停复牌状态

系统 SHALL 把停牌事件视为半开区间 `[suspend_date, actual_resume_date)`；`actual_resume_date` MUST 由数据源明确复牌记录或复牌后首根有效日线确定，预计复牌时间 MUST NOT 单独用于关闭停牌区间。数据源给出的“停牌截止时间” MUST 按最后一个停牌日（含）处理，实际复牌日取其后首个交易日；若数据源直接给出明确复牌日，则优先使用明确复牌日。当日状态 MUST 以最新交易日为准。系统 SHALL 计算当日停牌、当日新增停牌与当日复牌：当日停牌为最新交易日落在停牌区间内；当日新增停牌为当日停牌且上一交易日未停牌；当日复牌为上一交易日停牌且当日不在停牌区间内，并且当日已有有效日线或数据源明确复牌记录。

#### Scenario: 停牌持续中
- **WHEN** 某股票停牌起始日为 `2026-11-10`，截至最新交易日 `2026-11-24` 没有复牌记录或有效日线
- **THEN** 系统把该股票计入当日停牌，停牌区间持续有效

#### Scenario: 当日新增停牌
- **WHEN** 某股票在最新交易日处于停牌区间，且上一交易日不在停牌区间
- **THEN** 系统把该股票计入当日新增停牌

#### Scenario: 当日复牌
- **WHEN** 某股票上一交易日仍在停牌区间，最新交易日离开停牌区间并出现有效日线或明确复牌记录
- **THEN** 系统关闭该停牌区间，并把该股票计入当日复牌

#### Scenario: 预计复牌不关闭区间
- **WHEN** 预计复牌日期已到，但数据源没有明确复牌记录且没有出现有效日线
- **THEN** 系统仍将该股票视为停牌中，不标记为复牌

### Requirement: 停牌覆盖判定以缺失首日为起点

系统 SHALL 对每只在市证券计算 `firstMissingDate = nextTradingDay(last_success_date)`。仅当 `firstMissingDate` 不晚于最新交易日，且从 `firstMissingDate` 到最新交易日之间的每个交易日都被已确认停牌区间覆盖时，系统 SHALL 把该任务标记为 `suspension_covered`。`firstMissingDate` 早于停牌首日，或缺失区间内存在未被停牌区间覆盖的交易日时，系统 MUST NOT 标记为 `suspension_covered`，MUST 将该任务计入真实缺口。

#### Scenario: 缺失首日恰为停牌首日
- **WHEN** 某股票最后成功日为 `2026-11-09`，停牌起始日为 `2026-11-10`，此后持续停牌至最新交易日
- **THEN** 该股票的 `firstMissingDate` 为 `2026-11-10`，被标记为 `suspension_covered`

#### Scenario: 缺失早于停牌首日
- **WHEN** 某股票最后成功日为 `2026-11-05`，停牌起始日为 `2026-11-10`，最新交易日为 `2026-11-24`
- **THEN** `firstMissingDate` 为 `2026-11-06`，早于停牌首日，该任务仍计入真实缺口

#### Scenario: 缺失区间夹带未覆盖交易日
- **WHEN** 某股票从 `2026-11-10` 起停牌，但缺失区间内存在一个既不在停牌区间内、又没有原始日线的交易日
- **THEN** 该任务不标记为 `suspension_covered`，仍计入真实缺口

#### Scenario: 停牌覆盖不永久移除任务
- **WHEN** 某任务被标记为 `suspension_covered` 后该股票复牌
- **THEN** 系统保留原断点，并在复牌后重新把该股票纳入增量补跑与真实缺口统计

### Requirement: 停牌覆盖任务在所有执行路径上保留断点且不写入数据缺口

系统 MUST 对分类为 `suspension_covered` 的日线任务在所有执行路径上保留原 `last_success_date`：不得因缺口续拉、探针判定、自愈重置或任何调度入口的执行而把断点推进到最新交易日。系统 MUST NOT 向该证券请求行情数据。

当任务缺失尾部 `[nextTradingDay(last_success_date), latestTradeDate]` 已被已确认停牌区间完全覆盖时，系统 MUST NOT 把该区间内被覆盖的交易日写入 `data_quality_issues` 的缺口记录；停牌事实由停牌事件表承载，MUST NOT 以「数据源缺失」或「两源均无」的形式记录。

停复牌数据状态不是 `ok` 时，系统 MUST 保持原有口径：不排除任何任务、按常规语义推进断点并记录缺口。

#### Scenario: 探针确认无更多数据但缺失尾部被停牌覆盖

- **WHEN** 某股票停牌区间为 `[2026-10-13, 未复牌)`，`last_success_date` 为 `2026-10-12`，最新交易日为 `2026-12-04`，缺口续拉未取得任何新 bar
- **THEN** 系统保留 `last_success_date = 2026-10-12`，不把断点推进到 `2026-12-04`，且不写入 `2026-10-13` 起的缺口记录

#### Scenario: 区间内无任何 bar 且缺失尾部被停牌覆盖

- **WHEN** 某任务的请求区间返回 0 根日线，而其缺失尾部全部落在已确认停牌区间内
- **THEN** 系统按停牌覆盖处理，保留原断点，不把断点推进到请求终点

#### Scenario: 停牌日不记为数据源缺失

- **WHEN** 某股票自 `2026-09-11` 起连续停牌，缺口续拉在每个交易日都返回空
- **THEN** `data_quality_issues` 中不出现该停牌区间内标记为「数据源缺失」的 `gap` 记录

#### Scenario: 停复牌数据不可用时按原口径处理

- **WHEN** 停复牌数据状态为 `stale` 或 `unavailable`，某任务虽有停牌事件但缺失尾部无法确认被覆盖
- **THEN** 系统按原有语义推进断点并记录缺口，不因停牌原因豁免

#### Scenario: 已被误推进的断点恢复

- **WHEN** 某停牌股的 `last_success_date` 已被推进到最新交易日，而库内最后一根日线停在停牌前一日，停牌区间覆盖两者之间的全部交易日
- **THEN** 系统把该任务的 `last_success_date` 修回最后一根日线日期，该任务重新回到停牌覆盖分类

### Requirement: 停复牌数据不可用时保守回退

系统 SHALL 记录停复牌数据最近一次成功采集的交易日与时间。若数据未覆盖最新交易日、采集失败或超过新鲜度阈值，系统 MUST 把数据状态标记为 `stale` 或 `unavailable`，MUST NOT 把任何任务标记为 `suspension_covered`，并 MUST 回退到原有“所有在市证券取最小值”的统计口径。系统 MUST 通过状态接口暴露数据状态与最近成功采集时间。

#### Scenario: 数据未覆盖最新交易日
- **WHEN** 最新交易日为 `2026-11-24`，但最近一次成功采集只覆盖到 `2026-11-21`
- **THEN** 停复牌数据状态为 `stale`，系统不排除任何任务，页面显示回退后的缺失日期

#### Scenario: 采集失败
- **WHEN** 停复牌数据源请求失败且没有可用旧数据
- **THEN** 停复牌数据状态为 `unavailable`，系统按原有口径统计，不把任务标记为停牌覆盖

#### Scenario: 恢复采集后重新排除
- **WHEN** 停复牌数据重新成功覆盖最新交易日
- **THEN** 系统重新计算停牌覆盖分类，符合条件的任务重新从真实缺口中排除

### Requirement: 系统提供当日停复牌状态查询

系统 SHALL 提供 `market:suspension:status` 查询最新交易日的停复牌状态，返回最新交易日、当日停牌数、当日新增停牌数、当日复牌数、停牌清单、复牌清单、数据状态与最近成功采集时间。每份清单 MUST 至少包含股票代码、名称、停牌时间、预计复牌时间与停牌原因。查询 MUST NOT 发起无界网络请求；刷新 SHALL 由页面打开、用户刷新状态或启动增量前触发，并受现有请求限速约束，MUST NOT 注册新的每日自动调度器。

#### Scenario: 查询当日停复牌状态
- **WHEN** 渲染进程调用 `market:suspension:status`
- **THEN** 系统返回最新交易日的停牌清单、复牌清单、数量和停复牌数据状态

#### Scenario: 页面打开时按需刷新
- **WHEN** 用户打开行情库页面且停复牌数据未覆盖最新交易日
- **THEN** 系统在限速约束下刷新停复牌数据，而不是等待下一次自动调度

#### Scenario: 不自动每日调度
- **WHEN** 应用启动或日期到达收盘后
- **THEN** 系统不因停复牌数据创建每日自动调度任务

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

