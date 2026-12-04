# Spec: 自选股 K 线数据来源

**Capability**: watchlist-kline-source  
**Status**: Active  
**Last Updated**: 2026-12-04

## Purpose

本规格定义自选股 K 线的统一数据来源：图表弹窗、形态识别、网格仿真经 `kline:get-chart-data` 只读行情库 `market_data.db`，主进程按 `MarketKlineBar → KlineData` 契约适配；同时定义行情库无数据时的展示方式与持仓估值的不复权收盘价口径。业务库 `stockanalyzer.db` 的 K 线表已停止写入，不再参与任何读取。

## Requirements

### Requirement: 自选股 K 线统一从行情库读取

自选股 K 线的全部读取路径 MUST 只从行情库 `~/.stockanalyzer/market_data.db` 取数，MUST NOT 读取业务库 `stockanalyzer.db` 的 `kline_daily / kline_weekly / kline_monthly`。

自选股 K 线读取通道 MUST 收敛为单一的 `kline:get-chart-data`，其入参契约 MUST 保持：`stockCode`、复权类型（`''` 表示不复权、`'qfq'` 表示前复权）、周期（`d` / `w` / `m`）。复权类型 MUST 映射为行情库口径 `'' → none`、`'qfq' → qfq`；周期 `d / w / m` 原样传递。系统 MUST NOT 因数据源切换而改变渲染层调用方式。

原 `kline:get-data` 通道在渲染层无任何调用方，MUST 予以删除，MUST NOT 保留为无消费方的死通道。

复用 `kline:get-chart-data` 的图表弹窗、形态识别与网格仿真 MUST 无需修改调用代码即可继续工作。

#### Scenario: 图表读取日线前复权
- **WHEN** 用户打开某自选股 K 线弹窗且默认「日线 + 前复权」
- **THEN** 系统以 `period = d`、`adjust = qfq` 读取行情库并按交易日升序返回

#### Scenario: 图表读取不复权
- **WHEN** 用户在 K 线弹窗切换到「不复权」
- **THEN** 系统以 `adjust = none` 读取 `kline_daily_raw` 已存储的量价与涨跌字段

#### Scenario: 图表读取周线与月线
- **WHEN** 用户切换到周线或月线
- **THEN** 系统读取 `kline_weekly_raw / kline_monthly_raw`（不复权）或按日线聚合（复权），与 `market:kline:query` 同口径

#### Scenario: 形态识别读取日线
- **WHEN** 形态识别对某股票执行检测
- **THEN** 传入的 K 线序列来自行情库日线，按交易日升序且相邻记录间隔为日线

#### Scenario: 网格仿真读取不复权日线
- **WHEN** 网格仿真请求某股票的历史日 K
- **THEN** 返回的序列来自行情库 `kline_daily_raw`，为不复权口径

### Requirement: 行情库 K 线到 KlineData 的适配契约

系统 SHALL 在主进程把行情库读取结果映射为 `KlineData`，映射规则 MUST 为：

- `stockCode` 等于请求的股票代码；`adjustType` 回显请求的 `'' | 'qfq'`
- `tradeDate` 取行情库返回的 `tradeDate`；周线与月线为对应周期的 `period_end_date`
- `id` 取该结果集内的递增序号（从 1 开始）
- `createdAt` 与 `updatedAt` 为空字符串
- `open / close / high / low / volume / amount / turnoverRate / amplitude / changeAmount / changePercent` 直接取自行情库读取结果

涨跌额、涨跌幅与振幅 MUST 使用行情库读取时已计算好的值，渲染层 MUST NOT 基于前一日收盘价重新推算。结果 MUST 按 `tradeDate` 升序排列。

#### Scenario: 字段完整映射
- **WHEN** 行情库返回一条日线 `{ tradeDate: '2026-12-03', open: 10.1, high: 10.5, low: 9.9, close: 10.3, changeAmount: 0.2, changePercent: 1.98 }`
- **THEN** 适配后的 `KlineData` 量价与涨跌字段与之一致，`stockCode` 与 `adjustType` 为请求值，`createdAt` 与 `updatedAt` 为空字符串

#### Scenario: 周线日期取周期结束日
- **WHEN** 行情库返回某周记录 `period_start_date = 2026-11-23`、`period_end_date = 2026-11-27`
- **THEN** 适配后的 `tradeDate` 为 `2026-11-27`

#### Scenario: 不重算涨跌字段
- **WHEN** 行情库返回的记录已包含 `changeAmount` 与 `changePercent`
- **THEN** 适配层原样传递，不对其做任何重算

#### Scenario: 返回全量历史
- **WHEN** 用户打开某自选股 K 线弹窗
- **THEN** 适配层返回该股票该周期该复权口径的全部历史记录，不做区间裁剪或分页；需要区间过滤的调用方（如网格仿真按开始日期过滤）在渲染层自行处理

### Requirement: 行情库无数据时的展示

行情库中不存在该股票该周期该复权口径的数据时，读取 MUST 返回空数组。行情库未初始化或读取失败时，系统 MUST 按「无数据」处理，MUST NOT 让自选股图表报错或阻塞自选股页面。

图表 MUST 展示空状态提示，文案为「行情库暂无该股票数据，请先在行情数据页完成同步」，MUST NOT 出现「请先下载」类文案。系统 MUST NOT 在读取路径中触发任何 K 线抓取或同步。

#### Scenario: 该股在行情库中无数据
- **WHEN** 用户打开某只尚未被行情库同步覆盖的自选股 K 线弹窗
- **THEN** 图表区域显示「行情库暂无该股票数据，请先在行情数据页完成同步」，且不发起任何网络请求

#### Scenario: 行情库未初始化
- **WHEN** `market_data.db` 尚未创建或打开失败
- **THEN** 自选股 K 线通道返回空数组，图表展示同一空状态提示，自选股列表与实时行情刷新不受影响

#### Scenario: 切换周期时目标组合无数据
- **WHEN** 用户切换到行情库中无数据的周期与复权组合
- **THEN** 系统回滚到切换前的组合并展示提示，行为与 `kline-period-switch` 一致

### Requirement: 持仓估值使用行情库日线收盘价

持仓市值与组合概览的收盘价 MUST 从行情库 `kline_daily_raw` 读取，MUST NOT 读取业务库 `kline_daily`。估值口径 MUST 固定为不复权，MUST NOT 应用 `adjust_factors`。

历史市值查询 SHALL 取「不晚于指定日期的最近一条」`close`；组合概览 SHALL 取该股票最新一条非空 `close`。取不到收盘价时，系统 MUST 保留既有降级语义：历史市值将该股计入 `missingKlineStocks` 并跳过累加，组合概览将该股标记为 `hasKlineData = false` 且市值为 0。

#### Scenario: 按指定日期取历史收盘价
- **WHEN** 计算 `2026-11-20` 的持仓市值，某股票在 `kline_daily_raw` 中有 `2026-11-20` 与更早的记录
- **THEN** 取用 `2026-11-20` 那一条的不复权 `close`

#### Scenario: 非交易日取最近一条
- **WHEN** 计算 `2026-11-21`（周六）的持仓市值
- **THEN** 取用不晚于该日的最近一个交易日的不复权 `close`

#### Scenario: 组合概览取最新收盘价
- **WHEN** 组合概览计算当前持仓市值
- **THEN** 每只持仓股取 `kline_daily_raw` 中最新一条非空 `close`

#### Scenario: 无收盘价时降级
- **WHEN** 某持仓股在 `kline_daily_raw` 中没有任何记录
- **THEN** 历史市值跳过该股并加入 `missingKlineStocks`，组合概览返回 `hasKlineData = false` 与市值为 0，不抛错

#### Scenario: 估值不使用复权价
- **WHEN** 计算持仓市值且该股票存在复权因子
- **THEN** 使用原始 `close`，不乘以任何 `qfq_factor` 或 `hfq_factor`
