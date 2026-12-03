## 1. 批量计划与策略原语

- [x] 1.1 在 `electron/services/marketSyncPolicy.ts` 增加 `SOHU_BATCH_SIZE = 50` 与 `SOHU_BATCH_ENABLED = true` 常量
- [x] 1.2 新增纯函数 `buildSohuBatchPlans()`：按 `previousTradingDay(firstMissingDate)` 分桶，每桶不超过 50 只证券，输出每批的请求起点、终点与证券代码列表
- [x] 1.3 扩展 `MarketIncrementalSummary`（`electron/services/marketRepository.ts`），为每个真实缺口任务提供 `firstMissingDate`，供批量计划使用，不改变 `realGapTaskKeys` 的既有语义
- [x] 1.4 补单测：分桶按请求起点聚合、超过 50 只自动拆批、`suspension_covered` 不进批、`suspensionDataState !== 'ok'` 时全部按真实缺口进批

## 2. 搜狐批量客户端

- [x] 2.1 在 `electron/services/sohuKlineClient.ts` 新增多 code 的 `hisHq` URL 构造，保留 `period=d&order=A&stat=0&rt=json` 等参数
- [x] 2.2 新增 `parseSohuHistoryBatch()`：按 `entry.code` 分组返回 `Map<cnCode, MarketKlineItem[]>`；`{}` 返回空 Map；`status=2 non-existent` 跳过；其它非 0 状态抛错；静默缺失 code 不出现在 Map 中
- [x] 2.3 让现有 `parseSohuHistory()` 委托给批量解析器并取单只结果，保持字段映射、升序排序与振幅计算不变
- [x] 2.4 新增 `getHistoryKlines(symbols, options)` 批量接口；现有 `getHistoryKline()` 保留为单股兜底并可委托实现
- [x] 2.5 补 `tests/unit/sohuKlineClient.test.ts`：多 code URL、按 code 拆分、`{}` 空响应、`status=2`、异常状态、缺失 code、GBK 解码、单股 API 行为不回归

## 3. 同步服务批量预取与缓存

- [x] 3.1 在 `createMarketSyncService()` 内新增本次增量 run 级缓存 `Map<symbol, DailyBarRow[]>`，并在 `incremental()` 开始时清空
- [x] 3.2 `incremental()` 在校验通过后、开始调度前，按 `SOHU_BATCH_ENABLED` 与 `mode === 'incremental'` 构建批量计划，经现有 `limited()` 限流器预取并写入 run 缓存
- [x] 3.3 修改 `fetchBars()`：命中 run 缓存时返回缓存序列在 `[startDate, endDate]` 内的子集；未命中时保持原有单股 `sdk.getHistoryKline()` 调用与 `toDailyBars()` 逻辑
- [x] 3.4 批次 HTTP 500、解析异常或重试耗尽时只记录日志并保持该批缓存为空，不把任务标记为 `failed`；由单股兜底沿用 `handleFailure()` 的重试与失败语义
- [x] 3.5 确认全量回填模式不进入批量预取；退市证券不与在市证券混批；`suspension_covered` 任务不进入批次且 `last_success_date` 不变
- [x] 3.6 `start()` 在 `sync_mode = incremental` 续跑时执行与 `incremental()` 相同的批量预取；全量回填续跑不预取

## 4. 兼容性与不变量

- [x] 4.1 确认 `incremental()` 的入口、校验顺序、停牌刷新、`computeIncrementalTaskKeys()` 与 `startScheduler()` 调用顺序不变
- [x] 4.2 确认每只证券仍以自身 `firstMissingDate` 为写入起点，`previousTradingDay(firstMissingDate)` 的 bar 只参与因子推导，不写入新增日线
- [x] 4.3 确认 `upsertDailyRaw()`、`closeSuspensionEventsForBars()`、周/月派生、质量异常与因子刷新链路完全不变
- [x] 4.4 确认不新增 IPC 通道、UI 入口、数据库迁移、每日自动调度器或 npm 依赖；`SOHU_BATCH_ENABLED = false` 时网络请求模式与变更前一致

## 5. 验证与回归

- [x] 5.1 在 `tests/unit/marketSync.test.ts` 增加批量增量用例：多只证券一次批请求、各自断点推进、因子与周/月派生仍按原有链路执行
- [x] 5.2 增加回退用例：批次 HTTP 500 后单股请求被触发；`{}` 与缺失 code 不失败整批；单股兜底失败仍走既有 `handleFailure()`
- [x] 5.3 增加停牌联动用例：`suspension_covered` 不进批且断点不变；停牌数据非 `ok` 时全部进批；复牌后重新进批
- [x] 5.4 运行 `npm test` 与 `npm run typecheck`，确认新增与既有单测、类型检查全部通过
- [x] 5.5 用真实行情库手工回归一次增量更新：核对新增日线行数、`adjust_factors` 覆盖、周/月派生结果与批量前一致，并观察 1~2 个交易日确认停牌覆盖与复牌恢复行为
- [x] 5.6 增加 `start()` 增量续跑批量预取的单测，并验证批量请求仍按限速节奏发出
