## MODIFIED Requirements

### Requirement: 日/周/月K线使用独立数据表存储

在现有自选股业务库 `stockanalyzer.db` 中，`kline_daily`（日线）、`kline_weekly`（周线）、`kline_monthly`（月线）三张表 MUST 保持存在且字段集合完全一致，各自保留唯一约束 `UNIQUE(stock_code, trade_date, adjust_type)`，不得引入 `period` 列，MUST NOT 提供跨周期的聚合视图（如 `kline_all`）。系统 MUST NOT 再向这三张表写入任何数据，MUST NOT 删除表结构或清空历史数据；其存量数据仅用于回溯。自选股 K 线的读取 MUST NOT 再使用这三张表，读取路径见 `watchlist-kline-source`。独立全市场行情库 `market_data.db` 采用 `kline_daily_raw + adjust_factors + kline_weekly_raw / kline_monthly_raw` 模型，不受本规格三表同构约束。

#### Scenario: 三表结构保留且一致
- **WHEN** 对 `stockanalyzer.db` 中三张表分别执行 `PRAGMA table_info` 并比较列名集合
- **THEN** 三张表均存在，且列名、类型、顺序完全一致

#### Scenario: 存量数据保留
- **WHEN** 升级到本变更后的版本并完成一次自选股 K 线图表查看
- **THEN** `kline_daily / kline_weekly / kline_monthly` 的行数与升级前一致，不新增、不删除行

#### Scenario: 不再写入业务库 K 线
- **WHEN** 用户查看自选股 K 线图表或等待任意定时任务执行
- **THEN** 系统不对 `kline_daily / kline_weekly / kline_monthly` 执行任何 INSERT / UPDATE / DELETE

#### Scenario: 不存在聚合视图
- **WHEN** 查询 `stockanalyzer.db` 的数据库对象列表
- **THEN** 不存在名为 `kline_all` 的视图或其他跨周期聚合视图

#### Scenario: 全市场行情库不受三表同构约束
- **WHEN** 检查 `market_data.db` 的行情表结构
- **THEN** 系统不要求 `kline_daily_raw / kline_weekly_raw / kline_monthly_raw` 三表同构，也不要求 `kline_daily_raw` 包含 `adjust_type` 列

## REMOVED Requirements

### Requirement: 周期到数据表的映射与校验
**Reason**: 业务库 K 线表不再被读写，`d / w / m → kline_daily / kline_weekly / kline_monthly` 白名单映射与 `INVALID_PERIOD` 校验失去实现载体；周期到行情库查询的转换改由 `watchlist-kline-source` 定义。
**Migration**: 周期取值 `d / w / m` 保持合法，非法周期改由行情库查询通道的参数校验拒绝，见 `market-kline-query`。

### Requirement: 日线专用逻辑固定使用 kline_daily
**Reason**: 该要求把持仓估值与形态检测显式绑定业务库 `kline_daily`，并禁止读取 `market_data.db`；本变更后业务库不再写入 K 线，两者都必须改读行情库。
**Migration**: 持仓估值与形态检测的日线取数改由 `watchlist-kline-source` 定义，统一读 `kline_daily_raw`。
