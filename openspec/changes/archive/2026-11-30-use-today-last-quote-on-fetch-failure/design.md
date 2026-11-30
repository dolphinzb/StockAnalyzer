## Context

`refreshWatchlistQuotes` 每轮把自选股与三个指数合并为一次行情请求。请求失败时，股票侧走 `mergeQuoteUpdates` 的日 K 回退（数据库最新日 K 的 `close`，通常是昨收），指数侧走 `sendIndexUpdate` 的 `lastSuccessfulIndexData` 缓存。用户确认：盘中价格回退到昨收会造成明显倒退，当日已成功取到实时价时应复用该值；应用盘中重启导致缓存丢失、首次失败退回日 K 是可接受的限制。

## Goals / Non-Goals

**Goals:**

- 当日已有成功实时价时，行情失败后继续展示该价格，不回退到日 K。
- 当日尚无成功实时价时，保持现有日 K 回退行为。
- 跨天不复用旧缓存；指数同样加当日日期校验。
- 保持纯函数式合并逻辑可单测，不引入持久化或新依赖。

**Non-Goals:**

- 缓存持久化到 SQLite / JSON 文件；应用重启后缓存丢失可接受。
- 改变告警规则、阈值高亮、前端展示标记、IPC 事件协议、持仓页取价。
- 改变交易时段判断、超时时长、provider 切换策略（仍不重试、不换源）。
- 引入失败价格的新 UI 提示（错误标签仍由指数状态栏承担）。

## Decisions

**D1：内存缓存、按股票代码存整行实时价**

在 `priceFetcher.ts` 模块级维护 `Map<string, CachedRealtimeQuote>`，key 为去前缀后的股票代码，value 为完整的 `PriceUpdate` 行（含快照 `timestamp`）加 `cacheDate`（本地 `YYYY-MM-DD`）。选整行而非仅 `price`，是为了让今开/最高/最低/昨收/涨跌额/涨跌幅在回退时保持同一时刻的一致快照；仅存价格会导致回退行的其他字段无法还原。复用缓存时下发该行原快照的 `timestamp`，不改写为本轮刷新时间；实时价与日 K 回退仍使用本轮 `now`。替代方案：持久化到数据库或 `userData` JSON——用户已确认盘中重启退化可接受，故不引入存储与迁移成本。

**D2：只有实时成功才写缓存，回退价不得污染缓存**

新增 `recordSuccessfulRealtimeQuotes(stockResults, cache, date, timestamp?)`，只处理 `result.success && result.price > 0` 的条目，在 `refreshWatchlistQuotes` 中调用；可选 `timestamp` 为快照时间戳，由调用方传入本轮刷新 `now`（与 D1 的整行快照口径一致），省略时取当前时间，便于单测。`mergeQuoteUpdates` 产出的日 K 回退行与缓存回退行都不写缓存。否则一次失败会把昨收当成「当日实时价」缓存，后续连续失败将一直展示昨收，违背本变更目的。

**D3：合并优先级通过参数注入，保持函数纯度和向后兼容**

`mergeQuoteUpdates` 增加可选第六参数 `todayQuotes: Map<string, CachedRealtimeQuote>`（默认空 Map）。失败分支依次查 `todayQuotes` → `fallbackQuotes` → 跳过。日期过滤在调用方完成（只传当日缓存），合并函数不感知时钟，现有 5 参数单测无需改动。

**D4：日期口径用本地日历日，与交易时段判断同源**

`cacheDate` 取刷新时刻 `new Date()` 的本地 `YYYY-MM-DD`，不使用交易日历。原因：现有 `isWithinTradingHours` 也用本地时间；冷启动刷新不受交易时段限制，节假日成功取得的行情仍可按同一自然日复用。每轮刷新清理非当日条目，避免长期运行内存增长。

**D5：指数缓存同样按天失效**

`lastSuccessfulIndexData` 增加 `cacheDate`。`parseIndexData(indexResults, timestamp, today)` 成功时同时更新数据与日期；`sendIndexUpdate(indices, status, errorMessage, today)` 仅在缓存日期等于 `today` 时复用，否则发送空数组 + `status:'error'`。`today` 由 `refreshWatchlistQuotes` 每轮计算一次后传入，两个函数不自行读取时钟，便于单测。前端实际链路（`watchlistStore.handleIndexUpdate` 直接采用 `data.indices`，`IndexStatusBar` 对空数组渲染 `--` 并显示错误标签）无需改动组件。该规则与股票一致：当日成功数据可复用，跨天不复用。

**D6：错误状态与刷新时间语义不变**

指数全失败仍发 `status:'error'`；股票仍不弹提示；`lastRefreshTime` 仍无条件更新。本变更只调整价格来源优先级，不改变异常提示方式。

**D7：日期判断抽为纯函数并注入当日日期，保证可单测**

导出 `getLocalDateString(date)` 与 `filterQuotesByDate(cache, today)`；指数链路的 `parseIndexData` / `sendIndexUpdate` 增加 `today` 参数，由 `refreshWatchlistQuotes` 统一传入。理由：股票侧的日期过滤在调用方完成，指数缓存比较在私有函数内，若不抽纯函数或注入日期，任务 4.1/4.2 只能依赖 fake timers 触发完整刷新，用例脆弱且难以覆盖跨天分支。`recordSuccessfulRealtimeQuotes` 同步导出供单测调用。

## Risks / Trade-offs

- [盘中重启后缓存丢失 → 首次失败回退日 K] → 用户已明确接受；不引入持久化。
- [缓存价格可能已经过时数小时（持续失败）] → 符合用户规则「当日已有实时价优先」；错误状态仍可通过指数标签察觉，股票侧保持既有无提示语义。
- [本地日期在时区/跨夜场景下与自然交易日不一致] → 与现有交易时段判断保持同源，避免引入第二套时间口径；不额外处理。
- [缓存整行字段较多，新增自选股时无缓存] → 自动走日 K 或 `-`，与现有行为一致。

## Migration Plan

无需数据迁移或配置变更。上线后首次成功刷新即建立缓存；跨天缓存自动失效。回滚只需恢复 `priceFetcher.ts` 与三份规格文件（`openspec/specs/kline-price-fallback/spec.md`、`openspec/specs/quote-data-source/spec.md`、`openspec/specs/index-status-bar/spec.md`），缓存为纯内存状态，无残留数据。

## Open Questions

无。
