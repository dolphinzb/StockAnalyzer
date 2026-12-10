# securities-refresh-progress Specification

## Purpose
TBD - created by archiving change add-securities-refresh-progress. Update Purpose after archive.
## Requirements
### Requirement: 渲染进程提供只读进度订阅与内存态
系统 SHALL 在 `MarketDataAPI` 上提供 `onRefreshProgress(callback)`，返回取消订阅函数。渲染进程 SHALL 用模块级状态保存当前进度会话（阶段、已处理数、总数、开始时间、结果、是否已确认关闭），该状态 MUST NOT 持久化到磁盘。进度事件丢失时，点击更新流程的 Promise 结果 MUST 作为最终状态兜底。

#### Scenario: 订阅进度事件
- **WHEN** 渲染进程调用 `onRefreshProgress` 并注册回调
- **THEN** 系统收到进度事件时调用回调，取消订阅后不再调用

#### Scenario: 事件丢失兜底
- **WHEN** 未收到 `stage = done` 事件但 `refreshSecurities()` 已返回
- **THEN** 系统仍按 Promise 结果写入最终状态，不使界面停在更新中

### Requirement: 进度状态在页面切换后保留并按范围恢复
系统 SHALL 在股票列表页卸载时不销毁进度状态；用户切换到其它页面时 MUST NOT 显示该弹出层。返回股票列表页时，若更新仍在进行或结果尚未被确认关闭，系统 SHALL 自动恢复显示弹出层。

#### Scenario: 更新中切换页面
- **WHEN** 用户在更新进行中切换到自选股页面
- **THEN** 弹出层不显示，更新继续，进度状态保留

#### Scenario: 返回股票列表页
- **WHEN** 用户在更新中或结果未确认时返回股票列表页
- **THEN** 弹出层自动恢复，显示当前进度或最终结果

#### Scenario: 确认关闭后返回
- **WHEN** 用户已在结果态点击关闭后再次进入股票列表页
- **THEN** 系统不再自动弹出该弹出层

### Requirement: 渲染进程保留完整步骤快照
渲染进程的进度会话 SHALL 保存主进程推送的完整 `steps` 快照，并按步骤 `id` 覆盖更新，MUST NOT 依赖事件顺序自行拼接步骤。步骤快照 MUST 在页面切换后继续保留，直到用户确认关闭或开始下一次更新。

#### Scenario: 接收步骤快照
- **WHEN** 收到包含 11 个步骤的进度事件
- **THEN** store 用该快照替换当前步骤列表，保留每步状态、数量、耗时与错误

#### Scenario: 页面切换后返回
- **WHEN** 更新中切到其它页面再返回股票列表页
- **THEN** 步骤快照仍然存在，弹出层按快照恢复显示

#### Scenario: 用户确认关闭
- **WHEN** 用户在结果态点击关闭
- **THEN** 步骤快照随会话标记为已确认，不再自动显示

