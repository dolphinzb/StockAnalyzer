# Spec: 交易日历维护

**Capability**: trading-calendar-maintenance  
**Status**: Active  
**Last Updated**: 2026-12-11

## Purpose

本规格定义交易日历的独立更新入口、跨读取路径共享的缓存语义，以及同步任务链路与交易日历维护之间的边界。

## Requirements

### Requirement: 系统提供直接更新交易日历的通道

系统 SHALL 通过 `market:calendar:refresh` 直接下载并更新 `trading_calendar`，数据源 MUST 保持为现有 `stock-sdk.getTradingCalendar()`。该通道 MUST NOT 创建或执行 `calendar` 任务，MUST NOT 写 `sync_state`、修改 `sync_control_state` 或启动同步调度器。写入 MUST 在单事务内整表替换，并更新 `meta.calendar_source` 与 `meta.calendar_synced_at`。失败时 MUST 保留原有日历数据。

#### Scenario: 手动更新交易日历
- **WHEN** 用户调用 `market:calendar:refresh`
- **THEN** 系统直接请求现有日历数据源，整表替换 `trading_calendar`，返回写入条数

#### Scenario: 不产生任务
- **WHEN** 手动更新完成
- **THEN** `sync_state` 中没有新增 `calendar` 任务，同步控制状态保持不变

#### Scenario: 数据源失败
- **WHEN** 日历数据源请求失败或返回空列表
- **THEN** 系统返回失败结果与可读错误，原有 `trading_calendar` 不变

### Requirement: 交易日历读取使用单一缓存并在更新后立即失效

系统 SHALL 只维护一份交易日历缓存，供行情更新、任务链路与价格回退等所有读取路径共用。缓存 MUST 按本地日失效，空结果 MUST NOT 被缓存。交易日历更新成功后 MUST 通过统一失效入口清空缓存，使所有读取路径在同一天立即使用新数据。

#### Scenario: 更新后行情更新读取新日历
- **WHEN** 手动更新交易日历成功后，紧接着执行区间更新
- **THEN** 区间更新使用更新后的交易日历判断截止日，不使用更新前的缓存

#### Scenario: 更新后价格回退读取新日历
- **WHEN** 手动更新交易日历成功后，实时行情失败触发库内日线回退
- **THEN** 回退逻辑使用更新后的交易日历计算前一交易日

#### Scenario: 空库不缓存
- **WHEN** 交易日历为空时读取日历
- **THEN** 系统不缓存空结果；后续同步写入日历后立即可读到新数据

### Requirement: 交易日历不由同步任务维护

全量回填、刷新证券池与增量补跑 MUST NOT 创建或执行 `calendar` 任务，MUST NOT 修改 `trading_calendar`。当交易日历为空时，依赖日历的更新操作 MUST 返回可读错误并提示用户先手动更新交易日历。

#### Scenario: 全量回填不执行日历任务
- **WHEN** 用户启动全量回填
- **THEN** 系统只创建/执行证券池与日线任务，`trading_calendar` 保持不变

#### Scenario: 刷新证券池不修改日历
- **WHEN** 刷新证券池成功
- **THEN** `trading_calendar` 表内容不变

#### Scenario: 空日历提示
- **WHEN** 交易日历为空且用户触发行情更新或全量回填
- **THEN** 系统返回「请先更新交易日历」类提示，不发起行情下载
