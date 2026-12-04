## 1. 重试策略常量与工具

- [x] 1.1 在 `electron/services/marketSyncPolicy.ts` 新增 `SOHU_BATCH_MAX_RETRIES = 3`，并在注释中说明「初始请求 + 3 次重试」；不修改任务级 `MAX_AUTO_RETRIES`
- [x] 1.2 确认可复用 `computeNextRetryAt()`、`extractRetryAfterMs()`、`describeSyncError()`、`limited()`、`now`、`sleep`、`random` 与 `stopped`，无需新增工具函数

## 2. 批量预取重试实现

- [x] 2.1 在 `electron/services/marketDataSyncService.ts` 的 `prefetchIncrementalBars()` 中，将单次 `limited(() => getHistoryKlines(...))` 改为最多 `SOHU_BATCH_MAX_RETRIES + 1` 次的循环；每次重试前检查 `stopped`
- [x] 2.2 每次失败后用 `extractRetryAfterMs(error)` 与 `computeNextRetryAt({ retryCount: attempt + 1, now: now(), retryAfterMs, random })` 计算下次时间，得到约 1s、2s、4s + 抖动的退避，并尊重 `Retry-After`
- [x] 2.3 退避等待按不超过 500ms 分段 `sleep`，每段后检查 `stopped`；停止后立即放弃剩余重试与后续批次，不发送新的批量请求
- [x] 2.4 每次失败记录 warn（批次证券数、请求起止日期、第几次重试、退避时长、`describeSyncError(error)`），重试耗尽或停止后记录最终放弃日志
- [x] 2.5 保持重试耗尽后的既有行为不变：写入缓存的操作只在成功时进行；失败时缓存保持为空，由 `fetchBars()` 单股兜底，任务状态与因子语义不变

## 3. 测试验证

- [x] 3.1 在 `tests/unit/marketSync.test.ts`（或新增批量预取测试文件）中补用例：首次 HTTP 500、第二次成功 → 只重试 1 次、缓存写入、单股兜底请求数为 0
- [x] 3.2 补用例：连续 4 次失败 → 重试 3 次后放弃、缓存为空、该批证券执行单股兜底
- [x] 3.3 补用例：HTTP 404 或解析异常同样触发重试，验证不按错误类型区分
- [x] 3.4 补用例：退避等待期间 `stopped = true` → 不发起后续重试与后续批次
- [x] 3.5 补用例：每次重试均经过 `limited()`，相邻请求放行间隔不小于当前配置的最小间隔
- [x] 3.6 运行 `npm test -- --runInBand tests/unit/marketSync.test.ts`（或项目现有测试命令）确认相关用例通过，且 `sohuKlineClient` / `marketSync` 既有测试无回归
