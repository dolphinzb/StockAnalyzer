## Context

全市场行情库（`market_data.db`）的证券池由 `marketUniverseService.ts` 从交易所名录、退市清单、SDK 代码列表和人工清单合并而来；`marketDataSyncService.ts` 在 `bootstrapFullBackfill()` / `refreshUniverse()` 中通过 `ensureDailyTasksForAllSecurities()` 为 `securities` 中每只证券生成 `raw_daily` 任务，再由全量回填或手动增量补齐 `kline_daily_raw` 与 `adjust_factors`。任务键、断点、因子推导、周/月派生和批量预取都已按「证券」而非「股票」建模，因此只要基金能进入 `securities`，下游基本无需改动。

当前唯一的硬拦截是 `inferExchange()`：它只接受 `6/000/001/002/003/300/301/43/83/87/92` 开头的 A 股代码，注释明确排除基金。上交所基金（50/51/52/56/58）与深交所基金（15/16/18）在两个解析入口被 `continue` 丢弃。项目其它位置已有可复用的基金识别：`shared/utils/securities.ts` 的 `isFund()` 同时被价格精度、交易费用和自选股下载链路使用，是现有单一事实源。

已验证的外部接口事实：深交所 `https://www.szse.cn/api/report/ShowReport/data?SHOWTYPE=JSON&CATALOGID=1956&TABKEY=tab1&PAGENO=1` 返回 JSON 数组，数据行字段为 `sys_key`（基金代码）、`jjywjc`（简称）、`ssrq`（上市日期）、`dqgm`（规模），`metadata.pagecount` 提供总页数；接口返回 1097 条记录、110 页，覆盖 158/159 等深交所基金。上交所以 `https://query.sse.com.cn/commonSoaQuery.do` 的 `sqlId=FUND_LIST` 为基金列表入口，开源实现使用 `fundType=00&subClass=01|03` 获取股票 ETF，返回 `result[].fundCode / fundAbbr` 与 `pageHelp` 分页；完整覆盖 LOF、货币、债券、REITs 的参数组合需要在实现第一步用带 `Referer: https://www.sse.com.cn/` 的探针确认。

## Goals / Non-Goals

**Goals:**

- 588000、510050、159915 等场内基金能自动进入全市场 `securities` 表，且 `type = 'FUND'`、来源可追踪。
- 全量回填、刷新证券池和手动增量更新对基金与股票使用同一套任务生成、断点推进、因子推导与重试语义。
- 保持 A 股普通股、B 股、可转债、指数现有判定语义不变；基金识别继续复用 `isFund()`，避免第二套号段规则漂移。
- `isFund()` 的沪市号段覆盖全部 `5` 开头代码，使实测存在的 `530xxx / 551xxx` 等新代码 ETF 不被静默丢弃。
- 不执行数据库迁移，存量 `securities`、`sync_state` 与行情数据保持原样，已有股票任务不被重置。

**Non-Goals:**

- 不处理场外基金、基金净值、申赎、场内基金退市清单；退市基金不作为新增来源，已有记录仍按 `is_active` 机制处理。
- 不引入基金专属的 `sync_state.data_kind`、IPC 通道、UI 按钮或每日自动调度器。
- 不改变交易费用、价格精度、自选股下载链路的计算规则；仅因 `isFund()` 号段放宽，使 `53/55` 号段按既有基金口径生效。
- 不修改批量预取、停牌分类、因子推导算法本身；这些能力对基金沿用股票口径。

## Decisions

### D1. 保留 A 股判定语义，新增证券级别识别函数

**选择**：`inferExchange()` 与 `isAShareCode()` 继续只识别 A 股普通股；新增 `inferSecurityExchange(code)`，先调用 `inferExchange()`，失败时若 `isFund(code)` 为真则返回 `code.startsWith('5') ? 'SH' : 'SZ'`。新建 `isSupportedSecurityCode(code)` 作为两个函数结果的或。

**理由**：`tests/unit/marketUniverse.test.ts` 已固化「基金不属于 A 股」的断言，`isAShareCode` 的语义被规格和其它测试引用；直接放宽会让 A 股概念失真。新增函数让「A 股」与「可入池证券」两个概念显式分离。

**替代方案**：修改 `inferExchange()` 直接接受基金并反转既有测试——拒绝，破坏 A 股语义且扩大影响面；在调用处各自写正则——拒绝，产生多套号段规则。

### D2. 基金只在专用来源解析，股票名录解析保持原样

**选择**：`parseSseRows()` / `parseSzseRows()` 继续使用 `inferExchange()`；新增 `parseSseFundRows()` 与 `parseSzseFundRows()`，使用 `inferSecurityExchange()` 并额外要求 `isFund(code)` 为真，来源值分别复用 `sse_name / szse_name`。`parseSdkCodes()` 改用 `inferSecurityExchange()`，使 SDK 列表中的基金也能以 `sdk_active` 兜底进入证券池。基金与股票的区分由 `type` 列承担，不依赖 `code_source`。

**理由**：交易所基金名录同样属于交易所官方在市名录，复用 `sse_name / szse_name` 可以避免修改 V1 `code_source` 的 CHECK 约束；`type='FUND'` 保留基金与股票的区分，且由 `isFund()` 单一推导。代价是 `code_source` 无法单独看出该条记录来自股票名录还是基金名录，但可通过 `type` 与代码号段判断，来源权威性不变。

**替代方案**：新增 `sse_fund / szse_fund` 并重建表——拒绝，用户明确选择避免迁移；所有解析器共用 `inferSecurityExchange()`——拒绝，股票名录解析器会接受基金代码并写入错误来源；基金只靠 SDK——拒绝，不满足交易所名录自动发现。

### D3. 两个交易所基金名录作为官方在市来源

**选择**：`syncSecuritiesUniverse()` 的 `active` 分支（即 `active_codes` 任务）在现有四个来源之后追加两个来源：上交所基金名录、深交所基金名录；单个来源失败仍按现有 `collect()` 语义记录但不阻断其它来源。深交所使用 `CATALOGID=1956 / TABKEY=tab1`，按 `metadata.pagecount` 分页，字段 `sys_key / jjywjc / ssrq`。上交所使用 `commonSoaQuery.do` + `sqlId=FUND_LIST`，请求头带 `Referer: https://www.sse.com.cn/`；实现第一步用一组 `fundType/subClass` 探针验证结果包含 588000、51 开头 ETF、50/52/56/58 各号段及 LOF/REITs，并以探针结果确定最终参数组合，解析 `result[].fundCode / fundAbbr / LIST_DATE` 与 `pageHelp` 分页。若 `FUND_LIST` 某分类不可达，则该分类改用官网基金列表页实际 XHR 的同类接口，数据源仍必须是交易所官方页面。

**理由**：用户选择的是「自动从交易所基金名录生成证券池」；SDK 只能兜底，人工清单不应成为常规来源。深交所接口已实测，上交所需以实测参数收敛，避免猜测。

**替代方案**：用东财基金列表替代交易所——拒绝，来源优先级与现有规格冲突；只用号段扫描构造代码——拒绝，会编造未上市代码，违反「不得编造代码/名称/日期」。

### D4. `type` 由 `isFund()` 单一推导，避免脏数据

**选择**：`MarketSecurityRow` 增加 `type: 'STOCK' | 'FUND'`；`MarketSecurityInput` 不新增类型字段，`saveSecurities()` 在构造 SQL 时按 `isFund(row.code)` 写入 `type`，不再写死 `'STOCK'`。`mergeSecurityBatches()` 保留 `code` 为唯一主键，合并时沿用既有 `manual > 退市清单 > 官方在市名录 > sdk_active` 优先级；类型只由代码决定，不参与优先级比较。

**理由**：`isFund()` 已经是价格精度、交易费用、自选股下载的判断依据，证券主表再写一套判断会产生不一致。类型由代码推导也避免存量基金记录被写回 `STOCK`。

**替代方案**：在 `ParsedSecurity` 中增加类型字段由各来源填写——拒绝，来源可能漏填或填错；DB 触发器推导——拒绝，逻辑分散到 SQL 层且测试成本高。

### D5. 复用现有 `code_source`，不做表重建

**选择**：基金来源复用 `sse_name / szse_name`，`MarketCodeSource` 不新增枚举；`securities` 表结构不变，不新增数据库迁移。`saveSecurities()` 把 `type` 参数化，按 `isFund(code)` 写 `FUND`；`type` 列在 V1 已存在且没有 CHECK，可以直接容纳新值。`listSecurities()`、`getSecurity()` 与 `searchSecurities()` 的 SELECT 增加 `type`，供前端展示。

**理由**：V1 `code_source` 的 CHECK 不允许 `sse_fund / szse_fund`，修改它必须重建 `securities` 表；用户明确选择复用现有来源以避免迁移。`type` 列已存在，写入 `FUND` 不需要 DDL；基金来源仍是交易所官方名录，类型由代码唯一决定。

**替代方案**：重建 `securities` 表新增来源值——拒绝，迁移成本与风险不必要；新增独立 `fund_source` 列——拒绝，`code_source` 仍需填旧值，语义更绕；新增 `fund_securities` 表——拒绝，与既有任务生成和目录查询割裂。

### D6. 任务与增量逻辑不新增分支

**选择**：`sync_state.data_kind` 保持 `raw_daily / qfq_daily / hfq_daily`；`ensureDailyTasksForAllSecurities()` 遍历 `listSecurities(db)` 时不做类型过滤。基金与股票一样获得 `raw_daily` 任务，全量回填从 `19900101` 开始，增量从 `last_success_date` 的下一交易日补到最新交易日，批量预取、停牌分类、因子推导与周/月派生完全复用现有实现。

**理由**：下游已按 `stock_code: data_kind` 组织任务，基金只是另一种代码；新增专属任务类型会让增量汇总、守卫和 UI 状态都要分叉。

**替代方案**：为基金新增 `fund_raw_daily` 类型——拒绝，重复实现任务状态机；基金只做全量不做增量——拒绝，与用户目标冲突。

### D7. 基金 K 线可用性先验证，失败只影响该证券

**选择**：实现阶段第一步用真实请求验证 `cn_588000` 与 `cn_510050` 在搜狐 `hisHq` 返回 `status=0` 且 `hq` 非空；同时抽取一只已知有分红的基金核对 `deriveSohuFactors()` / `rebuildFactorsFromRaw()` 的输出。若某只基金返回空或非 0 状态，保持现有「无 bar 则推进断点」/「达到重试上限标记失败」语义，不为其特殊兜底，也不阻断其它证券。

**理由**：外部数据源对基金代码的支持不在代码层可判定；把验证前置可以避免接入名录后留下大量静默失败任务。因子口径问题属于数据质量范畴，不应改变任务状态机。

**替代方案**：为基金改用东方财富快照——拒绝，违反 `market-data-sync` 规格「行情库 K 线只用搜狐」；接入失败即回滚整个变更——拒绝，股票链路不受影响。

### D8. 放宽 `isFund()` 号段，接受费用/精度/下载链路的联动

**选择**：把 `shared/utils/securities.ts` 的 `isFund()` 从 `/^(5[01268]|1[568])/` 放宽为 `/^(5\d|1[568])/`（沪市覆盖全部 `5` 开头，深市 `15/16/18` 不变），并同步更新 `etf-trade-fee` 规格中的号段枚举。

**理由**：上交所基金名录实测包含 `530xxx`（宽基 ETF）与 `551xxx`（债券/货币 ETF）等新代码；固定枚举会静默丢弃这些基金，而 `isFund()` 是单一事实源，另立规则会产生多套号段。`53/55` 号段在费用、精度、自选下载上本就应当按基金口径处理，放宽属于口径修正，不是新增分支。

**代价**：`getPricePrecision`、`calcStockBuyAmount` / `calcStockSellAmount` / `calcHoldingPrice`、`klineDownloadService.isValidSecurityCode` 对新号段的判定同时变化。存量中若已有 `53/55` 号的成交记录，会在用户触发持仓链重算时按基金口径重算（不自动执行、不迁移数据）。

**替代方案**：只在证券池侧放宽（`inferSecurityExchange` 内单独判断 `53/55`）——拒绝，会产生两套号段规则，且同代码在费用/精度上仍按股票口径，与证券池的「基金」标记矛盾；逐个枚举加 `53/55`——拒绝，沪市新代码段仍会持续新增，枚举需要反复维护。

## Risks / Trade-offs

- [上交所 `FUND_LIST` 分类参数可能随时间变化] → D3 的探针作为实现第一步，参数集中在常量里；若接口失效，单个来源失败只记录告警，SDK/manual 兜底仍可让基金进入证券池。
- [搜狐对部分基金代码返回空] → D7 先验证代表代码；运行中沿用单证券失败语义，不影响股票。
- [ETF 分红/拆分使复权因子与股票口径不同] → D7 抽检；若发现因子异常，记录为数据质量问题并按既有 `data_quality_issues` 机制处理，不在本变更内重设计因子算法。
- [`code_source` 无法区分股票名录与基金名录] → 用 `type='FUND'` 与 `isFund()` 号段区分；如后续需要精确到「基金名录」来源，再单独评估迁移。
- [基金进入证券池后全市场任务总量上升] → 任务生成是幂等的，用户可先「刷新证券池」再按需要执行全量回填；增量批量预取已按 50 只/批限流，不额外放大请求数。
- [前端仍显示「全部 A 股」造成误解] → 同步更新 `MarketDataView.vue` 与 `SecuritiesDirectoryView.vue` 文案，并在证券目录展示类型列。

## Migration Plan

1. 本变更不包含数据库迁移，升级前后 `securities` 表结构与 `code_source` CHECK 保持不变。
2. 存量 `securities` 记录无需回填；新写入的基金记录由 `saveSecurities()` 按 `isFund(code)` 写 `type='FUND'`，已有股票记录仍为 `STOCK`。
3. 用户在管理页点击「刷新证券池」，确认 `securities` 中出现 `588000` 等基金、`type = 'FUND'`、`code_source` 为 `sse_name / szse_name` 或 `sdk_active`。
4. 再点击「全量回填」或「增量更新」，确认基金获得 `raw_daily` 任务并产出日线；已有股票任务状态与数据不变。
5. 回滚：回退代码即可；已写入的基金记录仍保留在 `securities` 中，不影响已有股票的 `sync_state`、行情事实表与证券记录。如需彻底清除基金，可手工删除对应 `securities` 与 `sync_state` 记录。

## Open Questions

- 上交所基金名录覆盖 ETF/LOF/货币/REITs 的最终 `fundType/subClass` 组合，以及 588000 归属哪一分类，需在实现第一步实测确定。
- 搜狐 `hisHq` 对全部场内基金号段的返回完整率未统计；上线后通过任务失败率与 `data_quality_issues` 观察，必要时在后续变更中调整数据源策略。
