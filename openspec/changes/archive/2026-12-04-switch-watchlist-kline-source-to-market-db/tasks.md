## 1. 底座：交易日工具与行情库查询能力

- [x] 1.1 新建 `electron/services/tradingDay.ts`，迁入 `localDateYmd` / `lastWeekdayYmd` / `isTradingDay` / `getLastTradingDay`，日历来源改为行情库 `trading_calendar`（`listTradingCalendar`），行情库不可用或日历为空时回退排除周末规则并保留 `warn` 日志
- [x] 1.2 `priceFetcher.ts` 的 `getLastTradingDay` 引用改为 `./tradingDay`，移除对 `klineDownloadService` 的依赖
- [x] 1.3 在 `marketRepository.ts` 新增 `readLatestRawQuotes(db, stockCodes)`：单条 SQL 用 `(stock_code, MAX(trade_date))` 分组联接取每只最新 `kline_daily_raw` 行
- [x] 1.4 在 `marketRepository.ts` 新增 `readRawCloseOnOrBefore(db, stockCode, date, inclusive)` 与 `readLatestRawClose(db, stockCode)`

## 2. 自选股 K 线读取切到行情库

- [x] 2.1 新建 `electron/services/watchlistKline.ts`，实现 `readWatchlistKline(stockCode, adjustType, period)`：复权映射 `'' → none` / `'qfq' → qfq`，周期 `d / w / m` 原样传递，调用 `readMarketKline` 返回全量历史
- [x] 2.2 在 `watchlistKline.ts` 实现 `MarketKlineBar → KlineData` 映射（`id` 序号、`stockCode`/`adjustType` 回显、`createdAt`/`updatedAt` 空串、量价与涨跌字段直传）
- [x] 2.3 `watchlistKline.ts` 捕获行情库未初始化与读取异常，记 `warn` 并返回空数组
- [x] 2.4 `electron/index.ts` 的 `kline:get-chart-data` 后端改为调用 `readWatchlistKline`，删除对 `dbGetChartData` 的引用
- [x] 2.5 删除 `kline:get-data` 通道处理器，以及 `database.getKlineData`、preload `getKlineData`、`KlineAPI.getKlineData`
- [x] 2.6 `src/components/KlineChartDialog.vue` 空状态文案改为「行情库暂无该股票数据，请先在行情数据页完成同步」，删除「请先下载」表述

## 3. 价格回退与持仓估值切到行情库

- [x] 3.1 `electron/services/priceFetcher.ts` 的回退数据获取改为 `readLatestRawQuotes(getMarketDb(), codes)`，行情库不可用时返回空 Map 且不中断刷新
- [x] 3.2 `fundService.getHoldingsMarketValue` 的收盘价查询改为 `readRawCloseOnOrBefore`，保留 `missingKlineStocks` 降级
- [x] 3.3 `fundService.getFundOverview` 的收盘价查询改为 `readLatestRawClose`，保留 `hasKlineData: false` 降级
- [x] 3.4 `KlineFallbackQuote` 类型从 `database.ts` 迁出（随 `getLatestKlineQuotes` 删除），改由 `marketRepository` 提供

## 4. 删除下载能力（后端与契约）

- [x] 4.1 删除 `electron/services/klineDownloadService.ts` 整个文件
- [x] 4.2 删除 `electron/index.ts` 中 `kline:download`、`kline:download-batch`、`kline:batch-progress` 处理器及相关 import
- [x] 4.3 删除 `electron/index.ts` 启动段的 `startKlineDownloadScheduler()` 与 `runStartupCatchUp()` 调用，退出段的 `stopKlineDownloadScheduler()` 调用
- [x] 4.4 `preload/index.ts` 删除 `getKlineData`、`downloadKline`、`downloadKlineBatch`、`onBatchDownloadProgress`、`onKlineUpdated`
- [x] 4.5 `shared/types/index.ts` 删除下载相关类型与 `LatestTradeDateEntry`，并从 `KlineAPI` 接口移除对应方法
- [x] 4.6 `electron/ipcValidation.ts` 删除 `SCHEMAS.klineDownloadBatch` 及仅供下载使用的常量

## 5. 删除下载能力（渲染层）

- [x] 5.1 `src/views/WatchlistView.vue` 删除批量下载按钮、两个下载弹窗挂载点、下载相关状态与处理方法
- [x] 5.2 `src/components/StockItem.vue` / `src/components/StockList.vue` 删除行内「下载K线」按钮与 `download-kline` 事件透传
- [x] 5.3 删除 `src/components/KlineDownloadDialog.vue` 与 `src/components/KlineBatchDownloadDialog.vue`
- [x] 5.4 `src/stores/watchlist.ts` 删除 `downloadKline` / `downloadKlineBatch` / `handleBatchProgress` / 下载状态与进度订阅
- [x] 5.5 `src/components/LogViewer.vue` 删除「自动下载完成」日志高亮规则；`src/stores/patternScan.ts` 删除 `onKlineUpdated` 订阅与自动重算；`src/utils/klinePeriodSummary.ts` 随下载弹窗删除

## 6. 清理业务库 K 线访问代码

- [x] 6.1 `electron/database.ts` 删除 `saveKlineData`、`getChartData`、`getKlineData`、`getLatestTradeDates`、`getLatestKlineQuotes`
- [x] 6.2 `electron/database.ts` 删除仅被上述函数使用的 `KLINE_TABLES` / `tableOf` / `rowToKlineData` / `getCurrentPeriodStart`
- [x] 6.3 全仓搜索确认无残留引用：`klineDownloadService`、`saveKlineData`、`getLatestTradeDates`、`downloadKline`、`onKlineUpdated`、`tableOf`、`getCurrentPeriodStart`、`getKlineData`、`kline:get-data`

## 7. 测试调整与回归

- [x] 7.1 删除下载与业务库 K 线读写相关单测：`klineBatchDownload`、`klineIncrementalDownload`、`klineMultiPeriodDownload`、`klinePeriodOverwrite`、`klineLatestTradeDates`、`klineCurrentPeriod`
- [x] 7.2 删除 `klinePeriodTable`、`klineFallbackQueries`；改写 `priceFallback` 的模块 mock 与类型来源；`fundCodeRecognition` 移除已删函数的校验用例
- [x] 7.3 更新 `ipcChannelContracts` / `ipcValidation` 测试，移除 `kline:download-batch` 契约用例
- [x] 7.4 新增 `watchlistKline` 适配层单测：复权/周期映射、`id` 与元字段补全、周线取 `period_end_date`、全量历史、空结果与行情库不可用
- [x] 7.5 新增行情库价格回退单测：批量单条查询、不复权取值、日期边界与 inclusive 语义、无数据降级
- [x] 7.6 运行 `npx vue-tsc --noEmit`、`npm test`、`npm run lint`：类型通过、625 个用例全部通过；lint 仅剩 2 个存量错误（`electron/index.ts` 的 `loadDevServer`、`marketSuspensionService.ts` 的 `getLatestTradeDate`，均为本次变更前已存在）
