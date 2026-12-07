## Why

`add-pattern-similarity-analysis` 需要"同行业标的优先"的排序能力，但行情库里没有行业数据：`securities` 表的全部列是 `code / exchange / name / type / list_date / delist_date / is_active / code_source / fetched_at / updated_at`，不含行业；`stock-sdk` 也没有行业接口；全项目没有任何行业拉取逻辑。行业数据因此成为该功能的前置依赖，需要先作为独立能力补齐 —— 它本身也是证券主数据的长期缺口，值得单独一条演进线。

## What Changes

- **新增迁移** `sql/market-migrations/003_add_security_industry.sql`：`securities` 增加 `industry`、`industry_source`、`industry_synced_at` 三列（全部可空，默认 `NULL`）。`industry` 保存数据源返回的行业原文（东财 F10 为三级全路径，如「食品饮料-饮料-白酒」）。
- **新增表** `security_industry_sync_state`：按标的记录行业同步状态（成功/失败/重试次数/最后错误），与既有 `sync_state` **分离**。原因：`sync_state.data_kind` 是 `CHECK` 枚举，新增取值只能改已发布的 `001_init.sql`，与会话既有的"已发布迁移不可修改"约束冲突。
- **新增** `electron/services/industryService.ts`：基于东财 F10 公司概况接口拉取行业、解析、批量同步、限速、重试与断点续传。
- **新增** IPC 通路 `market:industry:sync`（发起同步）、`market:industry:status`（查询状态与覆盖率），配套 preload、`ipcValidation` schema、`shared/types` 契约。
- **修改** 行情库管理页：去掉独立的「同步行业数据 / 补齐缺失」按钮，改为展示行业覆盖率摘要，并在存在失败标的时提供「重试失败」入口（只重试 `failed`）。
- **新增** 刷新证券池联动：证券池刷新成功后自动以 `missing` 模式补齐新增标的的行业，无需用户额外点击行业按钮；已同步标的的行业不被覆盖。
- **新增** 股票列表页「行业」列，名录查询结果增加 `industry` 字段。
- **区分** 「确认无行业」（`skipped`，不重试）与「疑似临时失败」（`failed`，可重试）：响应结构缺失、缺字段、超时等一律记 `failed`，避免接口临时异常被永久跳过。
- **范围**：只同步个股（`type = 'STOCK'`），场内基金没有公司概况，不请求、不写状态、不计入覆盖率。
- **复用**：`fetchText`（`marketUniverseService` 的 `UniverseDeps` 注入）、`createJitteredRateLimiter` / `computeNextRetryAt`（`marketSyncPolicy`）、`transactionMarket`。
- **不改动**任何既有行情/复权/K 线数据的读写路径；行业列只增不删，旧库升级后行业为 `NULL`，不影响任何现有查询。

> 本变更不包含"同行业加权"的任何业务逻辑，只提供数据。加权逻辑留在相似性分析侧实现。

## Capabilities

### New Capabilities

- `security-industry-data`: 定义证券行业字段的存储结构、数据来源与分类标准、同步流程（限速/重试/断点/失败记录）、覆盖率统计与陈旧判定，以及对外查询契约。

### Modified Capabilities

- `market-data-management-ui`: 新增两条 requirement —— 行业覆盖率展示与「重试失败」入口（不含统一补齐按钮）；刷新证券池成功后联动触发行业补齐。既有回填/增量/证券池刷新等 requirement 不变。
- `securities-directory-query`: 新增一条 requirement —— 名录列表项返回 `industry` 字段，不改变既有筛选、排序与分页行为。
- `securities-directory-ui`: 新增一条 requirement —— 名录表格展示「行业」列，为空显示破折号。

## Impact

- **数据库**：新增迁移 `003`（`PRAGMA user_version` 从 2 升到 3），`tests/unit/marketDatabase.test.ts` 的版本断言需同步更新；新增表 `security_industry_sync_state`。
- **新增文件**：`electron/services/industryService.ts`、`sql/market-migrations/003_add_security_industry.sql`、`tests/unit/industry-*.test.ts`。
- **扩展文件**：`shared/types/index.ts`、`preload/index.ts`、`electron/index.ts`、`electron/ipcValidation.ts`、`src/views/MarketDataView.vue`、`src/composables/useMarketDataSync.ts`、`src/utils/marketSyncActions.ts`。
- **外部依赖**：东财 F10 `emweb.securities.eastmoney.com/PC_HSF10/CompanySurvey/PageAjax`（项目已在用，仅用于兜底上市日期）。无新第三方包。
- **运行时**：约 5900 只个股逐只请求，单并发 + 1~2 秒随机间隔，一次全量约 2.5 小时；必须支持断点续传与失败重试，且不阻塞 UI。场内基金不参与。
- **口径限制**：只保存**当前**行业分类，不保存历史行业归属，因此不能用于"历史某时点的行业"判断。
- **非目标（本期不做）**：多套分类标准并存（申万/证监会）、行业历史版本、行业指数/K 线、自动定时同步（先手动触发）。
