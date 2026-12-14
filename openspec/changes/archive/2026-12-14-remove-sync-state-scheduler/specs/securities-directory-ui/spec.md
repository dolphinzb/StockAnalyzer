## MODIFIED Requirements

### Requirement: 系统提供独立的股票列表页面入口

系统 SHALL 在侧边栏提供「股票列表」入口，使用 `ViewId = 'securities-directory'` 与独立页面组件 `SecuritiesDirectoryView.vue`，菜单项位置 MUST 位于「K线查看」之后、「设置」之前。页面 MUST NOT 依附于其它页面作为子标签。

#### Scenario: 用户进入股票列表页

- **WHEN** 用户点击侧边栏「股票列表」
- **THEN** 系统切换到 `securities-directory` 页面并请求第一页在市证券名录

#### Scenario: 页面不触发数据更新

- **WHEN** 用户打开股票列表页
- **THEN** 系统只查询名录，不调用名录刷新、日历更新、停复牌刷新或区间更新通道，也不启动状态轮询

### Requirement: 页面提供更新股票列表操作

系统 SHALL 在股票列表页头部提供「更新股票列表」按钮，MUST NOT 保留仅重新查询本地库的「刷新」按钮。点击后 MUST 调用 `market:securities:refresh` 一次，等待其完成证券名录与缺失行业的直接更新，然后 MUST 重新查询并刷新表格一次。该操作 MUST NOT 调用 `market:industry:sync`、`market:calendar:refresh`、`market:kline:update` 或任何任务调度与同步状态通道。页面打开、筛选与翻页 MUST NOT 自动触发该操作。

#### Scenario: 点击更新股票列表

- **WHEN** 用户点击「更新股票列表」
- **THEN** 系统调用一次 `market:securities:refresh`，不调用行业状态通道或区间更新通道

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
- **THEN** 系统只查询本地名录，不调用 `market:securities:refresh` 或任何更新通道

### Requirement: 页面提供更新交易日历操作

系统 SHALL 在股票列表页头部提供「更新交易日历」按钮，与「更新股票列表」并列。点击后 MUST 调用一次 `market:calendar:refresh`，直接下载并更新交易日历；该操作 MUST NOT 调用区间更新或任何任务调度通道，MUST NOT 重新查询证券名录。更新期间按钮 MUST 禁用并显示更新中，重复点击 MUST NOT 发起第二次请求。结束后 SHALL 显示写入条数或错误，按钮恢复可用。

#### Scenario: 点击更新交易日历

- **WHEN** 用户点击「更新交易日历」
- **THEN** 系统调用一次 `market:calendar:refresh`，不调用名录刷新或区间更新通道

#### Scenario: 更新期间重复点击

- **WHEN** 交易日历更新尚未结束
- **THEN** 按钮处于禁用状态，页面不发起第二次请求

#### Scenario: 更新完成

- **WHEN** `market:calendar:refresh` 返回成功
- **THEN** 页面显示写入条数，名录表格不重新查询

#### Scenario: 更新失败

- **WHEN** `market:calendar:refresh` 返回失败
- **THEN** 页面显示可读错误，按钮恢复可用

### Requirement: 股票列表页提供当日停复牌入口与弹窗

系统 SHALL 在股票列表页头部提供始终可见的「当日停复牌」文字链接，点击后 SHALL 打开弹窗。弹窗 MUST 展示最新交易日的当日停牌清单与当日复牌清单，至少包含股票代码、名称、停牌时间、预计复牌时间和停牌原因；复牌清单还 MUST 展示实际复牌日期。弹窗 MUST 展示停牌数、新增停牌数、复牌数、数据状态与最近成功采集时间；清单为空时 MUST 显示明确的空状态。弹窗数据 SHALL 通过 `market:suspension:status` 只读查询，并 SHALL 支持通过 `market:suspension:refresh` 手动刷新；该刷新 MUST NOT 修改任何行情任务状态（任务体系已下线）、MUST NOT 启动调度、MUST NOT 注册定时器或轮询。页面打开、筛选、翻页 MUST NOT 自动触发停复牌刷新；重复点击刷新 MUST NOT 发起第二次并发请求。数据状态为 `stale` 或 `unavailable` 时弹窗 MUST 显示警告。

#### Scenario: 从股票列表页打开当日停复牌

- **WHEN** 用户点击股票列表页头部的「当日停复牌」链接
- **THEN** 系统打开弹窗并展示最新交易日的停复牌统计、数据状态和清单

#### Scenario: 入口在数据为空时仍可见

- **WHEN** 当日停牌数和复牌数均为零，或停复牌数据状态为 `stale` / `unavailable`
- **THEN** 「当日停复牌」链接仍然显示，点击后弹窗显示明确空状态或数据状态警告

#### Scenario: 展示当日停牌清单

- **WHEN** 最新交易日存在已确认停牌的股票
- **THEN** 弹窗展示这些股票的代码、名称、停牌时间、预计复牌时间和原因

#### Scenario: 展示当日复牌清单

- **WHEN** 最新交易日存在已确认复牌的股票
- **THEN** 弹窗展示这些股票的代码、名称、停牌时间、实际复牌日期和原因

#### Scenario: 手动刷新只写停复牌数据

- **WHEN** 用户在弹窗中点击「刷新停复牌数据」且刷新成功
- **THEN** 系统抓取并写入停复牌数据并更新弹窗内容，不写任何行情任务状态，也不启动调度

#### Scenario: 刷新期间防重

- **WHEN** 刷新停复牌数据尚未完成，用户再次点击刷新按钮
- **THEN** 按钮保持禁用，系统不发起第二次刷新请求

#### Scenario: 页面交互不自动刷新

- **WHEN** 用户打开股票列表页、输入关键字、切换筛选或翻页
- **THEN** 系统不调用 `market:suspension:refresh`
