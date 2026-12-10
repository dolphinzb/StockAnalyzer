# securities-universe-direct-refresh Specification

## Purpose
TBD - created by archiving change add-securities-directory-update. Update Purpose after archive.
## Requirements
### Requirement: 系统提供直连更新证券名录与行业的通道
系统 SHALL 提供无入参 IPC 通道 `market:securities:refresh`，经 schema 校验后由主进程依次完成两件事：直接抓取远程证券名录并写入本地 `securities`；随后直接抓取 `securities` 中行业为空的个股并写入行业列。两步 MUST 在同一次调用内串行完成，返回后前端只需刷新一次表格。该通道 MUST NOT 创建 `sync_state` 任务、MUST NOT 修改同步控制状态、MUST NOT 启动日线调度器、MUST NOT 拉取日线或交易日历数据。

#### Scenario: 成功抓取名录并补齐行业
- **WHEN** 调用 `market:securities:refresh` 且至少一个远端名录来源返回有效数据
- **THEN** 系统抓取沪深北在市名录、沪深基金名录、SDK 代码列表、沪深退市清单与北交所静态兜底，合并写入 `securities` 并更新 `securities_synced_at`，随后下载行业为空个股的行业并写入 `securities`，最后返回包含 `total`、`active` 与 `industryUpdated` 数量的成功结果

#### Scenario: 部分名录来源失败
- **WHEN** 抓取过程中个别名录来源失败但仍有其它来源成功
- **THEN** 系统记录失败来源日志并继续用成功来源更新名录，之后照常补齐行业

#### Scenario: 名录全部来源失败
- **WHEN** 所有远端名录来源均失败或无有效数据
- **THEN** 系统返回 `success: false` 与可读错误信息，不写入半批名录，也不发起行业请求

#### Scenario: 不产生任务调度副作用
- **WHEN** `market:securities:refresh` 执行成功
- **THEN** `sync_state` 中不新增任务、同步控制状态保持不变、日线调度器未被启动，且未请求 K 线或交易日历接口

### Requirement: 系统防止直连更新并发执行
系统 SHALL 在直连更新进行时拒绝重复请求，并 MUST 返回「正在更新」的可读错误；同一进程 MUST NOT 同时执行两次名录与行业抓取写入。

#### Scenario: 重复调用
- **WHEN** 上一次 `market:securities:refresh` 尚未结束又收到一次调用
- **THEN** 第二次调用返回 `success: false` 与可读错误，不启动第二次抓取

#### Scenario: 上次更新结束后再次调用
- **WHEN** 上一次直连更新已结束
- **THEN** 新的调用正常执行抓取并返回最新结果

