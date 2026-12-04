## Why

行情库增量更新的批量预取把搜狐 `hisHq` 请求从约 5500 次降到约 110 次，但实际运行中这些批量请求约 10% 返回 HTTP 500。已归档的 `skip-same-day-intraday-probe` 处理了另一类错误来源：17:00 前任务层对当天的单股单日请求会遇到 500/503，该变更在请求前跳过。但批量预取本身（请求区间 `[批内最早起点, latestTradeDate]` 的多日请求）仍会因服务端瞬时故障返回 500：当前 `prefetchIncrementalBars()` 在批次失败后只记录一条 warn 就直接放弃缓存，使该批最多 50 只证券全部回退单股请求；若失败源于服务端瞬时抖动，这批单股请求很可能继续失败并各自进入任务级重试，反而放大请求量。需要在批量层加入少量有限重试，覆盖瞬时故障、降低无谓的单股回退。

## What Changes

- 在批量预取中引入批次级有限重试：单次批量请求失败后，最多自动重试 3 次（初始请求 + 3 次重试 = 最多 4 次请求），仍失败才回退单股。
- 重试退避复用现有任务级原语：基础延迟 1000ms、指数因子 2（约 1s、2s、4s）、0～500ms 抖动、上限 60000ms，并取 `Retry-After` 与计算延迟的较大值；每次重试前仍经过现有 `limited()` 限速。
- 不对错误类型做 4xx/5xx 区分：除显式 `stopped` 停止信号外，任何批次异常都按同一规则重试；不改变 `defaultFetchBytes`，不新增 `status` 字段。
- 重试等待必须可中断：按不超过 500ms 分段 sleep，每段检查 `stopped`；停止后不再发起剩余重试与后续批次。
- 每次重试与最终放弃都记录结构化日志（批次大小、区间、第几次重试、错误摘要），便于定位偶发 500 的批次与代码组合。
- 重试耗尽后的行为与现状一致：缓存为空、该批证券回退单股请求、任务失败语义不变。
- 无破坏性接口或数据契约变更；不新增 IPC、UI、数据库迁移、npm 依赖或自动调度器；不改变全量回填与自选股 K 线下载链路。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `market-data-sync`: 批量预取新增批次级有限重试（最多 3 次重试、复用 1s/2s/4s 指数退避、`Retry-After` 与抖动），不区分 4xx/5xx，等待可中断，重试耗尽后仍回退单股；任务状态机、断点与因子语义保持不变。

## Impact

- 修改：`electron/services/marketSyncPolicy.ts`（新增批量重试次数常量）、`electron/services/marketDataSyncService.ts`（`prefetchIncrementalBars()` 的重试循环、可中断等待与日志）。
- 不修改：`electron/services/sohuKlineClient.ts`（`defaultFetchBytes` 与解析器保持不变）、`electron/services/marketSdkClient.ts`、`shared/types/index.ts`、`electron/index.ts`、`preload/index.ts`、`src/views/MarketDataView.vue`、数据库迁移与业务库。
- 依赖复用：`computeNextRetryAt()`、`extractRetryAfterMs()`、`limited()`、`describeSyncError()`、注入的 `sleep`、`stopped` 标志。
- 预期收益：偶发 HTTP 500 的批次在重试后恢复缓存命中，减少单股回退与请求放大；最坏情况下单批请求从 1 次增至 4 次，总批次耗时增加。
