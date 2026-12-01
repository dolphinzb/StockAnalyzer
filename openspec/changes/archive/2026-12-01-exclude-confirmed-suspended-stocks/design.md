## Context

行情库增量状态目前由 `marketRepository.summarizeIncrementalTasks()` 计算：对所有 `is_active = 1` 的证券日线任务取 `MIN(last_success_date)`，再由 `marketDataSyncService.getStatus()` 推进到下一个交易日，作为页面上的“最早缺失日期”。停牌股仍是在市证券，断点自然停在停牌首日，因此会被误显示为全市场最早的实时缺口。

现有数据链路没有停牌事实：

- 实时行情适配器只把无效价格归一为 `success: false`，没有 `suspend` / `tradestatus` 字段。
- `stock-sdk` 没有停牌状态能力。
- `data_quality_issues.stale` 只表示“长期没有新 K 线”，不能证明停牌，本 change 明确不使用该启发式。
- 行情库已有独立迁移机制（`sql/market-migrations/NNN_name.sql` + `PRAGMA user_version`）、仓储层、IPC 校验和行情库管理页面，可在不触碰业务库的前提下扩展。

本 change 引入显式停复牌事件，作为“已确认停牌”的唯一依据。实际下载任务、K 线数据源和自选股链路均不改变。

## Goals / Non-Goals

**Goals:**

- 从明确提供停牌起止日期的数据源采集停复牌事件，持久化到 `market_data.db`。
- 以停牌区间判断当日停牌、当日新增停牌和当日复牌，不依赖阈值或零成交推测。
- 对每只待补证券计算缺失首日；只有从缺失首日到最新交易日的缺失区间全部被已确认停牌覆盖时，才从真实缺口中排除。
- 行情库页面分开展示真实缺失、停牌覆盖、当日停复牌清单和停复牌数据新鲜度。
- 停牌股的实际补跑任务不被删除；复牌后重新进入待补统计。
- 停复牌数据不可用或过期时保守回退，不静默排除任何任务。
- 不注册新的每日自动调度器，保持现有“行情库同步由用户显式触发”的约束。

**Non-Goals:**

- 不根据 K 线缺失、成交量为零、现价为空或长期未更新推断停牌。
- 不补拉停牌期间的日线数据；停牌日本来就没有交易数据。
- 不改变搜狐日线、复权因子、周/月派生、质量异常和自选股下载链路。
- 不实现交易所公告全文解析、停牌原因自然语言处理或停复牌事件的人工编辑。
- 不覆盖 B 股、基金、债券、指数；停牌事件只对现有 `securities` 中的 A 股证券生效。
- 不把停复牌数据做成实时推送；以最新交易日快照和按需刷新为准。

## Decisions

### D1. 数据源使用东财停复牌信息，保留可替换适配器

**选择**：新增 `SuspensionProvider` 接口，内置实现使用东方财富数据中心“停复牌信息”（与 AkShare `stock_tfp_em` 同源），按交易日返回停牌记录。适配器负责把外部字段归一为：

```ts
interface SuspensionEventInput {
  code: string;
  suspendDate: string;              // YYYY-MM-DD
  expectedResumeDate: string | null;
  actualResumeDate: string | null;
  reason: string | null;
  sourceUpdatedAt: number | null;
}
```

网络请求复用现有的 `MarketHttpFetch` 与 `createPacedRateLimiter`，沿用行情库的 RPS 配置；不新增 npm 依赖。实际接口为 `datacenter-web.eastmoney.com/api/data/v1/get`，报表名 `RPT_CUSTOM_SUSPEND_DATA_INTERFACE`，过滤条件为 `(MARKET="全部")(DATETIME='YYYY-MM-DD')`。日期字段统一截取并校验 `YYYY-MM-DD`，代码统一为 6 位数字；无效行跳过并记录日志，不让单行脏数据拖垮整批。

**替代方案**：

- 实时行情 `price = 0` / `volume = 0`：只能说明“当前没有有效报价”，不能证明停牌，且在开盘前、极低流动性股票上会误判，拒绝。
- `data_quality_issues.stale`：只能说明长期没有新 K 线，无法区分停牌、退市或漏下载，拒绝。
- Baostock `tradestatus = 0`：能精确到日，但需要 Python 客户端与独立协议，不适合当前 Electron 主进程。
- Tushare `suspend_d`：数据明确，但需要 token 和积分，增加外部鉴权依赖，暂不作为内置源。

### D2. 停牌事件表以 `(stock_code, suspend_date)` 为唯一键

**选择**：新增 `suspension_events` 表，一条记录代表一次停牌事件，而不是在 `securities` 上放一个布尔标记。

```sql
CREATE TABLE IF NOT EXISTS suspension_events (
  stock_code TEXT NOT NULL,
  suspend_date TEXT NOT NULL,
  expected_resume_date TEXT,
  actual_resume_date TEXT,
  reason TEXT,
  source TEXT NOT NULL,
  source_updated_at INTEGER,
  fetched_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (stock_code, suspend_date),
  CHECK (actual_resume_date IS NULL OR actual_resume_date >= suspend_date)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_suspension_events_open
  ON suspension_events (stock_code, actual_resume_date);
```

字段语义：

- `suspend_date`：停牌首个交易日，来自数据源“停牌时间”的日期部分。
- `expected_resume_date`：数据源“预计复牌时间”，只用于展示，不能关闭区间。
- `actual_resume_date`：已确认复牌日，来自数据源明确截止时间、当日全量快照中消失，或复牌后首根有效日线；为 `NULL` 表示区间仍然打开。
- `reason`：停牌原因，供页面展示。
- `source`：固定写 `eastmoney_tfp`，便于未来替换或双源校验。
- `updated_at`：本地最后更新时间（epoch 秒）。

**替代方案**：`securities` 增加 `is_suspended` 字段。只能表达“当前是否停牌”，无法回答“缺失首日是否就开始停牌”，也无法保留多段停牌历史；每次更新还会覆盖历史证据，拒绝。

### D3. 刷新策略：页面打开/手动刷新/增量前按需刷新，不注册调度器

**选择**：新增 `market:suspension:refresh` 作为显式刷新命令，`market:suspension:status` 只读本地快照。刷新由以下动作触发：

- 用户打开行情库页面；
- 用户点击现有“刷新状态”；
- 用户点击“增量更新”前，在 `incremental()` 内执行一次有界刷新。

刷新使用交易日游标 `meta.suspension_synced_through` 和 `meta.suspension_synced_at`：

1. 首次刷新回补最近 `SUSPENSION_BOOTSTRAP_TRADING_DAYS = 30` 个交易日，用最近两个交易日建立“昨日/今日”对比基线。
2. 后续只补 `synced_through` 之后到最新交易日的日期。
3. 每个日期请求成功后才推进游标；任一日期失败则保留旧游标，状态置为 `stale`，不继续向后推进。
4. 同一时刻只允许一个刷新任务（single-flight）；刷新失败不阻断页面渲染，也不阻断增量更新，只是回退到保守口径。

数据状态定义：

- `ok`：`suspension_synced_through >= latestTradeDate`，且最新快照完整。
- `stale`：有历史成功数据，但未覆盖最新交易日，或最近一次刷新失败。
- `unavailable`：从未成功刷新，或没有任何可用事件数据。

**替代方案**：

- 在 `market:sync:status` 的 1 秒轮询里刷新：请求量不可控，且会让只读查询产生副作用，拒绝。
- 注册每日定时器：违反现有“不自动调度”的规格约束，拒绝。
- 一次拉取全部历史：请求量大且多数历史对当前判断无价值，拒绝。

### D4. 缺失分类以首日为起点，并要求整个缺失区间被覆盖

**选择**：新增纯函数 `classifyIncrementalTasks()`，输入任务、交易日历、最新交易日和停牌事件，输出每个任务的分类：

- `firstMissingDate = nextTradingDay(last_success_date)`；
- 若 `firstMissingDate > latestTradeDate`：无缺失；
- 若停复牌数据状态不是 `ok`：全部按真实缺口处理；
- 否则检查从 `firstMissingDate` 到 `latestTradeDate` 的每个交易日是否都落在停牌区间合并后的并集内；
- 全部覆盖才标记 `suspension_covered`，否则标记真实缺口。

只检查首日不够：如果股票停牌到某日、复牌后当天的数据尚未下载，首日虽然被停牌覆盖，但复牌日仍是真实缺口。要求整个缺失尾部被覆盖，可以避免把复牌后的漏数据一起隐藏。

为控制 1 秒状态轮询的开销：

- 停牌事件按股票分组并预先合并为区间，只对存在缺失的股票做匹配；
- 汇总结果按 `(latestTradeDate, sync_state 最大更新时间, suspension_events 最大更新时间)` 缓存，任务或停牌事件变化时失效；
- 不读取 K 线明细，只使用 `last_success_date` 和交易日历。

**替代方案**：

- 只看 `firstMissingDate` 是否在停牌区间：实现简单，但会隐藏复牌后的真实缺口，拒绝。
- 用 SQL 对每个任务做日历展开：查询复杂且难以处理多段区间，改为仓储层取出任务/事件后由纯函数分类。

### D5. 停牌覆盖只影响统计和调度选择，不删除任务

**选择**：

- `summarizeIncrementalTasks()` 的 `earliestLastSuccess` / `behindCount` 改为基于分类结果：只统计真实缺口；新增 `suspensionCoveredTaskCount`、`suspensionCoveredEarliestDate`。
- `computeIncrementalTaskKeys()` 跳过 `suspension_covered` 任务，避免在停牌期间做无意义请求；这些任务的 `sync_state.last_success_date` 保持不变。
- 当停牌事件关闭或缺失尾部出现未覆盖交易日后，任务自动恢复为真实缺口，下一次增量重新纳入。
- 当全部待补任务都是停牌覆盖时，`earliestMissingDate = null`、`incrementalTaskCount = 0`，页面显示“已是最新”，但保留停牌覆盖数量与最早断点。

**替代方案**：直接从 `sync_state` 删除停牌任务。会让复牌后无法自动恢复，也会丢失断点和历史统计，拒绝。

### D6. 复牌确认优先级：明确复牌记录 > 快照消失 > 首根有效日线

**选择**：

1. 数据源明确给出停牌截止日期且该日期不晚于最新交易日时，把“停牌截止时间”视为最后一个停牌日（含），用交易日历取其后首个交易日写入 `actual_resume_date`；若数据源直接给出明确复牌日，则优先使用明确复牌日。
2. 最新交易日的全量停牌快照中不再包含该事件时，把 `actual_resume_date` 设为最新交易日；前提是快照响应完整且数量校验通过。
3. 日线任务成功写入复牌后的首根有效日线时，把首次出现日线的日期作为 `actual_resume_date`；若已有更早的明确复牌日，保留更早值。

预计复牌时间不参与关闭区间。若数据源快照为空，必须与“响应成功但确实没有停牌”区分：只有响应结构合法、分页完整且数量校验通过时才接受空快照；否则视为采集失败并保留旧事件。

### D7. 状态与页面分两层：轮询状态只带汇总，清单单独查询

**选择**：扩展 `MarketSyncStatus`，增加：

```ts
suspendedCount: number;
newlySuspendedCount: number;
resumedCount: number;
suspensionCoveredTaskCount: number;
suspensionCoveredEarliestDate: string | null;
suspensionDataState: 'ok' | 'stale' | 'unavailable';
suspensionDataUpdatedAt: string | null;
```

新增 `MarketSuspensionStatus` 与 `market:suspension:status`，返回最新交易日、当日停牌/新增停牌/复牌数量及清单，清单项包含代码、名称、停牌时间、预计复牌时间、实际复牌日期和原因。清单不放进 1 秒轮询的 `MarketSyncStatus`，避免轮询载荷随停牌股数量增长。

页面布局调整为：

- 增量卡片：真实最早缺失日期、最新交易日、真实待补任务数、停牌覆盖任务数与最早覆盖断点。
- 增量卡片标题右侧：始终可见的“当日停复牌”文字链接，不使用常驻区块；链接不依赖当日停牌/复牌数量是否为零。
- 弹窗内容：最新交易日、停牌/新增停牌/复牌统计、停牌覆盖任务数、数据状态、最近成功采集时间、可滚动的停牌/复牌清单和刷新按钮。
- 弹窗数据在打开时查询或刷新，不进入页面 1 秒轮询；数据状态为 `stale` / `unavailable` 时在弹窗和链接附近显示明确警告，并说明当前缺失日期是按保守口径计算的。

### D8. 数据源不可用时全链路保守回退

**选择**：停复牌数据状态不是 `ok` 时：

- 分类函数不产生任何 `suspension_covered`；
- `MarketSyncStatus` 的缺失统计回退为原有全量口径；
- 页面显示数据不可用/过期提示；
- 增量更新仍可执行，不因停复牌源失败而阻塞行情下载。

这保证“宁可多显示缺口，也不误把真实漏数据当成停牌”。

## Risks / Trade-offs

- **数据源语义不确定**：东财停复牌信息可能返回“当日全量停牌快照”，也可能只返回当日新增公告。→ 实现前用真实响应 fixture 验证；若为增量公告，则切换为按日累积，且绝不因“今日未出现”关闭事件，只依赖明确复牌日或首根日线。
- **空快照误判**：数据源异常返回空数组时可能把所有停牌事件关闭。→ 校验响应结构、分页完整性与必要数量字段；异常直接置 `stale`，不关闭任何事件。
- **长停牌超出首次回补窗口**：首次只回补 30 个交易日，早于窗口且未被快照带回的停牌事件可能缺失。→ 默认快照应包含持续停牌记录；缺失时保持保守，不排除；后续可通过配置扩大回补窗口。
- **数据源限流/封禁**：逐日回补会产生连续请求，可能触发限流。→ 复用现有 RPS 与 single-flight；失败保留游标，下次继续，不影响行情下载。
- **性能**：1 秒轮询下对约 1.7 万个任务做分类可能带来 CPU 开销。→ 区间合并、只处理有缺失的任务、按更新时间缓存汇总；不读取 K 线明细。
- **复牌检测滞后**：若只依赖首根日线，而停牌覆盖任务被跳过，可能一直不触发下载。→ 依赖最新全量快照消失或明确复牌记录先关闭事件；关闭后任务恢复为真实缺口，页面按钮重新可用。
- **日期/时区**：外部时间可能带 `09:30` 或使用不同分隔符。→ 适配器统一归一为交易日日期，非法日期跳过并记录日志。
- **规格与实现偏差**：`earliestMissingDate` 语义变化会影响现有测试和文案。→ 同步更新单测、`emptyMarketSyncStatus` 兜底对象、UI 空状态和规格 delta。

## Migration Plan

1. 新增 `sql/market-migrations/002_suspension_events.sql`，创建事件表与索引；现有 `market_data.db` 从版本 1 升到 2，新库直接执行 001 + 002。
2. 迁移不写入任何事件；首次刷新前状态为 `unavailable`，缺失统计保持旧口径。
3. 首次打开行情库页面触发有界回补；成功后状态变为 `ok`，开始排除停牌覆盖任务。
4. 回滚策略：新增表与 meta 键为纯增量，旧版本代码不会读取；回滚代码即可恢复旧口径，不清空表、不删除已有行情数据。
5. 若需重新建立停复牌数据，保留事件表并清空 `suspension_synced_through` / `suspension_synced_at`，下一次刷新重新回补；不触碰 `sync_state` 和 K 线表。

## Open Questions

- **已确认（2026-12-01）**：东财停复牌接口的 `DATETIME` 参数生效，返回的是该数据日期的停复牌报表。对比 `tests/fixtures/eastmoney-tfp-2026-11-24.json`（22 条）与 `tests/fixtures/eastmoney-tfp-2026-11-25.json`（16 条）：11-24 含 `PREDICT_RESUME_DATE=11-24` 的 000635 等 6 只当日复牌股，11-25 这 6 只全部消失；而 `SUSPEND_START_TIME` 为 11-25/11-27/12-01/12-04 的未来停牌两天都在。因此报表包含“当日仍停牌 + 当日复牌（次日报表中消失）+ 未来已公告停牌”，不包含 DATETIME 前已复牌的记录——与 D1/D6 假设的“按日快照”一致。实现按方案 A 保留 `snapshotMode='snapshot'`：停牌起止以明确字段为准；复牌日优先用 `SUSPEND_END_TIME` 经交易日历推导，缺席仅在无明确复牌日时兜底，避免把复牌日误记为发现缺席的交易日；30 日回补确实是逐日报表。未来若发现接口语义变化，再评估改为 incremental 模式并同步解决长期停牌任务的关闭路径。
- 首次回补窗口默认 30 个交易日是否足够覆盖主流长期停牌；若产品希望更强保证，可提高到 1 年，但首次刷新请求量会同步增加。
