## 1. 批计划与单批拉取抽取

- [x] 1.1 在 `electron/services/marketDataSyncService.ts` 中新增 `buildRangePrefetchPlans`，把现有 `prefetchRangeBars` 前段的锚点读取、兜底锚点、`buildSohuBatchPlans` 生成逻辑搬入，返回 `{ plans, securityByCode }`
- [x] 1.2 新增 `fetchRangeBatch(plan, securityByCode)`，把现有单批 `getHistoryKlines` 请求、`toDailyBars` 转换、成功写入 `runDailyBarCache`、重试耗尽后删除该批缓存、以及 `requests` 计数搬入，返回该批 `stockCodes`
- [x] 1.3 确认 `fetchRangeBatch` 保留 `SOHU_BATCH_MAX_RETRIES` 退避重试与 `limited()` 限速，且失败不抛出、只降级为空缓存

## 2. 全市场批循环改造

- [x] 2.1 在 `updateKlineRange` 的 `scope = 'market'` 分支改为「生成计划 → 逐批 `fetchRangeBatch` → 批内逐只 `updateSingleRange`」
- [x] 2.2 在批内每只处理结束后（含抛错分支）执行 `runDailyBarCache.delete(symbol)`，确保失败路径不漏删
- [x] 2.3 把 `processed` / `successCount` / `failedCount` / `barsTotal` / `requestsTotal` / `issueTotal` / `firstDate` / `latestDate` / `failures` 改为跨批累加，保持最终 `success` 判定与错误文案与改动前一致
- [x] 2.4 保持 `scope = 'stock'` 分支与 `SOHU_BATCH_ENABLED = false` / 无批量 SDK 时的逐只单股路径不变
- [x] 2.5 核对增量同步 `prefetchIncrementalBars` 与调度器的 `runDailyBarCache` 使用方式未被改变

## 3. 测试与校验

- [x] 3.1 在 `tests/unit/marketKlineUpdate.test.ts` 增加用例：目标证券超过 50 只时，第一批的写入发生在第二批批量请求之前（批间严格串行、无全量预取）
- [x] 3.2 增加用例：某一批批量请求失败时该批证券回退到单股请求，其余批次不受影响，最终计数正确
- [x] 3.3 复核并更新依赖处理顺序的既有断言（处理顺序由 `targets` 顺序改为批计划顺序）
- [x] 3.4 运行 `npx vitest run tests/unit/marketKlineUpdate.test.ts`，全部通过
- [x] 3.5 运行 `openspec validate fix-market-kline-update-memory`，通过且无新增 spec 校验错误
