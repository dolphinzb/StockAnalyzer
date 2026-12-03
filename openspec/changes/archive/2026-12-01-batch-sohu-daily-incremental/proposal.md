## Why

行情库增量更新目前按「一证券一个 `raw_daily` 任务」执行，每个任务向搜狐 `hisHq` 发一次单股请求；在默认 3 req/s 限速下，5500+ 只证券跑完约需 30 分钟。实测 `hisHq` 支持逗号分隔的多个 `code`（50 只/批全部正常返回），可把网络请求数从约 5500 次降到约 110 次。

此前批量化的全局起点会被停牌股断点污染；`exclude-confirmed-suspended-stocks` 已归档，提供了 `classifyIncrementalTasks()` 与 `suspensionDataState`，现在可以基于真实缺口计算批量起点并排除停牌覆盖任务。

## What Changes

- 在增量更新中新增批量预取：仅对 `is_active = 1` 且被分类为真实缺口的日线任务，按请求起点分桶，每桶最多 50 只证券，以一次 `hisHq` GET 拉取共享区间 `[批内最早请求起点, 最新交易日]` 的原始日线。
- 批量响应按 `code` 拆分为每只证券的日线序列并缓存；各任务仍按自己的 `firstMissingDate` 过滤写入，并保留前一交易日 bar 用于除权除息判定。`upsertDailyRaw`、周/月派生、复权因子刷新、`last_success_date` 推进与重试语义保持不变。
- 中断的增量续跑复用批量预取：当 `sync_mode = incremental` 且存在 pending 任务时，`start()` 在启动调度前执行与 `incremental()` 相同的批量预取；全量回填仍不使用批量。
- 批量起点基于 `classifyIncrementalTasks()` 的结果：`suspension_covered` 任务不进入批次；`suspensionDataState !== 'ok'` 时保守回退，不排除任何任务，继续按旧口径执行。
- 加固搜狐响应处理：按 `entry.code` 分组；`{}` 空响应与静默缺失 code 视为「本批无数据」，不使整批失败；`status=2 non-existent` 跳过；退市证券不和在市证券混批，避免实测会触发的 HTTP 500。
- 失败回退：批次遇到 HTTP 500 或重试耗尽后，该批证券回退到原有单股请求路径，确保可用性。
- 本变更不新增命令或 UI 入口，仅替换 `market:sync:incremental` 的原始日线获取实现；现有「增量更新」按钮的触发方式、停牌分类、断点推进与因子语义均保持不变。
- 无破坏性接口或数据契约变更；不新增数据库表、IPC、UI、自动调度器或 npm 依赖；不改变自选股 K 线下载链路。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `market-data-sync`: 增量日线获取从逐股请求改为批量预取；新增批量起点与停牌分类的约束、退市隔离、异常响应与单股回退行为；任务状态机、断点与因子语义保持不变。

## Impact

- 依赖但不修改：`market-suspension-tracking` 提供的 `classifyIncrementalTasks()`、`suspensionDataState` 与停牌覆盖任务跳过逻辑。
- 修改：`electron/services/sohuKlineClient.ts`（批量 URL、按 code 解析、`{}` 与缺失 code 处理）、`electron/services/marketDataSyncService.ts`（分类结果驱动的分桶、预取缓存、`fetchBars` 兜底）、`electron/services/marketSyncPolicy.ts`（批量大小常量），以及 `tests/unit/marketSync.test.ts`、`tests/unit/sohuKlineClient.test.ts` 等相关测试。
- 不修改：`shared/types/index.ts`、`electron/index.ts`、`preload/index.ts`、`src/views/MarketDataView.vue`、数据库迁移、业务库 `stockanalyzer.db`、证券池与交易日历链路。
- 预期收益：全市场增量从约 30 分钟降到 1~2 分钟，网络请求从约 5500 次降到约 110 次。
