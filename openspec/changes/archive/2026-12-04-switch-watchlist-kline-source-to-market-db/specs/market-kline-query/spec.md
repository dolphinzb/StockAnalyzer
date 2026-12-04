## MODIFIED Requirements

### Requirement: 系统提供全市场 K 线只读查询通道

系统 SHALL 通过 `market:kline:query` IPC 返回指定证券的历史 K 线，入参包含 `stockCode`、周期 `period`（`d` / `w` / `m`）与复权类型 `adjust`（`none` / `qfq` / `hfq`），并只读取 `~/.stockanalyzer/market_data.db`。该通道 MUST NOT 写入任何数据库表。

自选股 K 线读取通道 `kline:get-chart-data` SHALL 复用同一行情库读取层获得数据，MUST NOT 再读取业务库 `stockanalyzer.db` 的 K 线表；两条通道的差异仅在返回结构（`MarketKlineBar` 与 `KlineData`），MUST NOT 各自维护独立的读取 SQL。原 `kline:get-data` 通道无渲染层调用方，MUST 删除。

#### Scenario: 查询单只股票日线
- **WHEN** 渲染进程以 `{ stockCode: '600519', period: 'd', adjust: 'none' }` 调用 `market:kline:query`
- **THEN** 系统从 `kline_daily_raw` 读取该股票全部原始日线并按交易日升序返回，不访问 `stockanalyzer.db`

#### Scenario: 自选股通道复用同一读取层
- **WHEN** 渲染进程调用 `kline:get-chart-data` 查询某股票日线前复权数据
- **THEN** 系统通过与 `market:kline:query` 相同的读取层取得不复权日线与复权因子并在主进程换算，结果与 `market:kline:query` 同口径一致

#### Scenario: 非法周期或复权类型
- **WHEN** 调用方传入不在 `d/w/m` 内的周期或不在 `none/qfq/hfq` 内的复权类型
- **THEN** 系统 reject 该请求并返回可读的参数错误信息，不执行数据库查询

#### Scenario: 空股票代码
- **WHEN** 调用方传入空的 `stockCode`
- **THEN** 系统 reject 该请求，不返回空数组冒充成功结果
