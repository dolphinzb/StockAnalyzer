## MODIFIED Requirements

### Requirement: 全市场行情使用独立数据库

系统 SHALL 使用独立的 `~/.stockanalyzer/market_data.db` 保存全市场行情数据。该数据库 MUST 与 `stockanalyzer.db` 分离，两个文件 MUST NOT 通过 ATTACH 或共享连接混用。

自选股 K 线图表、形态识别、网格仿真、价格回退与资金估值 MUST 从 `market_data.db` 读取 K 线，MUST NOT 再读取 `stockanalyzer.db` 的 `kline_daily / kline_weekly / kline_monthly`。系统 MUST NOT 再向业务库 K 线表写入数据；自选股侧的 K 线下载能力已移除，见 `kline-download` 的移除项。

#### Scenario: 新库独立创建
- **WHEN** 应用启动且 `market_data.db` 不存在
- **THEN** 系统创建该文件并通过 `sql/market-migrations/` 初始化其结构，`stockanalyzer.db` 不受影响

#### Scenario: 自选股读取行情库
- **WHEN** 用户打开现有自选股 K 线图表
- **THEN** 系统从 `market_data.db` 读取数据，不查询 `stockanalyzer.db` 的 K 线表

#### Scenario: 业务库 K 线表保持只读
- **WHEN** 应用完成一次自选股图表查看与一轮价格刷新
- **THEN** `stockanalyzer.db` 的 K 线表行数与列内容均未变化

#### Scenario: 新库周/月表名与业务库区分
- **WHEN** 同时检查 `stockanalyzer.db` 与 `market_data.db`
- **THEN** 业务库使用 `kline_weekly / kline_monthly`，新库使用 `kline_weekly_raw / kline_monthly_raw`
