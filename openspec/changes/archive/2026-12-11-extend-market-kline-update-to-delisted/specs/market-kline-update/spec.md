## MODIFIED Requirements

### Requirement: 系统提供全市场或单只证券的指定区间直接更新通道

系统 SHALL 提供 IPC `market:kline:update`，入参为 `{ scope, stockCode?, universe?, startDate, endDate }`，其中 `scope` 为 `market` 或 `stock`，`universe` 仅在 `scope = 'market'` 时生效，取值为 `active` 或 `delisted`，缺省为 `active`；日期格式为 `YYYY-MM-DD`。

- `scope = 'stock'` 时 `stockCode` MUST 必填，只更新该证券；该分支 MUST NOT 按 `is_active` 限制证券，MUST 允许退市证券。
- `scope = 'market'` 时 MUST 忽略 `stockCode`，按 `universe` 遍历本地证券名录逐只更新：
  - `universe = 'active'`（缺省）MUST 只遍历 `is_active = 1` 的证券；
  - `universe = 'delisted'` MUST 只遍历 `is_active = 0` 的证券。

该通道 MUST NOT 创建或重置 `sync_state` 任务、MUST NOT 修改同步控制状态、MUST NOT 启动调度器；同一交易日重复写入 MUST 幂等（UPSERT 不新增行）。

写入范围 MUST 严格为收敛后的 `[startDate, endDate]`。请求下界 MUST 取该证券在库内早于 `startDate` 的最后一根日线作为锚点；库内无更早数据时 MUST 回退到本地交易日历的前一交易日。锚点 MUST NOT 写入数据库，也 MUST NOT 参与缺口记录。

#### Scenario: 更新单只证券

- **WHEN** 用户选择 `scope = 'stock'`、证券 `600519`、起始日 `2024-01-01`、截止日 `2024-12-31` 并触发更新
- **THEN** 系统只从数据源拉取该证券该区间日线并写入，返回写入条数与实际日期区间

#### Scenario: 单只更新退市证券

- **WHEN** 用户选择 `scope = 'stock'` 且证券在本地名录中 `is_active = 0`
- **THEN** 系统仍按该证券代码拉取并写入指定区间，不因退市状态拒绝请求

#### Scenario: 更新全市场在市证券

- **WHEN** 用户选择 `scope = 'market'`、`universe = 'active'` 并触发更新
- **THEN** 系统遍历全部在市证券，逐只执行同一套更新流程，返回总数、已处理数、成功数与失败数

#### Scenario: 更新全市场退市证券

- **WHEN** 用户选择 `scope = 'market'`、`universe = 'delisted'` 并触发更新
- **THEN** 系统只遍历 `is_active = 0` 的证券，逐只执行同一套更新流程，返回的总数只统计退市证券

#### Scenario: 未指定 universe 时的默认范围

- **WHEN** 调用方未传 `universe`
- **THEN** 系统按 `universe = 'active'` 执行，行为与扩展前一致

#### Scenario: 只选择今天

- **WHEN** 用户选择 `startDate = endDate = 今天`
- **THEN** 系统只写入该交易日的日线，不写入前一交易日的数据

#### Scenario: 区间外不落库

- **WHEN** 更新区间为 `2024-03-01 ~ 2024-03-31`
- **THEN** 数据库只新增或覆盖该区间内的交易日，区间外（含请求锚点）不产生写入

#### Scenario: 复牌股票的锚点

- **WHEN** 某只股票停牌数月后于 `startDate` 当天复牌，库内它的最后一根日线是数月前
- **THEN** 系统以该股数月前的那根日线作为请求锚点，而不是市场日历的前一交易日；锚点不写库，复牌日之后的日线正常写入

#### Scenario: 默认全市场只包含在市证券

- **WHEN** 证券名录中存在已退市证券（`is_active = 0`），且调用方未指定 `universe` 或指定为 `active`
- **THEN** 全市场更新不请求这些退市证券，其结果中的总数只统计在市证券

#### Scenario: 退市范围不包含在市证券

- **WHEN** 证券名录中同时存在在市与退市证券，且 `universe = 'delisted'`
- **THEN** 全市场更新只请求退市证券，在市证券不进入目标列表

#### Scenario: 全市场单只失败不中断

- **WHEN** 全市场更新过程中某只证券拉取或写入失败
- **THEN** 系统把该证券记入失败列表并继续处理其余证券，最终结果为 `success = false` 且保留成功数

#### Scenario: 退市证券无数据

- **WHEN** 数据源对某只退市证券返回空
- **THEN** 系统按写入 0 条处理并继续下一只，不因单只无数据中断整个退市范围更新

#### Scenario: 不产生任务记录

- **WHEN** 更新成功完成（无论单只、在市全市场还是退市全市场）
- **THEN** `sync_state` 中的任务与 `sync_control_state` 均保持不变

#### Scenario: 证券不存在

- **WHEN** `scope = 'stock'` 且传入的 `stockCode` 不在本地证券名录中
- **THEN** 系统返回失败结果与可读错误，不写入任何数据

#### Scenario: 起始日期晚于截止日期

- **WHEN** `startDate` 晚于 `endDate`（或晚于收敛后的截止日）
- **THEN** 系统拒绝该请求并返回可读错误，不发起数据源请求
