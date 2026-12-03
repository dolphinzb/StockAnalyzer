## Why

全市场行情库的全量回填与增量更新目前只能覆盖股票：证券池生成依赖 `marketUniverseService.ts` 的 `inferExchange()`，它只识别沪深北 A 股普通股代码，5 开头的上交所场内基金（如 `588000`）和 15/16/18 开头的深交所场内基金被当作非法代码丢弃。结果这些基金进不了 `securities` 表，`ensureDailyTasksForAllSecurities()` 不会为它们生成日线任务，增量更新也会静默漏掉，页面和日志都没有错误提示。

项目已有的交易/展示/自选股下载链路通过 `shared/utils/securities.ts` 的 `isFund()` 支持了这些基金，唯独「全市场证券池 → 全量回填 → 增量更新」这条链路没有接入。本次变更把场内基金纳入全市场证券池，并复用现有日线任务体系，使 588000 这类基金与股票一样获得 raw/qfq/hfq 日线与增量补跑能力。

## What Changes

- 在 `marketUniverseService.ts` 新增证券级别的代码识别 `inferSecurityExchange()`：保留 `inferExchange()` / `isAShareCode()` 的 A 股语义不变，基金代码按 `isFund()` 规则映射为 `SH`（5 开头）或 `SZ`（15/16/18 开头）；B 股、可转债、指数仍排除。
- 新增上交所基金名录与深交所基金名录两个官方来源，挂到 `active_codes` 同步；深交所已确认 `CATALOGID=1956 / TABKEY=tab1` 返回 `sys_key / jjywjc / ssrq` 与分页信息，上交所以 `commonSoaQuery.do` 的 `FUND_LIST` 系列接口为入口，实现时先以带 `Referer` 的探针确认对 ETF/LOF/货币/REITs（含 588000）的覆盖。
- `saveSecurities()` 不再写死 `type='STOCK'`，而是按 `isFund(code)` 写 `FUND`；基金来源复用现有 `sse_name / szse_name`，不新增 `code_source` 枚举、不重建 `securities` 表。
- 放宽 `shared/utils/securities.ts` 的 `isFund()` 号段规则：沪市由 `5[01268]` 扩为 `5` 开头（覆盖实测存在的 `530xxx / 551xxx` 等新代码 ETF），深市 `15/16/18` 不变。`isFund` 是证券池识别、交易费用、价格精度与 K 线下载的单一事实源，放宽后这些链路对同一代码保持同一口径（`53/55` 号段按既有 ETF 规则计费、按 3 位小数展示）。
- `sync_state.data_kind` 与日线任务生成逻辑不变：新进入 `securities` 的基金由 `ensureDailyTasksForAllSecurities()` 自动获得 `raw_daily` 任务，全量回填与增量更新沿用同一套断点、因子推导、周/月派生与重试语义。
- 更新 `market-data-universe` 规格中「MUST NOT 将基金写入该表」的约束与来源优先级，并增加基金识别、类型写入、日线任务生成与增量覆盖的场景；更新管理页与证券目录页中「全部 A 股」的文案。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `market-data-universe`: 证券池从「沪深北 A 股普通股」扩展为「A 股普通股 + 沪深场内基金」；基金沿用 `sse_name / szse_name` 来源并写入 `FUND` 类型；B 股、可转债、指数仍 MUST NOT 写入。
- `market-data-sync`: 明确基金与股票一样生成日线任务并纳入手动增量更新；任务状态机、`raw/qfq/hfq` 因子语义、批量预取与失败重试规则不变。
- `etf-trade-fee`: `isFund()` 沪市号段由 `50/51/52/56/58` 扩为 `5` 开头，新增 `53/55` 号段的识别场景；费用与精度规则本身不变，新号段沿用既有 ETF 口径。

## Impact

- 修改：`electron/services/marketUniverseService.ts`、`electron/services/marketRepository.ts`、`shared/utils/securities.ts`、`shared/types/index.ts`、`openspec/changes/add-exchange-traded-funds/specs/etf-trade-fee/spec.md`、`tests/unit/marketUniverse.test.ts`、`tests/unit/marketSync.test.ts`、`tests/unit/fundCodeRecognition.test.ts`、`src/views/MarketDataView.vue`、`src/views/SecuritiesDirectoryView.vue`。
- 不修改：IPC 通道与 `preload` 暴露面、自选股 K 线下载链路实现、交易费用与价格精度的计算规则、数据库结构、npm 依赖。
- 范围外溢说明：`isFund()` 号段放宽会让交易费用、价格精度、自选股 K 线下载对 `53/55` 号段生效，这是预期的一致性行为；已落库的历史成交不会被自动改写，只有在用户触发持仓链重算时才会按新口径重新计算。
- 数据影响：不执行数据库迁移；新增基金记录只追加，不改动已有股票的 `securities`、`sync_state` 与行情事实表。
- 风险：上交所基金名录接口的分类参数需实测确认；搜狐 `hisHq` 对 `cn_588000` 等基金代码的返回与复权因子对基金分红/拆分的适用性需在实现阶段验证，验证不通过的基金只影响其自身日线任务，不影响股票链路。
- 风险：`isFund()` 号段放宽会连带改变 `53/55` 号段在费用、精度、自选股下载上的判定。若某代码并非场内基金却被 `5` 开头规则覆盖，会按基金口径计费；实测 `53/55` 号段全部来自上交所基金名录，暂未发现非基金代码。回滚只需还原 `isFund` 正则，已写入的证券记录与行情数据不受影响。
