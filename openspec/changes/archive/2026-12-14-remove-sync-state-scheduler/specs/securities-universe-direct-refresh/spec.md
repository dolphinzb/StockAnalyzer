## MODIFIED Requirements

### Requirement: 系统提供直连更新证券名录与行业的通道

系统 SHALL 提供无入参 IPC 通道 `market:securities:refresh`，经 schema 校验后由主进程依次完成两件事：直接抓取远程证券名录并写入本地 `securities`；随后直接抓取 `securities` 中行业为空的个股并写入行业列。两步 MUST 在同一次调用内串行完成，返回后前端只需刷新一次表格。该通道 MUST NOT 创建任务、MUST NOT 维护任何同步状态、MUST NOT 拉取日线或交易日历数据。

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
- **THEN** 系统不写入任何任务状态、不改变同步控制状态、不启动调度，且未请求 K 线或交易日历接口

### Requirement: 直连更新过程推送只读进度事件

`market:securities:refresh` 在执行期间 SHALL 通过 `market:securities:refresh:progress` 向调用方推送只读进度事件。事件 MUST 包含 `stage`（`universe` / `industry` / `done`），行业阶段 MUST 包含已处理数与总数，完成阶段 MUST 包含最终结果。该事件 MUST NOT 写入任何数据库表，MUST NOT 提供取消或持久化状态的能力。

#### Scenario: 名录阶段与行业阶段
- **WHEN** 直连更新依次进入名录抓取与行业下载
- **THEN** 系统先推送 `stage = universe` 事件，再推送若干 `stage = industry` 事件且带 `processed` 与 `total`

#### Scenario: 完成事件
- **WHEN** 名录与行业全部处理完成或名录抓取失败
- **THEN** 系统推送 `stage = done` 事件，成功时带 `total` / `active` / `industryUpdated`，失败时带错误信息

#### Scenario: 进度事件不产生副作用
- **WHEN** 进度事件被推送和订阅
- **THEN** `securities` 与 `security_industry_sync_state` 之外的表不发生变化，且不产生可取消的任务
