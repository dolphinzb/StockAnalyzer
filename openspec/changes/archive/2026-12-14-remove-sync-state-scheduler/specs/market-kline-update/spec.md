## ADDED Requirements

### Requirement: 区间更新是全市场日线补录的唯一入口

行情库 MUST NOT 保留任务调度体系（`sync_state` 任务表、全量回填、增量补跑、失败重试队列、断点续跑）。全市场日线补录 SHALL 只通过 `market:kline:update` 完成，覆盖三类场景：

- 首次全历史建库：`scope = 'market'`、`universe = 'active'`、`startDate = 1990-01-01`、`endDate = 今天`；
- 日常补齐：`scope = 'market'`、`universe = 'active'`、用户选择的最近区间；
- 退市补录：`scope = 'market'`、`universe = 'delisted'`、用户选择的区间。

区间更新 MUST NOT 创建任务、MUST NOT 维护断点或重试队列、MUST NOT 统计缺口。重复执行同一区间 MUST 幂等（UPSERT 覆盖，不新增重复行）。执行中断后，已写入的数据 SHALL 保留；用户 MUST 能对同一区间再次发起更新，系统 MUST NOT 要求任何前置恢复步骤。

#### Scenario: 首次全历史建库

- **WHEN** 本地行情库为空，用户选择全市场、在市范围，手工把起始日设为 `1990-01-01` 后开始更新
- **THEN** 系统从 `1990-01-01` 到最新交易日逐只拉取并写入日线，不创建任何任务行

#### Scenario: 中断后重跑

- **WHEN** 全市场历史更新在未完成时被中断（用户关闭应用或进程退出）
- **THEN** 已写入的日线保留；用户重新打开页面并对同一区间发起更新时，系统从头遍历证券并 UPSERT 覆盖，不要求断点或恢复确认

#### Scenario: 日常补齐

- **WHEN** 用户选择全市场、在市范围、最近 5 个交易日并执行更新
- **THEN** 系统只请求该区间，写入结果只包含区间内的交易日，区间外数据不被改动

#### Scenario: 退市证券补录

- **WHEN** 用户选择全市场、退市范围、指定历史区间并执行更新
- **THEN** 系统只遍历 `is_active = 0` 的证券，在市证券不进入目标列表

#### Scenario: 不产生任务表副作用

- **WHEN** 任意区间更新执行成功、部分失败或中途中断
- **THEN** 系统不写入任何任务表，也不维护同步控制状态

#### Scenario: 名录为空时的提示

- **WHEN** 本地证券名录为空，用户发起全市场更新
- **THEN** 系统返回可读错误并提示先更新股票列表，不发起数据源请求

### Requirement: 失败清单全量返回且不截断

区间更新结果中的 `failed` SHALL 包含本次更新所有失败证券的 `stockCode`、`stockName` 与 `error`，MUST NOT 设置条数上限，MUST NOT 只返回样例。`failedCount` MUST 等于失败证券总数，且 MUST 等于 `failed` 数组长度。每只失败证券 MUST 同时写入一条 warn 级日志。

任务调度体系已下线，失败清单是唯一的失败线索；系统 MUST NOT 因此恢复失败任务表、重试队列或断点。

#### Scenario: 全市场多只失败

- **WHEN** 全市场更新处理 5000 只证券，其中 100 只失败
- **THEN** `failedCount` 为 100，`failed` 数组长度为 100，包含全部失败证券的代码、名称与错误信息

#### Scenario: 单只更新失败

- **WHEN** 单只更新因数据源异常失败
- **THEN** `failed` 数组长度为 1，包含该证券的代码、名称与错误信息

#### Scenario: 前端完整展示

- **WHEN** 更新结束且 `failed` 数组包含 100 条记录
- **THEN** 失败列表展示失败总数，并提供可滚动区域查看全部 100 条，不额外截断

## MODIFIED Requirements

### Requirement: 系统提供全市场或单只证券的指定区间直接更新通道

系统 SHALL 提供 IPC `market:kline:update`，入参为 `{ scope, stockCode?, universe?, startDate, endDate }`，其中 `scope` 为 `market` 或 `stock`，`universe` 仅在 `scope = 'market'` 时生效，取值为 `active` 或 `delisted`，缺省为 `active`；日期格式为 `YYYY-MM-DD`。

- `scope = 'stock'` 时 `stockCode` MUST 必填，只更新该证券；该分支 MUST NOT 按 `is_active` 限制证券，MUST 允许退市证券。
- `scope = 'market'` 时 MUST 忽略 `stockCode`，按 `universe` 遍历本地证券名录逐只更新：
  - `universe = 'active'`（缺省）MUST 只遍历 `is_active = 1` 的证券；
  - `universe = 'delisted'` MUST 只遍历 `is_active = 0` 的证券。

该通道 MUST NOT 创建任务、MUST NOT 维护同步控制状态、MUST NOT 启动调度器；同一交易日重复写入 MUST 幂等（UPSERT 不新增行）。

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

#### Scenario: 不产生任务副作用

- **WHEN** 更新成功完成（无论单只、在市全市场还是退市全市场）
- **THEN** 系统不写入任何任务状态，也不改变任何同步控制状态

#### Scenario: 证券不存在

- **WHEN** `scope = 'stock'` 且传入的 `stockCode` 不在本地证券名录中
- **THEN** 系统返回失败结果与可读错误，不写入任何数据

#### Scenario: 起始日期晚于截止日期

- **WHEN** `startDate` 晚于 `endDate`（或晚于收敛后的截止日）
- **THEN** 系统拒绝该请求并返回可读错误，不发起数据源请求

### Requirement: 更新与行情库任务机制互斥

当已有一次页面更新正在进行时，系统 SHALL 拒绝新的更新请求并返回可读错误，MUST NOT 并发写入行情库。行情库同步调度器已下线，本互斥只由进程内的更新单飞标志保证。

#### Scenario: 重复点击

- **WHEN** 上一次页面更新尚未结束，用户再次点击开始更新
- **THEN** 系统返回「更新正在进行中」类错误，不启动第二次更新

#### Scenario: 与其它直连操作并发

- **WHEN** 名录刷新、日志刷新或停复牌刷新正在执行，用户同时发起区间更新
- **THEN** 系统允许区间更新执行；两者写入不同表，互不阻塞
