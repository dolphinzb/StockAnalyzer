## 1. 实现请求前跳过判断

- [x] 1.1 在 `electron/services/marketDataSyncService.ts` 的 `collectBarsWithResume` 中，用注入的 `now()` 计算本地当天日期与当天 17:00 时间戳，形成 `beforePublishCutoff` 判定
- [x] 1.2 在循环内 `fetchBars` 调用之前新增分支：当 `cursor >= endDate && endDate >= todayIso && beforePublishCutoff` 时 `break`，不调用 `markRemainder()`，保留原请求后的"当日行情尚未发布"保护作为 17:00 之后的兜底

## 2. 补充单测

- [x] 2.1 在 `tests/unit/marketGapResume.test.ts`（或现有续拉测试文件）新增用例：17:00 前最新交易日为当天且游标已顶到当天时，不发起单日请求、断点保留在最后一个有数据的交易日、任务不失败
- [x] 2.2 新增用例：17:00 或之后同样条件仍发起单日请求，按响应决定结束或推进断点
- [x] 2.3 新增用例：历史交易日"起点与最新交易日重合"仍发起一次请求，确认无数据后结束
- [x] 2.4 回归用例：预取缓存命中后仅请求一次、当天数据已发布时正常推进断点，行为不变

## 3. 验证

- [x] 3.1 运行相关单测并通过
- [x] 3.2 运行 `openspec validate skip-same-day-intraday-probe --strict` 并通过
