## 1. 工作池事件循环让出

- [x] 1.1 在 `WorkerPoolOptions` 增加可注入的 `yieldToEventLoop?: () => Promise<void>`，默认使用 `setImmediate` 让出主进程事件循环
- [x] 1.2 `runWorkerPool()` 每完成一个任务后调用让出点，再继续领取下一个任务，并保证并发上限与任务顺序不变
- [x] 1.3 补 `tests/unit/marketSync.test.ts`：连续快速任务时让出点被调用指定次数；既有并发上限测试不回归

## 2. 增量因子刷新只读取必要数据

- [x] 2.1 在 `electron/services/marketRepository.ts` 新增 `readLatestAdjustFactor(db, stockCode, adjust)`，按 `trade_date DESC LIMIT 1` 返回最近因子值
- [x] 2.2 改造 `refreshIncrementFactors()`：使用最近 qfq/hfq 因子值判断库内因子可用性，不再为每次增量任务读取并构造全历史因子 Map
- [x] 2.3 用 `deriveSohuFactors(bars)` 判定增量区间是否发生除权除息；检测到事件或库内因子缺失时仍调用 `rebuildFactorsFromRaw()`，无事件时只沿用最近因子为 `newDates` 写入因子
- [x] 2.4 清理 `refreshIncrementFactors()` 中不再使用的 `mergeSohuFactors()` / `lastStoredFactor()` 调用与相关 import
- [x] 2.5 补单测：无事件路径不读取全历史因子；区间首日除权仍全量重算且因子结果不变；库内无因子时全量重算；非法因子仍按 `factor_invalid` 记录

## 3. 验证与回归

- [x] 3.1 运行 `npm test` 与 `npm run typecheck`，确认新增与既有测试全部通过
- [x] 3.2 用真实行情库手工回归一次增量更新：页面状态与当前证券持续刷新，不再出现“页面无响应但日志在跑”；日线、因子、周/月派生覆盖结果与修正前一致
  - 已验证通过。
