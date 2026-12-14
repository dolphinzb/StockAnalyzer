# Spec: 全市场行情库存储

**Capability**: market-data-storage  
**Status**: Active  
**Last Updated**: 2026-12-04

## Purpose

本规格定义全市场行情库 `market_data.db` 的存储模型：原始日线是唯一事实源，复权因子按股票维护，周/月线由日线派生，所有行情事实保留来源与生成时间。自选股 K 线、形态识别、网格仿真、价格回退与资金估值均从本库读取。

## Requirements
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

### Requirement: 原始日线是唯一事实源

系统 SHALL 使用 `kline_daily_raw` 表保存原始日线，主键为 `(stock_code, trade_date)`。该表 MUST NOT 包含 `adjust_type` 列，且前复权与后复权全字段数据 MUST NOT 作为事实行写入该表。

#### Scenario: 同一交易日只存一行原始日线
- **WHEN** 同一股票同一交易日分别下载到不复权、前复权、后复权数据
- **THEN** `kline_daily_raw` 仅新增或更新一行原始价记录，复权信息只进入 `adjust_factors`

#### Scenario: 原始日线重复入库幂等
- **WHEN** 同一股票同一交易日被重复下载
- **THEN** `kline_daily_raw` 行数不变，行情字段与 `fetched_at` 被更新

#### Scenario: 保留数据源口径字段
- **WHEN** 数据源返回 `change_percent`、`change_amount`、`amplitude`、`turnover_rate`
- **THEN** 系统将这些字段原样写入 `kline_daily_raw`，不在存储层基于前一日收盘价重新计算

### Requirement: 复权因子按股票全量替换

系统 SHALL 使用 `adjust_factors` 表保存每只股票每个交易日的 `qfq_factor` 与 `hfq_factor`，并记录 `source` 与 `fetched_at`，不保存版本列。因子 SHALL 由搜狐原始日线及其涨跌额/涨跌幅在本地推导；前复权因子以全历史最新交易日为基准，后复权因子以上市首日为基准。因子推导 MUST 与原始日线写入在同一次区间更新内完成，MUST NOT 为推导因子再次请求数据源；复权价格 MUST NOT 作为事实行写入 `kline_daily_raw`。区间更新检测到除权除息时，系统 MUST 在同一事务内删除该股票全部旧因子并写入全历史新因子，MUST NOT 只更新部分日期。区间未发生除权除息时，系统 MAY 只写入新区间因子，MUST NOT 删除仍有效的历史因子行。

#### Scenario: 因子成功生成
- **WHEN** 某股票某交易日存在搜狐原始收盘价、涨跌额与涨跌幅，且原始收盘价大于 0
- **THEN** 系统按本地推导结果写入 `qfq_factor` 与 `hfq_factor`

#### Scenario: 原始收盘价无效时跳过
- **WHEN** 某股票某交易日搜狐原始收盘价为 null 或 0
- **THEN** 系统不写入该日因子，并记录质量异常

#### Scenario: 首次全历史更新时整只股票写入
- **WHEN** 用户对某股票执行从上市首日到最新交易日的区间更新并推导因子
- **THEN** 系统在同一事务内删除该股票全部旧因子并写入全历史新因子

#### Scenario: 区间内除权时整只股票替换
- **WHEN** 区间更新在请求区间内检测到除权除息事件
- **THEN** 系统用库内原始日线重算全历史因子，并在同一事务内替换该股票全部旧因子

#### Scenario: 区间内无除权时只追加新区间
- **WHEN** 区间更新未检测到除权除息事件
- **THEN** 系统只写入新区间因子，历史因子行保持不变

#### Scenario: 前复权以最新交易日为基准
- **WHEN** 用户请求历史区间的 qfq 日线或重新计算前复权因子
- **THEN** 系统使用延伸到最新交易日的因子链计算历史价格，再切片返回请求区间

#### Scenario: 后复权以上市首日为基准
- **WHEN** 系统计算某股票的 hfq 日线或后复权因子
- **THEN** 系统从该股票可得的最早交易日起累乘复权因子，历史最早价格保持基准不变

### Requirement: 因子推导不产生额外的数据源请求

系统 SHALL 用单次原始日线响应对应的涨跌额与涨跌幅推导 `adjust_factors`。系统 MUST NOT 以“获取 qfq/hfq 收盘价”为目的向数据源发起请求，MUST NOT 在 `kline_daily_raw` 中写入复权价事实行。

#### Scenario: 单次请求完成原始日线与因子写入
- **WHEN** 某证券日线任务执行完毕
- **THEN** `kline_daily_raw` 与 `adjust_factors` 均已写入，且该证券本次只发起一次数据源请求

#### Scenario: 复权价不入事实表
- **WHEN** 系统推导出前复权或后复权价格序列
- **THEN** 该序列仅用于计算因子，不写入 `kline_daily_raw`

### Requirement: 周线和月线保存不复权聚合

系统 SHALL 从 `kline_daily_raw` 派生 `kline_weekly_raw` 与 `kline_monthly_raw` 缓存表，主键 MUST 为 `(stock_code, period_start_date)`。周 `period_start_date` 为自然周周一，月 `period_start_date` 为 `YYYY-MM-01`；`period_end_date` 为当前已纳入的最后一个交易日，可在 `is_final = 0` 时推进。系统 MUST 仅保存不复权 OHLCV 与换手率，派生记录 MUST 带 `is_final / source / generated_at`，MUST NOT 保存 `change_percent / change_amount / amplitude / factor_version`，MUST NOT 直接向数据源请求周线或月线。

#### Scenario: 周线从日线聚合
- **WHEN** 某周有多个交易日原始日线
- **THEN** 系统按自然周生成一条周线：开盘取首日开盘、收盘取末日收盘、最高最低取极值、成交量成交额换手率求和

#### Scenario: 周中新增交易日不产生新行
- **WHEN** 周一已生成 `period_start_date = 2026-11-23`、`period_end_date = 2026-11-23`、`is_final = 0`，周二数据到达
- **THEN** 系统更新同一主键行，把 `period_end_date` 改为周二，行数不增加

#### Scenario: 未完成周期标记
- **WHEN** 当前周或当前月尚未结束且已有日线数据
- **THEN** 系统生成 `is_final = 0` 的派生记录

#### Scenario: 周期结束标记
- **WHEN** 按交易日历该自然周或自然月已无后续交易日
- **THEN** 系统将该周期记录的 `is_final` 置为 1

#### Scenario: 重建按 period_start_date 删除
- **WHEN** 某交易日数据变化导致周/月周期需要重建
- **THEN** 系统按 `stock_code + period_start_date` 删除受影响周期（单周期 `= ?`，区间回填 `>= ?`），再插入新聚合结果

#### Scenario: 不存复权口径涨跌字段
- **WHEN** 检查 `kline_weekly_raw / kline_monthly_raw` 表结构
- **THEN** 不存在 `change_percent / change_amount / amplitude / factor_version` 列

#### Scenario: 复权周/月线读取时计算
- **WHEN** 读取某股票某周的前复权或后复权周线
- **THEN** 系统先对区间内日线逐日应用对应因子，再按周聚合，不使用周表 OHLC 乘以单一因子

### Requirement: 行情数据保留来源与抓取时间

系统 SHALL 为 `kline_daily_raw`、`adjust_factors`、`kline_weekly_raw`、`kline_monthly_raw` 中的记录保留数据来源与生成/抓取时间。系统 MUST NOT 在库中留下无法追溯来源的行情事实行。`kline_daily_raw` 的 `source` MUST 为 `sohu_hisHq`；`adjust_factors.source` MUST 标识因子为基于搜狐原始日线本地推导；周/月派生记录的 `source` SHALL 标识其派生自搜狐原始日线。

#### Scenario: 原始日线写入来源
- **WHEN** 一批搜狐原始日线写入 `kline_daily_raw`
- **THEN** 每行的 `source` 为 `sohu_hisHq`，并包含抓取时间

#### Scenario: 因子写入来源
- **WHEN** 系统根据搜狐原始日线和涨跌信息生成因子并写入 `adjust_factors`
- **THEN** 每行的 `source` 标识本地推导来源，并包含抓取时间

#### Scenario: 派生记录写入生成时间
- **WHEN** 系统生成或重建周线/月线
- **THEN** 每行包含 `source` 与 `generated_at`，不记录 `factor_version`
