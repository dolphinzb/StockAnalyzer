# Spec: K线多周期分表存储

**Capability**: kline-period-storage  
**Status**: Active  
**Last Updated**: 2026-12-04

## Purpose

本规格定义现有自选股业务库 `stockanalyzer.db` 中日线、周线、月线 K 线的存储模型。系统使用三张结构一致的数据表分别承载不同周期，并将存量的单表数据迁移到新的日线表。

自选股 K 线数据源已统一到独立全市场行情库 `market_data.db`（见 `watchlist-kline-source`），业务库三张表不再写入，保留为只读历史归档；因此本规格只约束表结构与存量数据保留，不再定义读写映射，也不再要求持仓估值与形态检测绑定业务库日线表。`market_data.db` 采用原始日线、复权因子与派生周期模型，不受本规格的三表同构约束。


## Requirements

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

### Requirement: 存量单表数据迁移到 kline_daily

系统 MUST 提供迁移脚本，将存量的 `kline_data` 表通过 `ALTER TABLE ... RENAME TO kline_daily` 改名，并创建 `kline_weekly`、`kline_monthly` 及三张表的索引。迁移 MUST 完整保留存量日线数据，MUST NOT 触发任何K线重新下载。迁移 MUST 幂等：在已迁移的数据库上重复执行不得报错、不得丢失或重复数据。

#### Scenario: 首次迁移保留全部日线数据
- **WHEN** 在含 `kline_data` 的存量库上执行迁移脚本，且迁移前该表有 10000 行
- **THEN** 迁移后 `kline_daily` 存在且有 10000 行，`kline_data` 不存在，`kline_weekly` 与 `kline_monthly` 已创建且为空

#### Scenario: 重复执行迁移不报错
- **WHEN** 在已迁移完成的数据库上再次执行迁移脚本
- **THEN** 脚本正常退出，三张表数据量不变，不产生重复索引或重复数据

#### Scenario: 行数校验失败时回滚
- **WHEN** 迁移完成后 `kline_daily` 行数与迁移前 `kline_data` 行数不一致
- **THEN** 脚本从备份还原数据库文件并以非零状态退出，同时输出错误信息

#### Scenario: 迁移前自动备份
- **WHEN** 迁移脚本在检测到需要迁移时开始执行
- **THEN** 先复制数据库文件为带时间戳的 `.bak-<ts>` 备份，再执行改名操作

