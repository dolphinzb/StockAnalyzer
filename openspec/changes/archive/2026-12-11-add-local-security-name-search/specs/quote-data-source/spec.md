## MODIFIED Requirements

### Requirement: 证券名称查询走同一适配器

按代码查询证券名称用于**自选股录入**时，SHALL 与批量行情共用同一 provider 适配器，MUST NOT 单独硬编码某一家的请求与解析逻辑。查询失败时系统 MUST 返回失败结果，MUST NOT 抛异常中断录入流程。

**交易记录录入**（持仓页新增/编辑交易）MUST NOT 使用该通道带出名称：其证券检索与名称回填 SHALL 依据本地证券名录完成，受 `trade-entry-security-search` 规格约束。

#### Scenario: 切换数据源后仍能自动带名

- **WHEN** 配置为 `eastmoney`，用户在自选股录入框输入 `600519` 并失焦
- **THEN** 系统通过东方财富适配器取得快照并以其中的名称回填，无需用户手填

#### Scenario: 名称查询失败

- **WHEN** 当前 provider 请求失败或返回结果中名称为空
- **THEN** 系统返回 `success: false` 的名称查询结果，输入框保持原值，录入流程不中断

#### Scenario: 交易记录录入不经过 provider

- **WHEN** 用户在持仓页新增交易记录并输入股票代码
- **THEN** 主进程不收到 `stock:get-name` 调用，名称由本地证券名录回填
