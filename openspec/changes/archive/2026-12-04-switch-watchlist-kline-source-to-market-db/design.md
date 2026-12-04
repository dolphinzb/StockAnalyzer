## Context

自选股 K 线当前由业务库 `stockanalyzer.db` 的 `kline_daily/weekly/monthly` 提供，写入方只有 `klineDownloadService`（手动单只 / 批量 / 日终 15:10 自动 / 启动补跑）。行情库 `market_data.db` 已有全市场日线 `kline_daily_raw` + 复权因子 `adjust_factors` + 派生的周/月 `kline_*_raw`，并提供只读通道 `market:kline:query`（`readMarketKline`）。

三处渲染层调用方共用 `klineAPI.getChartData(stockCode, adjustType, period)`：`KlineChartDialog`（自选股图表）、`patternScan`（形态识别，固定日线）、`GridSimulationTab`（网格仿真，固定不复权日线）。两处主进程读者直连业务库：`priceFetcher` 的价格回退（`getLatestKlineQuotes`）与 `fundService` 的持仓估值（两处 `SELECT close FROM kline_daily`）。

约束：
- 行情库与业务库是独立文件、独立连接，禁止 ATTACH 混用。
- 行情库没有单只按需同步能力，`MarketSyncService` 只有全市场批量入口。
- 行情库周/月表的 `period_end_date` 是对外日期，`is_final` 标记未完成周期，且不存涨跌字段（读时补算）。
- 业务库 `adjust_type` 只有 `'' | 'qfq'`，行情库复权口径为 `none | qfq | hfq`。

## Goals / Non-Goals

**Goals:**
- 自选股图表、形态识别、网格仿真的 K 线数据全部来自行情库，且三处调用协议不变。
- 删除自选股 K 线下载的全部入口与后端（手动、批量、定时、启动补跑、进度事件）。
- 价格回退与持仓估值切到行情库，删除下载后不留下无数据来源的功能。
- 业务库 K 线表保留表结构与历史数据，仅停止写入。

**Non-Goals:**
- 不实现单只按需同步，不新增行情库写入能力。
- 不新增后复权（`hfq`）选项，图表仍只有「前复权 / 不复权」。
- 不做业务库与行情库的数值对账工程，不迁移业务库历史 K 线数据。
- 不修改自选股实时行情轮询、阈值高亮、告警逻辑。
- 不删除业务库 K 线表，不清空历史数据。

## Decisions

### D1 保留 `kline:get-chart-data` 通道名，替换其后端数据源；删除 `kline:get-data`

`kline:get-chart-data` 的通道名、入参、返回值类型全部不变，只把实现从 `database.getChartData` 换成行情库读取 + 适配。

理由：图表、形态识别、网格仿真三处调用方共用 `getChartData`，替换后端即可零改动覆盖三处；换通道名需要同时改三处调用、preload、类型、契约测试，收益为零。

`kline:get-data`（`database.getKlineData`）在渲染层没有任何调用方，仅 preload 暴露，属死通道，随本变更一并删除（含 `KlineAPI.getKlineData` 与 `getKlineData` 实现）。网格仿真规格中提及该方法的文本同步改为 `getChartData`，不为了不动规格而保留无调用方的通道。

替代方案：让三处直接调 `market:kline:query`。被否——需要三处各自做 `MarketKlineBar → KlineData` 适配，且破坏现有 IPC 契约测试基线。

### D2 新增主进程适配层 `electron/services/watchlistKline.ts`

```ts
readWatchlistKline(stockCode, adjustType: '' | 'qfq', period: 'd'|'w'|'m'): KlineData[]
```

内部：`'' → 'none'`、`'d'|'w'|'m'` 原样 → 调 `readMarketKline(getMarketDb(), {stockCode, period, adjust})` → `toKlineData()` 映射。

映射规则：
- `id` = 数组下标 + 1（与 `MarketKlineView.toKlineData` 现有占位策略一致）
- `stockCode` = 入参代码；`adjustType` = 回显入参（`'' | 'qfq'`）
- `tradeDate` = `MarketKlineBar.tradeDate`（周/月为 `period_end_date`）
- `createdAt` / `updatedAt` = `''`
- 量价字段同名直传；`changeAmount / changePercent / amplitude / turnoverRate` 由行情库读时补算结果直接使用，前端不退算

区间裁剪由调用方自行处理：网格仿真在渲染层按开始日期过滤，形态识别与图表使用全量历史，适配层不提供 `startDate` / `endDate` 入参。

### D3 行情库不可用与无数据都返回空数组

- `getMarketDb()` 未初始化会抛错：适配层捕获、记 `warn`、返回 `[]`。
- 查询结果为空：返回 `[]`。

渲染层统一走「无数据」分支，`KlineChartDialog` 空状态文案改为「行情库暂无该股票数据，请先在行情数据页完成同步」。不区分「查询失败」与「确实无数据」，避免为一个可自愈的场景增加前端状态机。

替代方案：抛错让前端显示错误态。被否——行情库初始化失败不应让自选股图表报错弹窗，空态提示已能引导用户。

### D4 周/月日期采用 `period_end_date`

沿用 `readMarketKline` 现有语义（`marketRepository.ts` 对周/月返回 `periodEndDate`）。影响面：图表日期轴标签、周期切换的标记归集。形态标记只在日线视图显示，故对形态识别无影响；网格仿真只用日线，也无影响。

### D5 价格回退改为行情库单条批量查询

在 `marketRepository` 新增：

```ts
readLatestRawQuotes(db, stockCodes: string[]): Map<string, KlineFallbackQuote>
```

单条 SQL：以 `(stock_code, MAX(trade_date))` 分组联接取每只最新一行，字段取 `open/high/low/close/change_amount/change_percent`。

语义变化：业务库原规则是「不复权优先，无则退回 qfq」；行情库 `kline_daily_raw` 本身就是不复权事实行，`adjust_type` 维度不存在，因此「退回 qfq」分支随之取消。

保留不变：新鲜度判定（`trade_date >= 前一交易日`）、字段映射（现价取 `close`、昨收取 `close - change_amount`）、NULL 透传、与实时价同权、下发优先级。

**BREAKING**：`market_data.db` 不可用时回退价不可用（原规格要求「行情库坏了回退也能工作」，该约束随数据源迁移一并撤销）。

### D6 持仓估值改为行情库收盘价查询

在 `marketRepository` 新增两个查询：
- `readRawCloseOnOrBefore(db, stockCode, date)`：指定日或之前最近一条 `close`
- `readLatestRawClose(db, stockCode)`：最新一条非空 `close`

`fundService` 的两处 `SELECT close FROM kline_daily` 分别替换。估值仍固定不复权口径（`kline_daily_raw` 天然满足），`missingKlineStocks` 与 `hasKlineData: false` 降级分支保持原样。

### D7 交易日工具从下载服务迁出为独立模块

新建 `electron/services/tradingDay.ts`，迁入 `localDateYmd` / `lastWeekdayYmd` / `isTradingDay` / `getLastTradingDay`，日历来源从 `stock-sdk.getTradingCalendar()` 改为行情库 `trading_calendar` 表（`listTradingCalendar`）；行情库不可用或日历为空时回退「排除周末」规则，并保留原有 `warn` 日志。

理由：`priceFetcher.getPreviousTradingDay` 依赖 `getLastTradingDay`，删下载服务必须先落地该模块；顺带去掉一处 `stock-sdk` 运行时依赖，日历与本应用其它交易日判定同源。

### D8 删除 `onKlineUpdated` 事件与形态识别的自动重算订阅

事件唯一发送点是下载服务写库之后。数据源改为行情库后，本应用不再在用户操作路径上写入 K 线，保留一个永不触发的订阅没有意义。`KlineAPI.onKlineUpdated`、`preload` 的 `kline:updated` 订阅、`patternScan.setupKlineUpdateListener` / `disposeKlineUpdateListener` 一并删除。

权衡：行情同步在形态识别页打开期间完成时，页面不会自动刷新（重新选股或重新进入页面会拉取最新数据）。该自动重算未写入任何规格，属实现便利，接受此退化。

替代方案：由行情同步服务写库后广播同一事件。被否——全市场同步逐股写入，事件会变成高频噪声，且需要把窗口广播能力注入同步服务，成本高于收益。

### D9 业务库 K 线读取函数整体删除

`database.ts` 删除 `saveKlineData`、`getChartData`、`getKlineData`、`getLatestTradeDates`、`getLatestKlineQuotes`，以及仅服务于它们的 `KLINE_TABLES` / `tableOf` / `rowToKlineData`（若无其它引用）。

三张表与历史数据保留：不做迁移、不 DROP，便于回溯与回滚。

### D10 删除下载能力与死通道的完整边界

后端：`electron/services/klineDownloadService.ts` 整文件删除；`kline:download`、`kline:download-batch`、`kline:batch-progress`、`kline:updated`、`kline:get-data` 通道删除；启动调度 `startKlineDownloadScheduler`、启动补跑 `runStartupCatchUp`、退出 `stopKlineDownloadScheduler` 调用删除。

契约：`shared/types` 中 `KlineDownloadInput` / `KlineDownloadResult` / `KlineDownloadPeriodResult` / `KlineBatchDownloadInput` / `KlineBatchStockResult` / `KlineBatchDownloadSummary` / `KlineBatchProgressPayload` / `LatestTradeDateEntry` 删除；`KlineAPI` 去掉 `getKlineData` / `downloadKline` / `downloadKlineBatch` / `onBatchDownloadProgress` / `onKlineUpdated`；`ipcValidation` 删除 `SCHEMAS.klineDownloadBatch` 与相关 `ADJUST_TYPES` 引用（若仍被其它 schema 使用则保留）。

渲染层：`WatchlistView` 的批量下载按钮与两个下载弹窗、`StockItem` / `StockList` 的行内下载按钮与事件、`KlineDownloadDialog.vue`、`KlineBatchDownloadDialog.vue`、`stores/watchlist.ts` 的下载方法与进度状态、`LogViewer` 的自动下载日志高亮规则，全部删除。

## Risks / Trade-offs

- **行情库覆盖不全导致空图** → 图表空状态文案明确指向「请先在行情数据页完成同步」；不在本 change 引入按需拉取，覆盖缺口由行情同步能力承担。
- **前复权数值与旧数据不一致**（行情库为本地因子推导，旧值为数据源直供）→ 这是统一事实源的必然代价；形态识别与网格仿真的历史结论可能变化。不做对账工程，改为在规格中声明行情库为唯一口径。
- **行情库 `trading_calendar` 为空时交易日判定退化为周末规则** → 节假日会被当作交易日，使回退价新鲜度判定偏严（表现为回退价不可用，而非错误价格）。保留 `warn` 日志便于定位。
- **持仓股不在证券池时估值缺数据** → 保留 `hasKlineData: false` 降级展示，不新增补数逻辑。
- **删除形态识别自动重算** → 用户需重新选股或重进页面才能看到最新形态；接受（见 D8）。
- **删除通道属破坏性变更** → 无外部调用方（单机应用，preload 为唯一消费者），通过类型检查保证内部一致性。

## Migration Plan

1. 先落地 `tradingDay.ts` 与 `marketRepository` 的三个新查询函数（不动调用方），保证编译通过。
2. 切换 `kline:get-chart-data` / `kline:get-data` 后端到 `watchlistKline.ts`，验证图表/形态/网格三处可正常出图。
3. 切换 `priceFetcher` 回退数据源与 `fundService` 两处估值查询。
4. 删除下载服务、通道、preload 方法、类型、schema、前端入口与状态。
5. 清理 `database.ts` 无引用函数与相关单测。

无数据库迁移脚本。回滚策略：整体回退代码即可，业务库历史 K 线仍在，回退后下载功能随代码恢复。

## Open Questions

- 是否需要在自选股页顶部增加「行情库尚未同步 / 数据滞后」的全局提示？（本 change 只做图表内空状态提示，全局提示留待后续）
- 业务库三张 K 线表最终是否在后续 change 中清理（DROP）？本 change 明确保留。
