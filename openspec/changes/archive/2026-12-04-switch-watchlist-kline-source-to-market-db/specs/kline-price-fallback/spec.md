## MODIFIED Requirements

### Requirement: 日 K 回退数据来源

实时行情缺失时，系统 SHALL 从行情库 `market_data.db` 的 `kline_daily_raw` 表读取回退价格，MUST NOT 读取业务库 `stockanalyzer.db` 的 `kline_daily / kline_weekly / kline_monthly`。回退查询 SHALL 以单条批量查询覆盖本轮全部自选股，MUST NOT 为每只股票单独发起一次数据库查询或 IPC 调用。

`kline_daily_raw` 存储的是不复权事实行，回退价 MUST 直接使用其 `close`，MUST NOT 应用 `adjust_factors` 做复权换算。行情库不可用（未初始化或查询失败）时，本轮所有股票 MUST 视为无可用回退价，且 MUST NOT 抛出中断刷新流程的错误。

#### Scenario: 使用不复权收盘价
- **WHEN** 某只股票在 `kline_daily_raw` 中存在最新交易日记录，且 `adjust_factors` 中同时存在该日因子
- **THEN** 回退价格取 `kline_daily_raw.close`，不乘以任何复权因子

#### Scenario: 批量查询覆盖全部自选股
- **WHEN** 一轮刷新需要为 N 只股票取回退价
- **THEN** 系统只执行 1 条批量查询取得每只股票的最新日线，不逐只查询

#### Scenario: 完全无 K 线数据
- **WHEN** 某只股票在 `kline_daily_raw` 中没有任何记录（例如新加自选且行情库尚未同步到该股）
- **THEN** 该股票不产生回退价，保持原有的空值展示

#### Scenario: 行情库不可用
- **WHEN** `market_data.db` 未初始化或查询失败
- **THEN** 本轮不产生任何回退价，刷新流程继续，界面保留原占位符或上一轮价格，不报错
