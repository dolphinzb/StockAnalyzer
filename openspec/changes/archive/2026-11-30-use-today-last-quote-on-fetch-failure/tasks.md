## 1. 当日实时价缓存

- [x] 1.1 在 `electron/services/priceFetcher.ts` 定义 `CachedRealtimeQuote` 类型（含 `timestamp`）、模块级缓存，以及可单测并导出的纯函数 `getLocalDateString(date)` 与 `filterQuotesByDate(cache, today)`
- [x] 1.2 实现 `recordSuccessfulRealtimeQuotes`，仅 `success` 且现价大于 `0` 的实时条目写入缓存
- [x] 1.3 在 `refreshWatchlistQuotes` 中调用缓存写入，并用 `filterQuotesByDate` 产出当日缓存传给合并函数、同时清理非当日条目

## 2. 股票回退优先级

- [x] 2.1 为 `mergeQuoteUpdates` 增加可选 `todayQuotes` 参数，失败分支按「当日缓存 → 日 K → 跳过」取值
- [x] 2.2 保证缓存回退行整行字段来自同一次成功快照，且回退价不写回缓存

## 3. 指数按天失效

- [x] 3.1 为 `lastSuccessfulIndexData` 增加缓存日期，`parseIndexData(indexResults, timestamp, today)` 成功时同步更新数据与日期
- [x] 3.2 为 `sendIndexUpdate` 增加 `today` 参数，仅当缓存日期等于 `today` 时复用；跨天发送空数组并保持 `status: 'error'`

## 4. 测试与校验

- [x] 4.1 在 `tests/unit/priceFallback.test.ts` 覆盖 `mergeQuoteUpdates` 当日缓存优先、`filterQuotesByDate` 跨天失效、回退价不污染缓存三类用例
- [x] 4.2 补充指数当日复用与跨天不复用旧数据的用例（通过传入不同 `today` 驱动，不依赖真实时钟）
- [x] 4.3 运行 `openspec validate use-today-last-quote-on-fetch-failure --strict` 与相关单测，全部通过
