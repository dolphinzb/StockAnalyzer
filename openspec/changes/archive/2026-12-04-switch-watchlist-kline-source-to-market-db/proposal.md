## Why

自选股 K 线现在有两套数据来源：业务库 `stockanalyzer.db` 的 `kline_*` 表由自选股下载链路写入，行情库 `market_data.db` 由全市场同步链路写入。同一只股票存在两份数值口径不同、新鲜度不同的 K 线，且自选股链路只覆盖用户手动下载过的代码。

本次把自选股 K 线的读取统一到行情库，并移除自选股侧的下载能力，作为「K 线数据源收敛到行情库」系列迁移的第一个功能点。

## What Changes

- 自选股 K 线图表（`KlineChartDialog`）改为只读行情库 `market_data.db`，不再读业务库 `kline_*` 表。
- `kline:get-chart-data` 通道的后端实现改读行情库，返回结构与 `KlineData` 保持一致，图表、形态识别、网格仿真三处调用方无需改动调用协议。
- 自选股 K 线**手动下载**功能移除：单只下载弹窗、行内「下载K线」按钮、批量下载弹窗、批量下载按钮、下载进度状态。
- 自选股 K 线**自动下载**功能移除：日终 15:10 定时调度、启动补跑、增量断点计算。
- **BREAKING** 移除 `kline:download`、`kline:download-batch`、`kline:batch-progress`、`kline:updated` 四个通道及对应 preload 方法、`shared/types` 下载类型、`ipcValidation` 下载 schema。
- **BREAKING** 移除无调用方的 `kline:get-data` 通道及其 `getKlineData`、preload `getKlineData`、`KlineAPI.getKlineData`，不保留死通道。
- 价格回退（实时行情缺失时用最新日 K 收盘价兜底）改为读行情库，保持既有新鲜度判定与下发语义不变。
- 持仓估值（`fundService` 历史市值与组合概览的最新收盘价）改为读行情库。
- 行情库无该股 K 线时，图表显示「行情库暂无该股票数据，请先在行情数据页完成同步」，不新增按需单只拉取能力。
- 业务库 `kline_daily` / `kline_weekly` / `kline_monthly` 三张表**保留表结构与历史数据**，仅停止写入，不执行删表或清空。

## Capabilities

### New Capabilities

- `watchlist-kline-source`: 自选股 K 线的统一数据来源：图表 / 形态识别 / 网格仿真经 `kline:*` 通道读行情库，`MarketKlineBar → KlineData` 适配契约，行情库无数据时的展示，持仓估值改用行情库日线收盘价。

### Modified Capabilities

- `kline-download`: 移除自选股 K 线手动下载与自动下载的全部能力要求。
- `kline-period-storage`: 业务库周期表降级为只读历史归档，移除周期表映射的读写职责与「估值/形态绑定业务库日线」的约束。
- `kline-period-switch`: 空数据提示文案改为行情库同步提示，周期切换的数据来源改为行情库。
- `kline-price-fallback`: 日 K 回退数据的来源由业务库 `kline_daily` 改为行情库 `kline_daily_raw`，取消「行情库不可用时回退仍可用」的约束。
- `market-kline-query`: 撤销「不得复用或修改 `klineAPI` 读取路径」的约束，明确自选股通道与行情库查询通道共用同一读取层。
- `market-data-storage`: 撤销「现有读取路径不变、自选股仍读 `stockanalyzer.db`」的约束，改为自选股读取路径迁至行情库、业务库 K 线表保留为只读归档。
- `grid-trading-simulation`: 网格仿真的历史日 K 来源写明为行情库，取数通道收敛到 `klineAPI.getChartData`。

## Impact

**主进程**
- `electron/index.ts`：删除 `kline:download`、`kline:download-batch`、`kline:batch-progress`、`kline:get-data`；`kline:get-chart-data` 改走行情库；移除启动调度与启动补跑、退出停止调度。
- `electron/services/klineDownloadService.ts`：整体删除；其中 `getLastTradingDay` / `isTradingDay` / `localDateYmd` / `lastWeekdayYmd` 需迁移到独立交易日工具模块（`priceFetcher.ts` 依赖）。
- `electron/database.ts`：`getChartData` / `getKlineData` / `getLatestTradeDates` / `saveKlineData` 失去调用方后删除；`getLatestKlineQuotes` 改由行情库实现。
- `electron/services/priceFetcher.ts`：回退数据源切到行情库，交易日工具改引用新模块。
- `electron/services/fundService.ts`：两处 `SELECT close FROM kline_daily` 改为行情库查询。
- `preload/index.ts`、`shared/types/index.ts`、`electron/ipcValidation.ts`：同步删改通道、类型与 schema。

**渲染层**
- `src/views/WatchlistView.vue`、`src/components/StockItem.vue`、`src/components/StockList.vue`、`src/components/KlineDownloadDialog.vue`、`src/components/KlineBatchDownloadDialog.vue`、`src/stores/watchlist.ts`、`src/components/LogViewer.vue`：删除下载入口、弹窗、下载状态与日志高亮规则。
- `src/components/KlineChartDialog.vue`：空状态文案改为行情库同步提示。

**规格与测试**
- 与下载、业务库 K 线写入、价格回退来源相关的单测需删除或重写：`klineBatchDownload`、`klineIncrementalDownload`、`klineMultiPeriodDownload`、`klineLatestTradeDates`、`klinePeriodOverwrite`、`priceFallback`、`klineFallbackQueries`、`ipcChannelContracts`、`ipcValidation`。

**非目标**
- 不引入行情库单只按需同步。
- 不增加后复权（`hfq`）选项，图表复权仍只有「前复权 / 不复权」。
- 不删除业务库 K 线表，不清空历史数据。
- 不改变自选股列表实时行情轮询与价格显示逻辑。
