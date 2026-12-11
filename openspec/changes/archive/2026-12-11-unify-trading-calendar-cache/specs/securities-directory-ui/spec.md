## MODIFIED Requirements

### Requirement: 页面提供更新交易日历操作

系统 SHALL 在股票列表页头部提供「更新交易日历」按钮，与「更新股票列表」并列。点击后 MUST 调用一次 `market:calendar:refresh`，直接下载并更新交易日历；该操作 MUST NOT 调用 `market:sync:start`、`market:sync:refresh-universe`、`market:sync:incremental` 或任何任务调度通道，MUST NOT 重新查询证券名录。更新期间按钮 MUST 禁用并显示更新中，重复点击 MUST NOT 发起第二次请求。结束后 SHALL 显示写入条数或错误，按钮恢复可用。

#### Scenario: 点击更新交易日历
- **WHEN** 用户点击「更新交易日历」
- **THEN** 系统调用一次 `market:calendar:refresh`，不调用任何行情库同步任务通道

#### Scenario: 更新期间重复点击
- **WHEN** 交易日历更新尚未结束
- **THEN** 按钮处于禁用状态，页面不发起第二次请求

#### Scenario: 更新完成
- **WHEN** `market:calendar:refresh` 返回成功
- **THEN** 页面显示写入条数，名录表格不重新查询

#### Scenario: 更新失败
- **WHEN** `market:calendar:refresh` 返回失败
- **THEN** 页面显示可读错误，按钮恢复可用
