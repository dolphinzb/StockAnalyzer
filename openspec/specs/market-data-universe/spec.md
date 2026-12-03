# Spec: 全市场证券主数据与交易日历

**Capability**: market-data-universe  
**Status**: Active  
**Last Updated**: 2026-11-25

## Purpose

本规格定义全市场行情库的证券主数据与交易日历维护规则，覆盖沪深北 A 股普通股、已退市股票、来源优先级、字段可追踪性以及交易日历整表替换。
## Requirements
### Requirement: 系统维护覆盖沪深北的证券主数据

系统 SHALL 在 `market_data.db` 中维护 `securities` 表，覆盖沪市、深市、北交所全部 A 股普通股（包含已退市股票），以及沪深两市场内基金（ETF、LOF、交易型货币基金、封闭式基金、公募 REITs）。场内基金 MUST 由 `shared/utils/securities.ts` 的 `isFund()` 识别，并按号段映射交易所：`5` 开头映射 `SH`，`15/16/18` 开头映射 `SZ`。系统 MUST NOT 将 B 股、可转债或指数写入该表。

#### Scenario: 在市股票进入证券主表
- **WHEN** 全市场代码同步成功，且数据源返回 `600519`、`000001`、`920000`
- **THEN** `securities` 中存在对应记录，`exchange` 分别为 `SH`、`SZ`、`BJ`

#### Scenario: 已退市股票保留在主表
- **WHEN** 退市补充清单包含已退市股票 `600001`
- **THEN** `securities` 中存在 `600001`，且 `is_active` 为 0、`delist_date` 不为空或标记为未知

#### Scenario: B 股被排除
- **WHEN** 代码发现流程遇到 `900901` 或 `200011`
- **THEN** 系统不将其写入 `securities`

#### Scenario: 场内基金进入证券主表
- **WHEN** 上交所基金名录返回 `588000`，深交所基金名录返回 `159915`
- **THEN** `securities` 中存在两条记录，`exchange` 分别为 `SH` 与 `SZ`，`type` 均为 `FUND`

#### Scenario: A 股判定语义不变
- **WHEN** 系统识别 `510050` 或 `159915`
- **THEN** `inferExchange()` 返回 `null` 且 `isAShareCode()` 为 `false`，只有证券级别识别函数 `inferSecurityExchange()` 返回对应交易所

### Requirement: 证券池由交易所官方名录、退市清单与人工覆盖合并

系统 SHALL 以交易所官方在市名录（含沪深交易所基金名录）、退市清单作为 `securities` 的权威来源，`stock-sdk` 全量代码列表仅用于交叉校验与兜底。系统 MUST 按 `manual > 退市清单 > 交易所官方在市名录（股票与基金） > sdk_active` 的优先级去重，并为每条记录记录 `code_source`。基金名录复用 `sse_name / szse_name` 作为来源值，基金与股票 MUST 通过 `type` 区分；SDK 兜底写为 `sdk_active`，人工覆盖写为 `manual`。本次变更 MUST NOT 新增 `code_source` 枚举值，MUST NOT 重建 `securities` 表。

#### Scenario: 深交所名录按 JSON 分页读取
- **WHEN** 系统请求 `SHOWTYPE=JSON&CATALOGID=1110&TABKEY=tab1&PAGENO=n` 的深交所股票名录接口
- **THEN** 系统从响应 `json[0].data` 读取股票列表并写入 `securities`，`code_source` 为 `szse_name`

#### Scenario: 深交所基金名录按 JSON 分页读取
- **WHEN** 系统请求 `SHOWTYPE=JSON&CATALOGID=1956&TABKEY=tab1&PAGENO=n` 的深交所基金名录接口
- **THEN** 系统从响应数据行读取 `sys_key` 作为代码、`jjywjc` 作为名称、`ssrq` 作为上市日期，写入 `securities` 且 `code_source` 为 `szse_name`、`type` 为 `FUND`

#### Scenario: 上交所基金名录按官方接口读取
- **WHEN** 系统带上交所 `Referer` 请求 `commonSoaQuery.do` 的 `FUND_LIST` 接口并得到 `result` 行
- **THEN** 系统以 `fundCode` 作为代码、`fundAbbr` 作为名称，按 `pageHelp` 分页读取全部行，写入 `securities` 且 `code_source` 为 `sse_name`、`type` 为 `FUND`

#### Scenario: 在市名录与退市清单合并
- **WHEN** 交易所在市名录包含 `600519`，上交所退市清单包含 `600001`
- **THEN** 两条记录都写入 `securities`，`code_source` 分别为 `sse_name` 与 `sse_delist`

#### Scenario: SDK 列表作为兜底
- **WHEN** 交易所官方名录获取失败但 `stock-sdk.getAShareCodeList` 返回代码
- **THEN** 系统可使用 SDK 代码兜底建立记录，`code_source` 为 `sdk_active`，且不得从 SDK 推断 `list_date`；SDK 返回场内基金代码时同样允许入池

#### Scenario: 北交所退市人工补录
- **WHEN** 北交所退市股票只能通过人工清单获得
- **THEN** 系统写入 `is_active = 0` 的证券记录，`code_source` 为 `manual`

### Requirement: 证券状态与日期字段可追踪

系统 SHALL 为每只证券维护 `exchange`、`name`、`type`、`list_date`、`delist_date`、`is_active`、`code_source`、`fetched_at` 与 `updated_at`。`type` MUST 为 `STOCK` 或 `FUND`，且 MUST 由 `isFund(code)` 推导，不得由各来源自行填写。当 `list_date` 或 `delist_date` 无法从数据源获得时，系统 MUST 将其写为空值，MUST NOT 编造日期。

#### Scenario: 新上市证券状态
- **WHEN** 发现一只新上市证券且尚无退市日期
- **THEN** 系统写入 `is_active = 1`，`delist_date` 为空

#### Scenario: 退市证券状态
- **WHEN** 退市清单标识某证券已终止上市
- **THEN** 系统写入 `is_active = 0`，并把退市日期写入 `delist_date`

#### Scenario: 基金类型写入
- **WHEN** 证券代码为 `588000` 或 `159915`
- **THEN** `securities.type` 为 `FUND`，且该类型不因重复同步被改写为 `STOCK`

#### Scenario: 基金日期缺失时留空
- **WHEN** 基金名录未提供上市日期，且其它来源也无法确认
- **THEN** `list_date` 保持空值，系统不从 K 线最早交易日推断

### Requirement: 名称和上市日期按字段来源优先级填充

系统 SHALL 按 `manual > 交易所退市清单 > 交易所官方在市名录 > SDK 名称兜底 / 东财 F10 字段兜底` 的优先级填充 `name`、`list_date` 与 `delist_date`。交易所官方名录字段映射 MUST 为：上交所 `COMPANY_ABBR / LIST_DATE`，深交所 `agjc / agssrq`（`agjc` MUST 剥离 HTML 标签），北交所“证券简称 / 上市日期”。系统 MUST NOT 从 K 线最早交易日推断 `list_date`。

#### Scenario: 上交所字段映射
- **WHEN** 上交所名录返回 `COMPANY_ABBR = 浦发银行`、`LIST_DATE = 1999-11-10`
- **THEN** 系统写入 `name = 浦发银行`、`list_date = 1999-11-10`

#### Scenario: 深交所字段映射
- **WHEN** 深交所名录返回 `agjc` 为包含证券简称的 HTML 链接，且 `agssrq = 1993-10-08`
- **THEN** 系统剥离 HTML 后写入 `name`，并写入 `list_date = 1993-10-08`

#### Scenario: SDK 仅补名称
- **WHEN** 交易所名录未提供 `list_date`，但 `stock-sdk.search` 返回证券名称
- **THEN** 系统只写入 `name`，`list_date` 保持空值

#### Scenario: 东财 F10 兜底上市日期
- **WHEN** 交易所名录缺失 `list_date`，且东财 F10 返回 `LISTING_DATE = 2001-08-27`
- **THEN** 系统将 `list_date` 写为 `2001-08-27`，并记录来源

#### Scenario: 不从 K 线推断上市日期
- **WHEN** 某证券 K 线最早交易日为 `2005-01-04` 且没有官方 `list_date`
- **THEN** 系统不将 `2005-01-04` 写入 `list_date`

### Requirement: SDK 兜底调用使用带市场前缀代码

系统在调用 `stock-sdk.getAllQuotesByCodes()` 补齐证券名称时 SHALL 按证券 `exchange` 将内部纯代码转换为带市场前缀格式：`SH` → `sh`、`BJ` → `bj`、其它 → `sz`。北交所代码 `430047` MUST 传为 `bj430047`。系统 MUST NOT 把内部纯代码原样传给该接口；SDK 返回带前缀代码时 MUST 剥离 `sh/sz/bj` 前缀后再与内部代码匹配，MUST NOT 把带前缀代码写入 `securities.code`。`getAShareCodeList` 的 `simple` 输出选项不属于本要求约束范围。

#### Scenario: 北交所名称兜底
- **WHEN** 证券 `430047` 的 `exchange = BJ` 且名称缺失，系统调用 `stock-sdk.getAllQuotesByCodes()` 兜底
- **THEN** 传给 SDK 的代码为 `bj430047`

#### Scenario: 沪深名称兜底
- **WHEN** 证券 `600519`（`exchange = SH`）与 `000001`（`exchange = SZ`）需要名称兜底
- **THEN** 传给 SDK 的代码分别为 `sh600519` 与 `sz000001`

#### Scenario: SDK 返回带前缀代码
- **WHEN** SDK 返回 `{ code: 'bj430047', name: '某北交所股票' }`
- **THEN** 系统剥离 `bj` 前缀后把名称写入 `430047` 的记录，`securities.code` 仍为 `430047`

#### Scenario: 名称兜底不修改上市日期
- **WHEN** SDK 名称兜底成功但交易所名录未提供 `list_date`
- **THEN** 系统只更新 `name`，`list_date` 保持空值

### Requirement: 交易日历持久化

系统 SHALL 在 `market_data.db` 中维护 `trading_calendar` 表，保存源文件中的全部交易日，包括未来已公布交易日。每次同步 MUST 在单事务内整表替换：先删除全部旧日期，再插入源文件中的全部交易日。源级来源与抓取时间 MUST 写入 `meta.calendar_source` 与 `meta.calendar_synced_at`，MUST NOT 在每行重复存储。系统 SHALL 使用交易日历判断最新交易日和周/月派生周期边界。

#### Scenario: 首次写入交易日历
- **WHEN** 全新 `market_data.db` 首次执行日历同步
- **THEN** 系统清空 `trading_calendar` 并写入源文件中的全部交易日

#### Scenario: 源文件修订时整表替换
- **WHEN** 源文件新增、删除或修正交易日
- **THEN** 系统整表替换，新增日期出现、删除日期消失，MUST NOT 只追加而不删除

#### Scenario: 未来交易日持久化
- **WHEN** 源文件包含晚于今天的已公布交易日
- **THEN** 系统照常写入这些日期，但计算“最新交易日”时只取不晚于今天的最大日期

#### Scenario: 非交易日不作为最新交易日
- **WHEN** 今日为非交易日
- **THEN** 系统选择交易日历中不晚于今日的最近交易日作为增量下载终点

### Requirement: 场内基金名称与上市日期按基金字段映射填充

系统 SHALL 从交易所基金名录读取基金名称与上市日期：上交所取 `fundAbbr`（名称）与名录提供的上市日期字段，深交所取 `jjywjc`（名称）与 `ssrq`（上市日期）。系统 SHALL 对基金继续沿用 SDK 批量行情名称兜底与东财 F10 上市日期兜底，MUST NOT 从 K 线最早交易日推断 `list_date`。

#### Scenario: 上交所基金字段映射
- **WHEN** 上交所基金名录返回 `fundCode = 588000`、`fundAbbr = 科创50ETF华夏`
- **THEN** 系统写入 `code = 588000`、`name = 科创50ETF华夏`、`exchange = SH`、`type = FUND`

#### Scenario: 深交所基金字段映射
- **WHEN** 深交所基金名录返回 `sys_key = 159915`、`jjywjc = 创业板ETF`、`ssrq = 2011-09-20`
- **THEN** 系统写入 `code = 159915`、`name = 创业板ETF`、`list_date = 2011-09-20`、`exchange = SZ`、`type = FUND`

#### Scenario: 基金来源复用交易所官方名录值
- **WHEN** 上交所或深交所基金名录返回一条基金记录
- **THEN** `securities.code_source` 为 `sse_name` 或 `szse_name`，`type` 为 `FUND`，系统不写入 `sse_fund` / `szse_fund`

#### Scenario: 基金名称兜底使用带市场前缀代码
- **WHEN** 基金 `588000` 需要 SDK 名称兜底
- **THEN** 传给 `stock-sdk.getAllQuotesByCodes()` 的代码为 `sh588000`，返回名称剥离前缀后按 `588000` 匹配

