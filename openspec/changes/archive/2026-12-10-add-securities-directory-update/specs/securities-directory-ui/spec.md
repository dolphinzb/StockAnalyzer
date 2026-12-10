## ADDED Requirements

### Requirement: 页面提供更新股票列表操作
系统 SHALL 在股票列表页头部提供「更新股票列表」按钮，MUST NOT 保留仅重新查询本地库的「刷新」按钮。点击后 MUST 调用 `market:securities:refresh` 一次，等待其完成证券名录与缺失行业的直接更新，然后 MUST 重新查询并刷新表格一次。该操作 MUST NOT 调用 `market:sync:refresh-universe`、`market:sync:start`、`market:sync:incremental`、`market:industry:sync` 或任何同步状态查询通道。页面打开、筛选与翻页 MUST NOT 自动触发该操作。

#### Scenario: 点击更新股票列表
- **WHEN** 用户点击「更新股票列表」
- **THEN** 系统调用一次 `market:securities:refresh`，不调用行情库任务调度或行业状态通道

#### Scenario: 更新期间重复点击
- **WHEN** 更新尚未结束
- **THEN** 按钮处于禁用状态并显示更新中，页面不再发起第二次请求

#### Scenario: 更新完成后刷新一次
- **WHEN** `market:securities:refresh` 返回成功
- **THEN** 页面重新查询本地名录，表格中的名称、上市/退市状态与行业列显示更新后的数据，不再进行额外轮询

#### Scenario: 更新失败
- **WHEN** `market:securities:refresh` 返回失败或抛出异常
- **THEN** 页面展示可读错误提示，原有查询结果保持不变

#### Scenario: 仅打开页面或操作筛选
- **WHEN** 用户打开股票列表页、输入关键字、切换筛选或翻页
- **THEN** 系统只查询本地名录，不调用 `market:securities:refresh` 或任何同步通道
