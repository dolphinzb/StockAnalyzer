## Context

行情库同步的结构是「一证券一个 `raw_daily` 任务 + 每任务一次搜狐 `hisHq` 单股请求」。限速器为匀速 3 req/s（`marketSyncPolicy.ts:27-42`），因此 5500+ 在市证券的增量更新耗时约 30 分钟，瓶颈在网络请求数而非 SQLite 或因子推导。

已实测 `hisHq` 支持逗号分隔多 code：50 只/批全部返回 `status=0`；但退市股 `.000004` 等与在市股混批会触发 HTTP 500，纯退市批可能返回 `{}` 或静默缺失 code。历史接口 `DownloadHistoryDataHandler.downloadStockHistoryDataBatch` 也使用同一端点，但其解析假设每个 entry 带 `code`，当前项目解析器会合并所有 `hq`，不能直接使用。

`2026-12-01-exclude-confirmed-suspended-stocks` 已归档，最新代码提供 `classifyIncrementalTasks()`（`marketSuspensionPolicy.ts:155-204`）、`MarketIncrementalSummary.realGapTaskKeys` 与 `suspensionDataState`（`marketRepository.ts:1395-1479`）。这使批量请求可以只针对真实缺口，不再被停牌股断点污染。

## Goals / Non-Goals

**Goals:**

- 把增量更新的原始日线网络请求从约 5500 次降到约 110 次，整体耗时降到 1~2 分钟。
- 只使用真实缺口任务计算批量起点，沿用归档后的停牌分类契约。
- 保持任务状态机、`last_success_date`、因子推导、周/月派生、质量异常与重试语义不变。
- 在搜狐返回异常时自动回退到现有单股路径，保证可用性。
- 中断的增量续跑复用批量预取，避免续跑退化为逐股请求。

**Non-Goals:**

- 不改变全量回填：其区间从 `19900101` 开始，批量化会产生过大响应，仍走单股请求。
- 不引入东方财富 `clist` 当日快照路径；其交易日、停牌、单位与复权口径需要单独设计。
- 不修改停牌分类规则、IPC、数据库迁移、自动调度器或自选股 K 线下载链路。
- 不修改「增量更新」按钮的启用条件、断点续跑状态展示与 `incremental()` 的恢复校验；这些由后续 change 处理。
- 不把批量大小暴露给用户配置；先使用代码常量。

## Decisions

### D1. 仅在增量模式启用批量预取（含中断续跑）

**选择**：批量预取只在增量模式生效；全量回填和证券池任务继续走原单股请求。两个入口都在开始调度前构建批量计划：

- `incremental()`：在 `computeIncrementalTaskKeys()` 之后、`startScheduler()` 之前预取；
- `start()`：当 `readMode() === 'incremental'` 时，在 `startScheduler()` 之前预取；用于恢复中断的增量任务。

**理由**：全量回填的区间跨度数十年，50 只/批会产生几十 MB 响应并放大解析开销；而增量多为 1~N 个交易日，正是批量收益最大的场景。中断的增量虽然从 `start()` 恢复，但语义仍是增量，不应退化为逐股请求。

**替代方案**：只在 `incremental()` 预取——拒绝，中断后点击「继续全量回填」会退化为 5500 次单股请求；所有模式统一批量——拒绝，全量区间过大。

### D2. 以 `realGapTaskKeys` 和 `firstMissingDate` 为唯一任务源

**选择**：批量计划直接消费 `getIncrementalSummary(latest)` 的结果，只取 `realGapTaskKeys`；`suspension_covered` 任务不进入批次。`suspensionDataState !== 'ok'` 时，归档后的分类器已把所有任务判为真实缺口，批量仍照常执行，不额外做停牌排除。

**理由**：避免在新变更里重复实现停牌分类，保证与页面“最早缺失日期/待补任务数”口径一致（归档 change 的 D4/D5）。

**替代方案**：在批量层重新读取 `suspension_events` 并自行判断——拒绝，会产生两套可能不一致的分类逻辑。

### D3. 按请求起点分桶，桶内共享区间

**选择**：对每个真实缺口任务计算

- 写入起点 `startDate = firstMissingDate`（等价于 `nextTradingDay(last_success_date)`）；
- 请求起点 `requestStartDate = previousTradingDay(calendar, startDate)`，用于识别区间首日除权除息；
- 按 `requestStartDate` 分桶，每桶最多 50 只证券；
- 每桶用一次请求拉取 `[桶内最小 requestStartDate, latestTradeDate]`，响应按 `cn_xxxxxx` 缓存。

**理由**：一次 HTTP 请求只有一个 `start` 参数；若按全市场最小断点拉数据，一只长期停牌或长期未更新的股票会把整批区间拉得很长。分桶后，每个任务仍从缓存序列中取自己需要的 `[自身 requestStartDate, endDate]` 子集，前一交易日 bar 必然包含在桶区间内。

**替代方案**：随机凑 50 只共享最早起点——拒绝，区间膨胀；每只股票一个请求——即现状，无加速。

### D4. 搜狐客户端新增批量 API，保留单股 API

**选择**：在 `sohuKlineClient.ts` 新增：

- `buildSohuHistoryUrls(sohuCodes, startDate, endDate)`：逗号拼接 code，其余参数沿用 `period=d&order=A&stat=0&rt=json`；
- `parseSohuHistoryBatch(text): Map<cnCode, MarketKlineItem[]>`：按 `entry.code` 分组，`status=2 && /non-existent/i` 跳过，其它非 0 状态抛错，顶层 `{}` 返回空 Map，缺失 code 不出现在 Map 中；
- `getHistoryKlines(symbols, options)`：返回 `Map<symbol, MarketKlineItem[]>`。

现有 `getHistoryKline()` 保留为单股兜底，可委托给批量 API 并取单个结果。字段映射、成交额 `row[8] × 10000`、升序排序与振幅计算保持原样。

**理由**：单股 API 已被全量回填、单股下载与多处测试使用，保持其签名可缩小影响面；按 `cnCode` 作为 Map key 可避免批量响应反推交易所前缀的歧义。

**替代方案**：直接修改 `parseSohuHistory` 返回多股票结构——拒绝，会破坏现有调用方；用 `f12/f13` 或东财反查——拒绝，引入额外数据源。

### D5. Run 级预取缓存，`fetchBars` 优先读缓存

**选择**：`incremental()` 或增量模式续跑的 `start()` 在 `startScheduler()` 前完成所有批次预取，缓存为 `Map<symbol, DailyBarRow[]>`，生命周期仅限本次增量 run，开始时清空。`fetchBars()` 先查缓存，命中则返回缓存序列在 `[startDate, endDate]` 内的子集；未命中则走现有 `limited(() => sdk.getHistoryKline(...))` 单股请求。

现有 10 分钟 Promise 缓存（`sohuKlineClient.ts:184-210`）只用于单股兜底，不与 run 缓存共享。

**理由**：把网络层改动限制在 `fetchBars` 一个接缝，任务层 `runDailyTask` 完全不用知道数据是批量来的；run 级缓存避免跨天脏数据，也不需要新的失效策略。

**替代方案**：长期全局缓存——拒绝，交易日切换后可能读到旧区间；把批量结果写临时表——拒绝，无必要且引入 DB 迁移。

### D6. 异常与无数据不打断任务状态机

**选择**：

- 批次请求统一经过现有 `limited()`；HTTP 500、解析异常或重试耗尽时**不标记任务失败**，该批证券保持缓存为空，由各任务的 `fetchBars` 单股兜底，沿用现有每任务 3 次重试与指数退避。
- `{}` 或静默缺失 code 视为“无数据”，缓存空数组；`runDailyTask` 沿用 `bars.length === 0 → 返回 endDate` 的现有语义推进断点。
- 退市证券不进入批次：批量计划只取 `is_active = 1` 的任务，避免已实测的 in-service + delisted 混批 500。

**理由**：不在批量层复制重试/退避逻辑；单股路径已经是经过验证的可靠性兜底。

**替代方案**：批次失败即整次增量失败——拒绝，会把局部数据问题放大为全量阻塞；把缺失 code 标记为失败——拒绝，与现有“无 bar 推进到终点”语义冲突。

### D7. 代码级开关便于回退

**选择**：在 `marketSyncPolicy.ts` 增加 `SOHU_BATCH_ENABLED = true` 常量；设为 `false` 时 `incremental()` 不预取，所有任务走原单股路径。

**理由**：无需新增 DB 迁移或用户设置即可灰度/回滚；出现搜狐批量策略变化时可一行关闭。

**替代方案**：新增用户配置项——拒绝，超出本变更范围；无开关直接改代码回滚——拒绝，应急成本高。

## Risks / Trade-offs

- [搜狐批量接口无 SLA，可能调整或限流] → 50 只/批、3 req/s、单股兜底与开关关闭三层保护。
- [在市与退市混批触发 HTTP 500] → 批量严格只取 `is_active = 1`；若仍出现 500，该批回退单股。
- [个别老断点拉大区间] → 按 `requestStartDate` 分桶；100 只以上批量未经实测，不盲目放大桶大小。
- [停牌数据 `stale/unavailable` 时范围变大] → 归档分类器已保守地把所有任务判为真实缺口，不会漏任务；仍按请求起点分桶控制体积。
- [因子判定依赖前一交易日 bar] → 桶起点取桶内最小 `previousTradingDay(firstMissingDate)`，保证每只证券自身的前一交易日 bar 都在缓存序列中；缺失时单股兜底。
- [run 缓存与单股 10 分钟缓存并存造成困惑] → 明确分层：run 缓存只服务批量预取，单股缓存只服务兜底，二者不互相写入。
- [全量回填未受益] → 明确非目标；避免为全量引入超大响应风险。

## Migration Plan

1. 无数据库迁移、IPC 变更或 UI 变更；发布即为代码替换。
2. 上线后先用管理页手动执行一次增量更新，核对 `kline_daily_raw` 新增行数、`adjust_factors` 覆盖、周/月派生结果与旧路径一致。
3. 观察 1~2 个交易日，确认停牌覆盖任务仍不进入批次、复牌后自动重新纳入。
4. 回滚：将 `SOHU_BATCH_ENABLED` 设为 `false`，或回退代码；`sync_state`、行情表与停牌事件表无需清理，旧单股路径继续可用。

## Open Questions

- 100 只以上批量的稳定性未实测；当前 50 只/批是保守值，后续可基于实测调大。
- 连续高频批量请求下搜狐的限流阈值未知；上线后通过日志与单股兜底比例观察。
- 是否需要在 `suspensionDataState !== 'ok'` 时进一步降级为单股路径：当前选择是继续批量，因为归档分类器已保证不漏任务，且分桶可控制体积；若实测响应过大再调整。
