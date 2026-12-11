## Why

持仓页「新增交易记录」目前是「代码输入完成（失焦/回车）→ 调 `positionApi.getStockName()` → 主进程 `stock:get-name` → 远端行情 provider 反查快照名称」：

1. 每录入一笔交易都要打一次外部 HTTP 请求，网络异常、provider 切换或接口变更时名称带不出来，用户被迫手填；
2. 行情库已同步完整证券名录（`market_data.db` 的 `securities` 表，含 `code` / `name` / `exchange` / `is_active`），本地就能拿到名称，远端请求是多余依赖；
3. 只有「输入完成」后才有反馈，输入过程中没有候选，代码记错只能靠保存后才发现。

现在行情库名录已可用，且已有 IPC `market:securities:list` 支持代码/名称包含匹配检索，具备把交易录入改为「本地实时检索」的条件。

## What Changes

- 持仓页「新增交易记录」的股票代码输入框由「失焦后远端反查名称」改为「输入即检索本地证券名录」：输入去抖后调用既有 `market:securities:list`（`keyword` 按代码或名称包含匹配、`status = "all"`、`pageSize = 20`），在输入框下方展示代码/名称/交易所候选，退市证券带标识。
- 选中候选回填代码与名称；失焦或回车时按同一规则回填名称：代码完全相等时只补名称，名录唯一命中且代码不等时补全代码与名称，多候选时不擅自改写用户输入。
- 交易记录录入 **MUST NOT** 再调用 `stock:get-name` 远端反查；名称输入框保持可手工编辑，名录未同步、行情库不可用或无匹配时降级为手填，不阻断保存。
- 新增前端纯逻辑工具 `src/utils/tradeStockSearch.ts`（候选查询参数构造、候选挑选规则）与对应单测，组件只负责状态与渲染。
- 明确**不改动**的部分：自选股录入（`StockEditor.vue`）继续走 `stock:get-name` 远端反查；`stock:get-name` handler、`priceFetcher.fetchStockName`、provider 适配器全部保留；`market:securities:list` 的 IPC 契约、校验与 `marketRepository.searchSecurities` 语义不变；数据库结构、`shared/types`、交易保存与持仓/资金链重算逻辑不变。

## Capabilities

### New Capabilities

- `trade-entry-security-search`: 交易记录录入时从本地证券名录检索证券、展示候选、回填代码与名称的规则，以及名录未同步/查询失败/编辑态的降级行为。

### Modified Capabilities

- `quote-data-source`: 「证券名称查询走同一适配器」requirement 的适用范围由「录入自选股或交易记录」收窄为「录入自选股」，并明确交易记录录入 MUST NOT 使用该通道。

## Impact

- `src/components/TradeEditor.vue`：代码输入框改为本地检索联想；移除 `positionApi.getStockName` 调用与 `isLoadingStockName` 状态；名称输入框保持可编辑。
- 新增 `src/utils/tradeStockSearch.ts` 与 `tests/unit/tradeStockSearch.test.ts`。
- 复用且不改动的链路：`preload/index.ts` 的 `marketDataAPI.listSecurities`、`electron/index.ts` 的 `market:securities:list`、`electron/ipcValidation.ts` 的 `SCHEMAS.marketSecuritiesList`、`electron/services/marketRepository.ts` 的 `searchSecurities`。
- 规格：新增 `openspec/specs/trade-entry-security-search/spec.md`；修改 `openspec/specs/quote-data-source/spec.md` 的一条 requirement。
- 无数据库迁移、无新增依赖、无 IPC 契约变化；回滚只需恢复 `TradeEditor.vue` 并删除新增工具与测试。
- 已知用户可见影响：本地名录未同步（`securities` 表为空）时不再自动带出名称，需手填；这是「去掉远端依赖」的预期代价，由 helper 文案提示用户名录来源。
