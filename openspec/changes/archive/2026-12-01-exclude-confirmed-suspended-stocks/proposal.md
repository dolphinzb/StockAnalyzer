## Why

行情库增量状态中的“最早缺失日期”取所有在市证券 `last_success_date` 的下一个交易日的全局最小值。停牌股仍满足 `is_active = 1`，其断点会停在停牌首日，导致页面把停牌造成的无数据误报为全市场最早数据缺口；用户也无法区分“真正漏数据”和“已经确认停牌”。

停牌不能用“长期没有新 K 线”之类的阈值猜测，必须依据明确的停复牌事件判断：某只股票的第一个缺失交易日是否落在已确认的停牌区间内。只有这种情况才能从缺失统计中排除；若缺失开始于停牌之前，仍应视为真实缺口。

## What Changes

- 新增已确认停复牌事件的采集与本地存储：按交易日从东方财富数据中心“停复牌信息”获取代码、停牌时间、停牌截止时间、预计复牌时间、停牌原因等字段，写入行情库的停牌事件表；首次启用时回补最近一段历史事件，之后按需增量刷新。
- 建立每只股票连续或分段的停牌区间：停牌起点以明确停牌时间为准，实际复牌日以复牌后首根有效日 K 或数据源明确复牌记录为准；预计复牌时间只用于展示，不能直接关闭停牌区间。
- 按“缺失首日是否被已确认停牌覆盖”判定缺失性质：`firstMissingDate = nextTradingDay(last_success_date)`，仅当 `firstMissingDate` 落在停牌区间内时标记为 `suspension_covered`，并排除在“最早缺失日期”和待补任务数之外；若缺失早于停牌开始日，继续计入真实缺口。
- **BREAKING（展示口径）**：`earliestMissingDate` 和 `incrementalTaskCount` 的含义改为“排除已确认停牌覆盖后的真实缺口”，不再包含停牌股断点；原有字段名保留，新增停牌统计字段描述被排除的部分。
- 行情库管理页面分开展示真实缺失与停牌信息：真实最早缺失日期、最新交易日、待补任务数、停牌覆盖任务数与最早覆盖断点；在“增量更新”标题后提供始终可见的“当日停复牌”文字链接，点击后以弹窗展示当日停牌/复牌数量、清单、停牌覆盖任务数与数据新鲜度，不占用常驻页面区块。
- 实际增量补跑任务不因停牌被永久排除：停牌股仍保留断点和任务，复牌后继续从断点补到最新交易日；排除仅作用于缺失统计与页面展示。
- 停复牌数据源不可用或数据过期时 MUST NOT 静默排除：回退到原有“所有在市证券取最小值”的保守口径，并在页面标记停复牌数据不可用或已过期。
- 当日停牌/复牌的判断以最新交易日为准，不引入新的自动每日调度器；在用户刷新证券池、打开行情库页面或执行增量更新前按需刷新，符合现有“行情库同步由用户显式触发”的约束。

## Capabilities

### New Capabilities

- `market-suspension-tracking`: 定义停复牌事件的来源、抓取与本地存储，停牌区间的开始/结束判定，当日停牌与复牌状态计算，以及数据源不可用时的保守回退规则。

### Modified Capabilities

- `market-data-sync`: 增量缺失统计改为按每只证券的“缺失首日是否被已确认停牌覆盖”分类；`earliestMissingDate`、`incrementalTaskCount` 与同步状态新增字段的口径变化；实际补跑任务和断点语义保持不变。
- `market-data-management-ui`: 行情库页面展示真实缺失日期与停牌覆盖信息，增加当日停牌/复牌数量及停复牌数据新鲜度提示。

## Impact

- 新增：停复牌数据源适配器与同步服务（建议放在 `electron/services/`），复用现有 HTTP 请求与限速设施，不引入新的运行时依赖。
- 新增：行情库迁移 `sql/market-migrations/002_*.sql`，创建停牌事件表，至少包含 `stock_code`、`suspend_date`、`expected_resume_date`、`actual_resume_date`、`reason`、`source`、`updated_at`，并按 `(stock_code, suspend_date)` 保证幂等。
- 修改：`electron/services/marketRepository.ts`（停牌事件读写、按任务分类的汇总查询）、`electron/services/marketDataSyncService.ts`（状态计算、停复牌数据刷新触发、真实缺失与停牌覆盖统计）。
- 修改：`electron/index.ts`（停牌事件刷新/查询 IPC 或状态刷新入口，入参继续走现有 schema 校验）。
- 修改：`shared/types/index.ts`（新增停牌事件、停牌统计与数据源新鲜度类型，扩展 `MarketSyncStatus`）。
- 修改：`src/views/MarketDataView.vue`（真实缺失日期、停牌覆盖提示、当日停牌/复牌数量、数据源不可用提示）。
- 修改：`tests/unit/marketSync.test.ts` 及相关新增测试，覆盖“缺失首日恰为停牌首日”“缺失早于停牌首日”“停牌中复牌”“数据源不可用回退”等场景。
- 修改规格：`openspec/specs/market-data-sync/spec.md`、`openspec/specs/market-data-management-ui/spec.md` 需要 delta spec；`openspec/specs/market-data-storage/spec.md` 是否修改由 design 阶段根据新表归属决定。
- 不修改：证券池、交易日历、K 线全量回填与增量下载算法、自选股 K 线下载链路、业务库 `stockanalyzer.db`。
